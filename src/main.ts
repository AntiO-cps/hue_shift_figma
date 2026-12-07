import { neutral, type Color } from './color.ts';
import { neutralImage, sameImageEdit, type ImageAdjustments } from './image-color.ts';
import { mapPaintColors, replaceImageHashes, swatchId, type ImageReplacement } from './paints.ts';
import { previewColor, type Edit, type ImageEditState, type ImageSource, type PluginMessage, type Swatch, type UIMessage } from './protocol.ts';

type PaintList = readonly Paint[];
type PaintState = { paints: PaintList; style: string };
type TextSpan = { start: number; end: number };
type Access = {
  read: () => PaintState | null;
  write: (paints: PaintList) => void;
  setStyle: (style: string) => Promise<void>;
};
type Slot = Access & {
  node: SceneNode;
  nodeId: string;
  layerName: string;
  part: string;
  span?: TextSpan;
  original: PaintState;
  resolved: PaintList;
  expected: string;
  unavailable: boolean;
  hasColor: boolean;
  images: Map<number, ImageRecord>;
};
type CachedPaint = Pick<Slot, 'original' | 'expected' | 'read' | 'span'>;
type ColorState = {
  edit?: Edit;
  protectedColors: boolean;
  signature: string;
  paints: Map<string, Pick<Slot, 'node' | 'part' | 'original' | 'resolved' | 'expected' | 'read'>>;
};
type ColorRecord = Omit<ColorState, 'paints'> & {
  version: 1;
  original: PaintState;
  resolved: PaintList;
  expected: string;
};
type ImageRecord = ImageEditState & { version: 1; source: string; result: string };
type ImageRecordChange = { key: string; before?: ImageRecord; after?: ImageRecord };
type PaintChange = { slot: Slot; before: PaintState; after: PaintState; original: PaintState; images?: ImageRecordChange[] };
type Step = {
  color?: { before: Map<string, { state?: ColorState; expected: string }>; after: ColorState };
  changes: PaintChange[];
};

function paintKey(nodeId: string, part: string) {
  return JSON.stringify([nodeId, part]);
}

function snapshot(paints: PaintList | typeof figma.mixed, style: string | typeof figma.mixed): PaintState | null {
  return paints === figma.mixed || style === figma.mixed ? null : { paints, style };
}

const neutralEdit: Edit = { adjustments: neutral, targets: {} };
const selectionLimit = 200;
const selectionBatchSize = 40;
const pendingChanges = new Map<Slot, PaintChange>();
const past: Step[] = [];
const future: Step[] = [];
let initialEdit: Edit | undefined;
let currentEdit: Edit | undefined;

const slots: Slot[] = [];
const originals = new Map<string, Map<string, CachedPaint>>();
const savedColors = new Map<string, ColorState>();
let page: PageNode | undefined;
let selected: readonly SceneNode[] = [];
let session = 0;
let selectionRevision = 0;
let confirmedRevision = -1;
let waitingRevision: number | undefined;
let selectionSettled = false;
let imageSources = new Map<string, ImageSource>();
let stagedImages: { job: number; replacements: Map<string, ImageReplacement> } | undefined;
const imageDraft = new Map<Slot, PaintState>();
let editProtected = false;
let queue = Promise.resolve();
const layerKeyPrefix = 'edited-layer/';
const colorKeyPrefix = 'hue-shift/color/';
const imageKeyPrefix = 'hue-shift/image/';
let closing = false;

function schedule(work: () => void | Promise<void>) {
  const next = queue.then(() => closing ? undefined : work()).catch(() => {
    post({ type: 'warning', session, text: 'The selection could not be updated.' });
  });
  queue = next;
  return next;
}

function post(message: PluginMessage) {
  if (!closing) figma.ui.postMessage(message);
}

function readNodeData<T>(node: SceneNode, key: string): T | undefined {
  try {
    const value = node.getPluginData(key);
    return value ? JSON.parse(value) as T : undefined;
  } catch {
    return undefined;
  }
}

function writeNodeData(node: SceneNode, key: string, value?: object) {
  try {
    node.setPluginData(key, value ? JSON.stringify(value) : '');
  } catch {
    post({ type: 'warning', session, text: 'Adjustments could not be saved to this layer.' });
  }
}

function withLiveImages(paints: PaintList, live: PaintList) {
  return paints.map((paint, index) => {
    const current = live[index];
    return paint.type === 'IMAGE' && current?.type === 'IMAGE' && paint.imageHash !== current.imageHash
      ? { ...paint, imageHash: current.imageHash } : paint;
  });
}

