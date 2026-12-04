import { neutral, type Color } from './color.ts';
import { mapPaintColors, replaceImageHashes, swatchId, type ImageReplacement } from './paints.ts';
import { previewColor, type Edit, type EditedLayer, type ImageSource, type PluginMessage, type Swatch, type UIMessage } from './protocol.ts';

type PaintList = readonly Paint[];
type PaintState = { paints: PaintList; style: string };
type TextSpan = { start: number; end: number };
type Access = {
  read: () => PaintState | null;
  write: (paints: PaintList) => void;
  setStyle: (style: string) => Promise<void>;
};
type Slot = Access & {
  nodeId: string;
  layerName: string;
  part: string;
  span?: TextSpan;
  original: PaintState;
  resolved: PaintList;
  expected: string;
  unavailable: boolean;
};
type CachedPaint = Pick<Slot, 'original' | 'expected' | 'read' | 'span'>;
type PaintChange = { slot: Slot; before: PaintState; after: PaintState; original: PaintState };
type Step = { session: number; before?: Edit; after?: Edit; changes: PaintChange[] };

function snapshot(paints: PaintList | typeof figma.mixed, style: string | typeof figma.mixed): PaintState | null {
  return paints === figma.mixed || style === figma.mixed ? null : { paints, style };
}

const neutralEdit: Edit = { adjustments: neutral, targets: {} };
const pendingChanges = new Map<Slot, PaintChange>();
const past: Step[] = [];
const future: Step[] = [];
let initialEdit: Edit | undefined;
let currentEdit: Edit | undefined;

const slots: Slot[] = [];
const originals = new Map<string, Map<string, CachedPaint>>();
let page: PageNode | undefined;
let selected: readonly SceneNode[] = [];
let session = 0;
let imageSources = new Map<string, ImageSource>();
let stagedImages: { job: number; replacements: Map<string, ImageReplacement> } | undefined;
const imageDraft = new Map<Slot, PaintState>();
let editProtected = false;
let queue = Promise.resolve();
const editedLayers = new Map<string, EditedLayer & { time: number }>();
const layerKeyPrefix = 'edited-layer/';
let locatingLayer = 0;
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

function postEditedLayers() {
  const layers = [...editedLayers.values()].sort((a, b) => b.time - a.time)
    .map(({ id, name }) => ({ id, name }));
  post({ type: 'edited-layers', session, layers });
}

function loadEditedLayers() {
  for (const key of figma.root?.getPluginDataKeys() ?? []) {
    if (!key.startsWith(layerKeyPrefix)) continue;
    try {
      const id = key.slice(layerKeyPrefix.length);
      const { name, time } = JSON.parse(figma.root.getPluginData(key));
      if (typeof name === 'string' && Number.isFinite(time)) editedLayers.set(id, { id, name, time });
    } catch {
      // Ignore outdated or malformed metadata.
    }
  }
  postEditedLayers();
}

function recordEditedLayers(changes: PaintChange[]) {
  const time = Date.now();
  for (const { slot } of changes) {
    if (editedLayers.get(slot.nodeId)?.time === time) continue;
    const layer = { id: slot.nodeId, name: slot.layerName, time };
    editedLayers.set(layer.id, layer);
    try {
      figma.root?.setPluginData(layerKeyPrefix + layer.id, JSON.stringify({ name: layer.name, time }));
    } catch {
      // The list remains available for this run if the file cannot store plugin data.
    }
  }
  if (changes.length) postEditedLayers();
}

async function locateLayer(id: string) {
  if (!editedLayers.has(id)) return;
  const request = ++locatingLayer;
  try {
    const node = await figma.getNodeByIdAsync(id);
    if (request !== locatingLayer) return;
    if (!node || !('visible' in node)) {
      editedLayers.delete(id);
      figma.root?.setPluginData(layerKeyPrefix + id, '');
      postEditedLayers();
      post({ type: 'layer-unavailable', id });
      return;
    }
    let parent = node.parent;
    while (parent && parent.type !== 'PAGE') parent = parent.parent;
    if (!parent) return;
    if (parent.id !== figma.currentPage.id) await figma.setCurrentPageAsync(parent);
    if (request !== locatingLayer || node.removed) return;
    figma.currentPage.selection = [node];
    figma.viewport.scrollAndZoomIntoView([node]);
    post({ type: 'layer-located', id });
  } catch {
    if (request === locatingLayer) post({ type: 'layer-unavailable', id });
  }
}

function sameSelection() {
  return page !== undefined && figma.currentPage.id === page.id &&
    selected.length === page.selection.length &&
    selected.every((node, index) => node.id === page?.selection[index]?.id);
}