function recoverColorRecord(node: SceneNode, part: string, live: PaintState, expected: string, read: Access['read']) {
  const key = paintKey(node.id, part);
  const record = readNodeData<ColorRecord>(node, colorKeyPrefix + part);
  if (record?.version !== 1 || typeof record.signature !== 'string' || !Array.isArray(record.original?.paints) || !Array.isArray(record.resolved) ||
      typeof record.protectedColors !== 'boolean') return;
  let { original, resolved } = record;
  if (record.expected !== expected) {
    // A raster edit in the same fill leaves the vector color's baseline intact.
    try {
      const previous = JSON.parse(record.expected) as PaintState;
      if (JSON.stringify({ ...previous, paints: withLiveImages(previous.paints, live.paints) }) !== expected) return;
    } catch {
      return;
    }
    original = { ...original, paints: withLiveImages(original.paints, live.paints) };
    resolved = withLiveImages(resolved, live.paints);
  }
  const { edit, protectedColors, signature } = record;
  const cached = savedColors.get(key);
  if (cached?.signature !== signature || cached.paints.get(key)?.expected !== expected) {
    const paint = { node, part, original, resolved, expected, read };
    savedColors.set(key, { edit, protectedColors, signature, paints: new Map([[key, paint]]) });
  }
  return { original, expected, read };
}

function saveColorRecord(node: SceneNode, part: string, state?: ColorState) {
  const paint = state?.paints.get(paintKey(node.id, part));
  const edit = state?.edit;
  const targets: Edit['targets'] = {};
  if (paint && edit) mapPaintColors(paint.resolved, color => {
    const id = swatchId(color);
    if (edit.targets[id]) targets[id] = edit.targets[id];
    return color;
  });
  const record: ColorRecord | undefined = state && paint && edit ? {
    version: 1, signature: state.signature, edit: { ...edit, targets },
    protectedColors: state.protectedColors,
    original: paint.original, resolved: paint.resolved, expected: paint.expected,
  } : undefined;
  writeNodeData(node, colorKeyPrefix + part, record);
}

function imageDataKey(part: string, index: number) {
  return `${imageKeyPrefix}${part}/${index}`;
}

function imageRecord(node: SceneNode, part: string, index: number, hash: string): ImageRecord {
  const record = readNodeData<ImageRecord>(node, imageDataKey(part, index));
  return record?.version === 1 && record.result === hash && record.source && record.applied
    ? record : { version: 1, source: hash, result: hash, applied: neutralImage };
}

function rememberImageDraft(edit: ImageAdjustments) {
  for (const slot of slots) {
    if (slot.unavailable) continue;
    for (const [index, record] of slot.images) {
      const draft = sameImageEdit(record.applied, edit) ? undefined : edit;
      if (!record.draft && !draft || record.draft && draft && sameImageEdit(record.draft, draft)) continue;
      const next = { ...record, draft };
      slot.images.set(index, next);
      writeNodeData(slot.node, imageDataKey(slot.part, index), next);
    }
  }
}

function recordEditedLayers(changes: PaintChange[]) {
  const recorded = new Set<string>();
  const time = Date.now();
  for (const { slot: { nodeId, layerName } } of changes) {
    if (recorded.has(nodeId)) continue;
    recorded.add(nodeId);
    try {
      figma.root.setPluginData(layerKeyPrefix + nodeId, JSON.stringify({ name: layerName, time }));
    } catch {
      // Paint edits and undo remain available if the file cannot store plugin data.
    }
  }
}

function sameSelection() {
  const currentPage = figma.currentPage;
  if (page?.id !== currentPage.id) return false;
  const selection = currentPage.selection;
  return selected.length === selection.length && selected.every((node, index) => node.id === selection[index]?.id);
}

function* selectedNodes(nodes: readonly SceneNode[]): Generator<SceneNode | null> {
  const seen = new Set<string>();
  const stack = [{ nodes, index: 0 }];
  let visited = 0;
  while (stack.length) {
    const level = stack[stack.length - 1];
    if (level.index === level.nodes.length) {
      stack.pop();
      continue;
    }
    if (visited > 0 && visited % selectionBatchSize === 0) yield null;
    visited++;
    const node = level.nodes[level.index++];
    if (seen.has(node.id) || node.removed || node.locked || !node.visible) continue;
    seen.add(node.id);
    yield node;

    if ('children' in node) stack.push({ nodes: node.children, index: 0 });
  }
}

function yieldSelectionThread() {
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

function forgetOriginal(nodeId: string, part: string) {
  const saved = originals.get(nodeId);
  saved?.delete(part);
  if (!saved?.size) originals.delete(nodeId);
}

function cachedSpans(nodeId: string): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const [part, saved] of originals.get(nodeId) ?? []) {
    if (JSON.stringify(saved.read()) !== saved.expected) forgetOriginal(nodeId, part);
    else if (saved.span) spans.push(saved.span);
  }
  return spans;
}

function storedTextSpans(node: TextNode | TextPathNode): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const key of node.getPluginDataKeys?.() ?? []) {
    const match = /^hue-shift\/(color|image)\/text:(\d+):(\d+)(?:\/(\d+))?$/.exec(key);
    if (!match) continue;
    const [, kind, first, last, index] = match;
    const start = Number(first);
    const end = Number(last);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > node.characters.length) continue;
    const live = snapshot(node.getRangeFills(start, end), node.getRangeFillStyleId(start, end));
    if (!live) continue;
    if (kind === 'color') {
      const record = readNodeData<ColorRecord>(node, key);
      if (record?.version === 1 && record.expected === JSON.stringify(live)) spans.push({ start, end });
    } else {
      const record = readNodeData<ImageRecord>(node, key);
      const paint = live.paints[Number(index)];
      if (record?.version === 1 && paint?.type === 'IMAGE' && record.result === paint.imageHash) spans.push({ start, end });
    }
  }
  return spans;
}

function* splitTextSpans(
  segments: Array<Pick<StyledTextSegment, 'fills' | 'fillStyleId' | 'start' | 'end'>>,
  spans: TextSpan[],
) {
  // Figma can merge adjacent runs after recoloring. Keep the cached ranges as separate slots.
  const cuts = [...new Set(spans.flatMap(({ start, end }) => [start, end]))].sort((a, b) => a - b);
  let index = 0;
  for (const segment of segments) {
    let start = segment.start;
    while (cuts[index] <= start) index++;
    while (cuts[index] < segment.end) {
      const end = cuts[index++];
      yield { ...segment, start, end };
      start = end;
    }
    yield { ...segment, start };
  }
}

function selectionHasOriginals() {
  return slots.some(slot => originals.get(slot.nodeId)?.has(slot.part));
}

function restoreColorState(hasProtectedColors: boolean) {
  const colorSlots = slots.filter(slot => slot.hasColor);
  let state: ColorState | undefined;
  for (const slot of colorSlots) {
    const key = paintKey(slot.nodeId, slot.part);
    const saved = savedColors.get(key);
    if (!saved || (state && state.signature !== saved.signature)) return;
    if (hasProtectedColors && saved.protectedColors !== editProtected) return;
    if (saved.paints.get(key)?.expected !== slot.expected) return;
    state = saved;
  }
  if (!state) return;

  const targets: Edit['targets'] = {};
  for (const slot of colorSlots) {
    const key = paintKey(slot.nodeId, slot.part);
    const saved = savedColors.get(key)!;
    const paint = saved.paints.get(key)!;
    slot.original = paint.original;
    slot.resolved = paint.resolved;
    if (saved.edit) mapPaintColors(paint.resolved, color => {
      const id = swatchId(color);
      const target = saved.edit?.targets[id];
      if (target) targets[id] = target;
      return color;
    });
  }
  initialEdit = currentEdit = state.edit && { ...state.edit, targets };
}