function* selectedNodes(nodes: readonly SceneNode[]): Generator<SceneNode> {
  const seen = new Set<string>();
  const queue = [...nodes];

  while (queue.length) {
    const node = queue.pop()!;
    if (seen.has(node.id) || node.removed || node.locked || !node.visible) continue;
    seen.add(node.id);
    yield node;

    if ('children' in node) {
      for (let index = node.children.length - 1; index >= 0; index--) queue.push(node.children[index]);
    }
  }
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

async function readSelection() {
  restoreImageDraft();
  checkpoint();
  if (page?.id !== figma.currentPage.id) {
    page?.off?.('nodechange', refreshChangedPaints);
    figma.currentPage.on?.('nodechange', refreshChangedPaints);
  }
  initialEdit = currentEdit = undefined;

  const current = ++session;
  page = figma.currentPage;
  selected = [...page.selection];
  slots.length = 0;
  stagedImages = undefined;
  const images = imageSources = new Map<string, ImageSource>();

  const swatches = new Map<string, Swatch>();
  const pending: Promise<void>[] = [];
  const fonts = new Map<string, Promise<void>>();
  const variables = new Map<string, Promise<Variable | null>>();
  let protectedCount = 0;

  function capture(node: SceneNode, part: string, original: PaintState, access: Access, span?: TextSpan) {
    function addSlot(resolved: PaintList) {
      if (current !== session || !sameSelection()) return;
      let hasColor = false;
      const linked = Boolean(original.style);
      mapPaintColors(resolved, (color, alias) => {
        if (linked || alias) protectedCount++;
        if (editProtected || !(linked || alias)) {
          const id = swatchId(color);
          const swatch = swatches.get(id);
          if (swatch) swatch.count++;
          else swatches.set(id, { id, color: { r: color.r, g: color.g, b: color.b }, count: 1 });
          hasColor = true;
        }
        return color;
      });

      let hasImage = false;
      for (const paint of original.paints) {
        if (paint.type !== 'IMAGE' || !paint.imageHash || paint.visible === false || linked) continue;
        const source = images.get(paint.imageHash);
        if (source) source.count++;
        else images.set(paint.imageHash, { hash: paint.imageHash, name: node.name, count: 1 });
        hasImage = true;
      }
      if (!hasColor && !hasImage) return;
      slots.push({
        ...access, nodeId: node.id, layerName: node.name || 'Layer', part, span, original, resolved,
        expected: JSON.stringify(original), unavailable: false,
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

  for (const node of selectedNodes([...selected].reverse())) {
    const spans = cachedSpans(node.id);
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
          if (current === session && sameSelection() && !results.some(result => result.status === 'rejected')) return add();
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
  if (current !== session || !sameSelection()) return;
  post({
    type: 'selection', session, swatches: [...swatches.values()], images: [...images.values()], protectedCount, editProtected,
    hasOriginals: selectionHasOriginals(),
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
  const editedNodes = new Set<string>();
  let skipped = 0;
  for (const slot of slots) {
    if (!sameSelection()) break;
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
      editedNodes.add(slot.nodeId);
    } catch {
      slot.unavailable = true;
      skipped++;
    }
  }
  return { updated: editedNodes.size, skipped };
}

async function render(edit?: Edit) {
  restoreImageDraft();
  currentEdit = edit;
  const { skipped } = await writeSelection((slot, live, saved) => {
    if (!edit) return saved?.original ?? live;
    const linked = Boolean(slot.original.style);
    const paints = mapPaintColors(slot.resolved, (color, alias) =>
      !editProtected && (linked || alias) ? color : previewColor(color, swatchId(color), edit),
    editProtected ? paint => figma.variables.setBoundVariableForPaint(paint, 'color', null) : undefined);
    return paints === slot.resolved ? slot.original : { paints, style: '' };
  }, (_slot, saved) => Boolean(edit || saved));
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
      const paints = replaceImageHashes(original.paints, replacements);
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

async function applyImages(job: number) {
  restoreImageDraft();
  const replacements = stagedImages?.job === job ? stagedImages.replacements : new Map<string, ImageReplacement>();
  stagedImages = undefined;
  checkpoint();
  const { updated, skipped } = await writeSelection(
    (_slot, live) => ({ ...live, paints: replaceImageHashes(live.paints, replacements) }),
    slot => !slot.original.style && slot.original.paints.some(paint =>
      paint.type === 'IMAGE' && paint.visible !== false && Boolean(paint.imageHash && replacements.has(paint.imageHash))),
  );
  post({ type: 'images-applied', session, updated, skipped });
  if (updated) await readSelection();
}

function checkpoint() {
  const edited = JSON.stringify(initialEdit ?? neutralEdit) !== JSON.stringify(currentEdit ?? neutralEdit);
  if (!pendingChanges.size && !edited) return;
  const changes = [...pendingChanges.values()].filter(change =>
    JSON.stringify(change.before) !== JSON.stringify(change.after));
  if (changes.length || edited) {
    past.push({ session, before: initialEdit, after: currentEdit, changes });
    recordEditedLayers(changes);
    if (changes.length) figma.commitUndo();
    if (past.length > 60) past.shift();
    future.length = 0;
  }
  pendingChanges.clear();
  initialEdit = currentEdit;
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
        applied.push(change);
      } catch {
        // Deleted or newly protected layers cannot be restored.
      }
    }
    skipped += step.changes.length - applied.length;
    if (!applied.length && (step.changes.length || step.session !== session)) continue;

    if (applied.length) figma.commitUndo();
    destination.push({ ...step, changes: applied });
    if (!skipped && step.session === session) {
      initialEdit = currentEdit = undo ? step.before : step.after;
      post({ type: 'edit', session, edit: currentEdit, hasOriginals: selectionHasOriginals() });
    } else {
      await readSelection();
      warnSkipped(skipped);
    }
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
  void schedule(async () => {
    if (!sameSelection()) await readSelection();
  });
});

figma.ui.onmessage = (message: UIMessage) => {
  if (message.type === 'load-image') return loadImage(message);
  if (message.type === 'locate-layer') return locateLayer(message.id);
  return schedule(async () => {
    if (message.type === 'ready') {
      loadEditedLayers();
      await readSelection();
      return;
    }
    if (message.type === 'edited-layers') {
      if (pendingChanges.size) checkpoint();
      else postEditedLayers();
      return;
    }
    if (message.session !== session || !sameSelection()) return;

    switch (message.type) {
      case 'set-protected':
        editProtected = message.enabled;
        await readSelection();
        break;
      case 'store-image':
        storeImage(message);
        break;
      case 'apply-images':
        await applyImages(message.job);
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