async function readSelection(confirmed = false) {
  restoreImageDraft();
  checkpoint();
  if (!sameSelection()) editProtected = false;
  if (page?.id !== figma.currentPage.id) {
    page?.off?.('nodechange', refreshChangedPaints);
    figma.currentPage.on?.('nodechange', refreshChangedPaints);
  }
  initialEdit = currentEdit = undefined;

  if (!confirmed) session++;
  const revision = selectionRevision;
  const isCurrent = () => !closing && revision === selectionRevision;
  selectionSettled = false;
  waitingRevision = undefined;
  page = figma.currentPage;
  selected = page.selection;
  slots.length = 0;
  stagedImages = undefined;
  const images = imageSources = new Map<string, ImageSource>();
  let nodes: Iterable<SceneNode | null> = selectedNodes(selected);
  if (confirmedRevision !== revision) {
    const checked: (SceneNode | null)[] = [];
    let count = 0;
    for (const node of nodes) {
      if (!node) {
        await yieldSelectionThread();
        if (!isCurrent()) return;
      } else if (++count > selectionLimit) {
        if (!isCurrent() || !sameSelection()) return;
        waitingRevision = revision;
        selectionSettled = true;
        post({ type: 'selection-limit', session, limit: selectionLimit });
        return;
      }
      checked.push(node);
    }
    nodes = checked;
  }
  const imageRecords: ImageRecord[] = [];

  const swatches = new Map<string, Swatch>();
  const pending: Promise<void>[] = [];
  const fonts = new Map<string, Promise<void>>();
  const variables = new Map<string, Promise<Variable | null>>();
  let protectedCount = 0;

  function capture(node: SceneNode, part: string, original: PaintState, access: Access, span?: TextSpan) {
    function addSlot(resolved: PaintList) {
      if (!isCurrent()) return;
      let hasColor = false;
      const linked = Boolean(original.style);
      const expected = JSON.stringify(original);
      const key = paintKey(node.id, part);
      const persisted = recoverColorRecord(node, part, original, expected, access.read);
      const cached = savedColors.get(key)?.paints.get(key);
      const protectedPaint = cached?.expected === expected ? cached.original : original;
      mapPaintColors(protectedPaint.paints, (color, alias) => {
        if (protectedPaint.style || alias) protectedCount++;
        return color;
      });
      mapPaintColors(resolved, (color, alias) => {
        if (editProtected || !(linked || alias)) hasColor = true;
        return color;
      });

      const records = new Map<number, ImageRecord>();
      for (const [index, paint] of original.paints.entries()) {
        if (paint.type !== 'IMAGE' || !paint.imageHash || paint.visible === false || linked) continue;
        const record = imageRecord(node, part, index, paint.imageHash);
        const id = JSON.stringify([node.id, part, index, record.result]);
        const { source: hash } = record;
        const source = images.get(hash) ?? { hash, name: node.name, count: 0, paintIds: [] };
        source.count++;
        source.paintIds.push(id);
        images.set(hash, source);
        records.set(index, record);
        imageRecords.push(record);
      }
      if (!hasColor && !records.size) return;
      const baseline = persisted?.original ?? original;
      const baselinePaints = baseline.paints.map((paint, index) => {
        const record = records.get(index);
        return record && paint.type === 'IMAGE' && record.source !== paint.imageHash ? { ...paint, imageHash: record.source } : paint;
      });
      const baselineState = { ...baseline, paints: baselinePaints };
      if (JSON.stringify(baselineState) !== expected) {
        const saved = originals.get(node.id) ?? new Map<string, CachedPaint>();
        if (!saved.has(part)) saved.set(part, { original: baselineState, expected, span, read: access.read });
        originals.set(node.id, saved);
      }
      slots.push({
        ...access, node, nodeId: node.id, layerName: node.name || 'Layer', part, span, original, resolved,
        expected, unavailable: false, hasColor, images: records,
      });
    }

    const aliases = new Set<string>();
    if (editProtected) mapPaintColors(original.paints, (color, alias) => {
      if (alias) aliases.add(alias.id);
      return color;
    });
    if (!aliases.size) {
      addSlot(original.paints);
      return;
    }

    return Promise.all([...aliases].map(async id => {
      let promise = variables.get(id);
      if (!promise) {
        promise = figma.variables.getVariableByIdAsync(id).catch(() => null);
        variables.set(id, promise);
      }
      try {
        const color = (await promise)?.resolveForConsumer(node).value;
        return [id, color && typeof color === 'object' && 'r' in color ? color : undefined] as const;
      } catch {
        return [id, undefined] as const;
      }
    })).then(entries => {
      const colors = new Map(entries);
      addSlot(mapPaintColors(original.paints, (color, alias) => alias ? colors.get(alias.id) ?? color : color));
    });
  }

  for (const node of nodes) {
    if (!node) {
      await Promise.all(pending.splice(0));
      await yieldSelectionThread();
      if (!isCurrent()) return;
      continue;
    }
    const spans = cachedSpans(node.id);
    if (node.type === 'TEXT' || node.type === 'TEXT_PATH') spans.push(...storedTextSpans(node));
    const usable = () => !node.removed && !node.locked && node.visible;
    const track = (task: Promise<void> | void) => { if (task) pending.push(task); };

    if ('fills' in node && node.fills !== figma.mixed && node.fillStyleId !== figma.mixed && !spans.length) {
      track(capture(node, 'fills', { paints: node.fills, style: node.fillStyleId }, {
        read: () => usable() ? snapshot(node.fills, node.fillStyleId) : null,
        write: paints => { node.fills = paints; },
        setStyle: id => node.setFillStyleIdAsync(id),
      }));
    } else if (node.type === 'TEXT' || node.type === 'TEXT_PATH') {
      const text = node.characters;
      const segments = node.getStyledTextSegments(['fills', 'fillStyleId']);
      for (const { fills, fillStyleId, start, end } of splitTextSpans(segments, spans)) {
        const access: Access = {
          read: () => usable() && node.characters === text
            ? snapshot(node.getRangeFills(start, end), node.getRangeFillStyleId(start, end)) : null,
          write: paints => node.setRangeFills(start, end, [...paints]),
          setStyle: id => node.setRangeFillStyleIdAsync(start, end, id),
        };
        const add = () => capture(node, `text:${start}:${end}`, { paints: fills, style: fillStyleId }, access, { start, end });
        if (fillStyleId && !editProtected || !fills.some(paint => paint.visible !== false &&
          (paint.type === 'SOLID' || paint.type === 'IMAGE' || 'gradientStops' in paint))) {
          track(add());
          continue;
        }

        const loading = node.getRangeAllFontNames(start, end).map(font => {
          const key = JSON.stringify(font);
          const existing = fonts.get(key);
          if (existing) return existing;
          const promise = figma.loadFontAsync(font);
          fonts.set(key, promise);
          return promise;
        });

        pending.push(Promise.allSettled(loading).then(results => {
          if (isCurrent() && !results.some(result => result.status === 'rejected')) return add();
        }));
      }
    }

    if ('strokes' in node) {
      track(capture(node, 'strokes', { paints: node.strokes, style: node.strokeStyleId }, {
        read: () => usable() ? snapshot(node.strokes, node.strokeStyleId) : null,
        write: paints => { node.strokes = paints; },
        setStyle: id => node.setStrokeStyleIdAsync(id),
      }));
    }
  }

  if (pending.length) await Promise.all(pending);
  if (!isCurrent() || !sameSelection()) return;
  restoreColorState(protectedCount > 0);
  for (const [index, slot] of slots.entries()) {
    if (index > 0 && index % selectionBatchSize === 0) {
      await yieldSelectionThread();
      if (!isCurrent()) return;
    }
    if (!slot.hasColor) continue;
    mapPaintColors(slot.resolved, (color, alias) => {
      if (!editProtected && (slot.original.style || alias)) return color;
      const id = swatchId(color);
      const swatch = swatches.get(id);
      if (swatch) swatch.count++;
      else swatches.set(id, { id, color: { r: color.r, g: color.g, b: color.b }, count: 1 });
      return color;
    });
  }
  const firstImage = imageRecords[0];
  const imageEdit = firstImage && imageRecords.every(record => sameImageEdit(record.applied, firstImage.applied)) ? {
    applied: firstImage.applied,
    draft: firstImage.draft && imageRecords.every(record => record.draft && sameImageEdit(record.draft, firstImage.draft!))
      ? firstImage.draft : undefined,
  } : undefined;
  selectionSettled = true;
  post({
    type: 'selection', session, selectionKey: JSON.stringify([page.id, selected.map(node => node.id).sort()]),
    swatches: [...swatches.values()], images: [...images.values()], protectedCount, editProtected,
    hasOriginals: selectionHasOriginals(), edit: currentEdit, imageEdit,
  });
}

async function writePaints(slot: Slot, target: PaintState, live: PaintState, original: PaintState) {
  if (target.style !== live.style) await slot.setStyle(target.style);
  try {
    if (!target.style) slot.write(target.paints);
  } catch (error) {
    if (live.style !== target.style) await slot.setStyle(live.style);
    throw error;
  }
  const result = slot.read();
  if (!result) throw new Error('Color property unavailable after update');
  slot.expected = JSON.stringify(result);
  if (slot.expected === JSON.stringify(original)) {
    forgetOriginal(slot.nodeId, slot.part);
  } else {
    const cached = originals.get(slot.nodeId) ?? new Map<string, CachedPaint>();
    cached.set(slot.part, { original, expected: slot.expected, read: slot.read, span: slot.span });
    originals.set(slot.nodeId, cached);
  }
  return result;
}
function warnSkipped(skipped: number) {
  if (skipped) post({ type: 'warning', session, text: `Colors that could not be updated: ${skipped}` });
}

async function writeSelection(
  next: (slot: Slot, live: PaintState, saved?: CachedPaint) => PaintState,
  matches: (slot: Slot, saved?: CachedPaint) => boolean = () => true,
) {
  let skipped = 0;
  const revision = selectionRevision;
  for (const [index, slot] of slots.entries()) {
    if (index > 0 && index % selectionBatchSize === 0) await yieldSelectionThread();
    if (closing || revision !== selectionRevision) break;
    const saved = originals.get(slot.nodeId)?.get(slot.part);
    if (!matches(slot, saved)) continue;
    if (slot.unavailable) {
      skipped++;
      continue;
    }

    try {
      const live = slot.read();
      if (!live || JSON.stringify(live) !== slot.expected) {
        forgetOriginal(slot.nodeId, slot.part);
        throw new Error('Paint changed since selection');
      }
      const paints = next(slot, live, saved);
      if (JSON.stringify(paints) === slot.expected) continue;

      const original = saved?.original ?? slot.original;
      const existing = pendingChanges.get(slot);
      const after = await writePaints(slot, paints, live, original);
      pendingChanges.set(slot, { slot, before: existing?.before ?? live, after, original });
    } catch {
      slot.unavailable = true;
      skipped++;
    }
  }
  return skipped;
}

async function render(edit?: Edit) {
  restoreImageDraft();
  currentEdit = edit;
  const skipped = await writeSelection((slot, live, saved) => {
    if (!edit) return saved?.original ?? live;
    const linked = Boolean(slot.original.style);
    const paints = mapPaintColors(slot.resolved, (color, alias) =>
      !editProtected && (linked || alias) ? color : previewColor(color, swatchId(color), edit),
    editProtected ? paint => figma.variables.setBoundVariableForPaint(paint, 'color', null) : undefined);
    return paints === slot.resolved ? slot.original : { paints, style: '' };
  }, (_slot, saved) => Boolean(edit || saved));
  if (!edit) {
    for (const slot of slots) {
      if (slot.unavailable || !slot.images.size) continue;
      const live = slot.read();
      if (!live || JSON.stringify(live) !== slot.expected) continue;
      for (const [index, record] of slot.images) {
        if (record.result === record.source && sameImageEdit(record.applied, neutralImage) && !record.draft) continue;
        const paint = live.paints[index];
        if (paint?.type !== 'IMAGE' || paint.imageHash !== record.source) continue;
        const key = imageDataKey(slot.part, index);
        const change = pendingChanges.get(slot) ?? { slot, before: live, after: live, original: slot.original };
        (change.images ??= []).push({ key, before: record });
        pendingChanges.set(slot, change);
        writeNodeData(slot.node, key);
      }
    }
  }
  warnSkipped(skipped);
}

function refreshChangedPaints(event: NodeChangeEvent) {
  const changed = new Set(event.nodeChanges.map(change => change.node.id));
  void schedule(async () => {
    if (slots.some(slot => !slot.unavailable && changed.has(slot.nodeId) && JSON.stringify(slot.read()) !== slot.expected)) {
      await readSelection();
    }
  });
}

function restoreImageDraft() {
  for (const [slot, original] of imageDraft) {
    try {
      if (JSON.stringify(slot.read()) !== slot.expected) continue;
      slot.write(original.paints);
      slot.expected = JSON.stringify(slot.read());
    } catch {
      // The document may have changed since the preview was written.
    }
  }
  imageDraft.clear();
}

function previewImages(job: number) {
  if (stagedImages?.job !== job) return;
  const { replacements } = stagedImages;
  stagedImages = undefined;
  for (const slot of slots) {
    if (slot.unavailable || slot.original.style) continue;
    try {
      const live = slot.read();
      if (!live || JSON.stringify(live) !== slot.expected) continue;
      const original = imageDraft.get(slot) ?? live;
      const paints = replaceImageHashes(original.paints, replacements, index => slot.images.get(index)?.source);
      if (!imageDraft.has(slot) && paints === original.paints) continue;
      slot.write(paints);
      slot.expected = JSON.stringify(slot.read());
      imageDraft.set(slot, original);
    } catch {
      // A failed paint remains unchanged.
    }
  }
}

async function loadImage(message: Extract<UIMessage, { type: 'load-image' }>) {
  if (!selectionSettled || waitingRevision !== undefined) return;
  let bytes: Uint8Array | null = null;
  try {
    if (message.session === session && sameSelection() && imageSources.has(message.hash)) bytes = await figma.getImageByHash(message.hash)?.getBytesAsync() ?? null;
  } catch {
    // The backing image might be unavailable while the file is offline.
  }
  if (message.session === session && sameSelection()) {
    post({ type: 'image-data', session, request: message.request, bytes });
  }
}

function storeImage(message: Extract<UIMessage, { type: 'store-image' }>) {
  let ok = false;
  try {
    if (imageSources.has(message.hash)) {
      if (stagedImages?.job !== message.job) stagedImages = { job: message.job, replacements: new Map() };
      stagedImages.replacements.set(message.hash, {
        hash: figma.createImage(message.bytes).hash,
        scale: message.scale ?? 1,
      });
      ok = true;
    }
  } catch {
    // Figma validates the encoded image and its dimensions.
  }
  post({ type: 'image-stored', session, request: message.request, ok });
}

async function applyImages(job: number, edit: ImageAdjustments) {
  restoreImageDraft();
  const replacements = stagedImages?.job === job ? stagedImages.replacements : new Map<string, ImageReplacement>();
  stagedImages = undefined;
  checkpoint();
  const skipped = await writeSelection(
    (slot, live) => ({ ...live, paints: replaceImageHashes(live.paints, replacements, index => slot.images.get(index)?.source) }),
    slot => slot.images.size > 0,
  );
  const selectionChanged = !sameSelection();
  const changed = new Set<string>();
  for (const slot of slots) {
    if (slot.unavailable || (selectionChanged && !pendingChanges.has(slot))) continue;
    const live = slot.read();
    if (!live || JSON.stringify(live) !== slot.expected) continue;
    for (const [index, record] of slot.images) {
      const replacement = replacements.get(record.source);
      const paint = live.paints[index];
      if (!replacement || paint?.type !== 'IMAGE' || paint.imageHash !== replacement.hash) continue;
      const key = imageDataKey(slot.part, index);
      const next = { ...record, result: replacement.hash, applied: edit, draft: undefined };
      const before: ImageRecord = { ...record, draft: undefined };
      const change = pendingChanges.get(slot) ?? { slot, before: live, after: live, original: slot.original };
      (change.images ??= []).push({ key, before, after: next });
      pendingChanges.set(slot, change);
      writeNodeData(slot.node, key, next);
      changed.add(slot.nodeId);
    }
  }
  const updated = changed.size;
  post({ type: 'images-applied', session, updated, skipped });
  if (updated) await readSelection();
}

function sameEdit(before: Edit, after: Edit) {
  const entries = Object.entries(before.targets);
  return JSON.stringify(before.adjustments) === JSON.stringify(after.adjustments) &&
    JSON.stringify(before.linkedWheel) === JSON.stringify(after.linkedWheel) &&
    entries.length === Object.keys(after.targets).length &&
    entries.every(([id, target]) => JSON.stringify(target) === JSON.stringify(after.targets[id]));
}

function checkpoint() {
  const edited = !sameEdit(initialEdit ?? neutralEdit, currentEdit ?? neutralEdit);
  if (!pendingChanges.size && !edited) return;
  const changes = [...pendingChanges.values()].filter(change =>
    change.images?.length || JSON.stringify(change.before) !== JSON.stringify(change.after));
  if (changes.length || edited) {
    let color: Step['color'];
    if (edited) {
      const before: NonNullable<Step['color']>['before'] = new Map();
      const paints: ColorState['paints'] = new Map();
      for (const slot of slots) {
        if (!slot.hasColor || slot.unavailable) continue;
        const { node, part, original, resolved, expected, read } = slot;
        const key = paintKey(slot.nodeId, slot.part);
        const prior = savedColors.get(key);
        const change = pendingChanges.get(slot);
        const previousPaint = change ? JSON.stringify(change.before) : expected;
        before.set(key, {
          state: prior?.paints.get(key)?.expected === previousPaint ? prior : undefined,
          expected: previousPaint,
        });
        paints.set(key, { node, part, original, resolved, expected, read });
      }
      const signature = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
      const after = { edit: currentEdit, protectedColors: editProtected, signature, paints };
      color = { before, after };
      for (const slot of slots) {
        const key = paintKey(slot.nodeId, slot.part);
        if (!paints.has(key)) continue;
        savedColors.set(key, after);
        saveColorRecord(slot.node, slot.part, after);
      }
    }
    past.push({ color, changes });
    recordEditedLayers(changes);
    if (changes.length || color?.after.paints.size) figma.commitUndo();
    if (past.length > 60) past.shift();
    future.length = 0;
  }
  pendingChanges.clear();
  initialEdit = currentEdit;
}

function restoreColorHistory(color: NonNullable<Step['color']>, undo: boolean) {
  let restored = false;
  for (const [key, paint] of color.after.paints) {
    const prior = color.before.get(key);
    const previous = undo ? color.after : prior?.state;
    const next = undo ? prior?.state : color.after;
    const expected = undo ? prior?.expected : paint.expected;
    if (savedColors.get(key)?.signature !== previous?.signature || JSON.stringify(paint.read()) !== expected) continue;
    if (next) savedColors.set(key, next);
    else savedColors.delete(key);
    saveColorRecord(paint.node, paint.part, next);
    restored = true;
  }
  return restored;
}

async function restoreHistory(undo: boolean) {
  restoreImageDraft();
  checkpoint();
  const source = undo ? past : future;
  const destination = undo ? future : past;
  let skipped = 0;

  while (source.length) {
    const step = source.pop()!;
    const applied: PaintChange[] = [];
    for (const change of step.changes) {
      const { slot, original, before, after } = change;
      try {
        const expected = undo ? after : before;
        const live = slot.read();
        if (!live || JSON.stringify(live) !== JSON.stringify(expected)) continue;
        await writePaints(slot, undo ? before : after, live, original);
        for (const image of change.images ?? []) writeNodeData(slot.node, image.key, undo ? image.before : image.after);
        applied.push(change);
      } catch {
        // Deleted or newly protected layers cannot be restored.
      }
    }
    skipped += step.changes.length - applied.length;
    const restored = step.color && restoreColorHistory(step.color, undo);
    if (!applied.length && !restored) continue;

    if (applied.length || restored) figma.commitUndo();
    destination.push({ ...step, changes: applied });
    await readSelection();
    warnSkipped(skipped);
    return;
  }

  if (skipped) {
    await readSelection();
    warnSkipped(skipped);
  }
}

figma.showUI(__html__, { width: 384, height: 632 });

figma.on('close', () => {
  closing = true;
  restoreImageDraft();
  checkpoint();
});

figma.on('selectionchange', () => {
  selectionRevision++;
  void schedule(async () => {
    if (!selectionSettled || !sameSelection() || (waitingRevision !== undefined && waitingRevision !== selectionRevision)) {
      await readSelection();
    }
  });
});

figma.ui.onmessage = (message: UIMessage) => {
  if (message.type === 'load-image') return loadImage(message);
  return schedule(async () => {
    if (message.type === 'ready') {
      await readSelection();
      return;
    }
    if (message.session !== session || !sameSelection()) return;
    if (message.type === 'load-selection') {
      if (waitingRevision !== selectionRevision) return;
      confirmedRevision = selectionRevision;
      try {
        await readSelection(true);
      } catch (error) {
        if (confirmedRevision === selectionRevision) {
          waitingRevision = selectionRevision;
          selectionSettled = true;
        }
        throw error;
      }
      return;
    }
    if (!selectionSettled || waitingRevision !== undefined) return;

    switch (message.type) {
      case 'set-protected':
        restoreImageDraft();
        checkpoint();
        editProtected = message.enabled;
        await readSelection();
        break;
      case 'store-image':
        storeImage(message);
        break;
      case 'apply-images':
        await applyImages(message.job, message.edit ?? neutralImage);
        break;
      case 'remember-image-draft':
        rememberImageDraft(message.edit);
        break;
      case 'preview-images':
        previewImages(message.job);
        break;
      case 'discard-image-preview':
        stagedImages = undefined;
        restoreImageDraft();
        break;
      case 'undo':
      case 'redo':
        await restoreHistory(message.type === 'undo');
        break;
      case 'reset':
        checkpoint();
        await render();
        await readSelection();
        break;
      case 'preview':
      case 'checkpoint':
        await render(message.edit);
        if (message.type === 'checkpoint') checkpoint();
        break;
    }
  });
};
