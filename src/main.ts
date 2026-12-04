import { neutral } from './color.ts';
import { mapPaintColors, replaceImageHashes, swatchId } from './paints.ts';
import { previewColor, type Edit, type EditedLayer, type ImageSource, type PluginMessage, type Swatch, type UIMessage } from './protocol.ts';

type PaintList = readonly Paint[];
type TextSpan = { start: number; end: number };
type Slot = {
  nodeId: string;
  layerName: string;
  part: string;
  span?: TextSpan;
  original: PaintList;
  expected: string;
  read: () => PaintList | null;
  write: (paints: PaintList) => void;
  initial: string;
  unavailable: boolean;
};

type CachedPaint = Pick<Slot, 'original' | 'expected' | 'read' | 'span'>;
type PaintChange = { slot: Slot; before: PaintList; after: PaintList; original: PaintList };
type Step = { session: number; before?: Edit; after?: Edit; changes: PaintChange[] };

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
let stagedImages: { job: number; replacements: Map<string, string> } | undefined;
const editedLayers = new Map<string, EditedLayer & { time: number }>();
const layerKeyPrefix = 'edited-layer/';
let locatingLayer = 0;
let closing = false;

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

async function readSelection(commit = false) {
  checkpoint();
  initialEdit = currentEdit = undefined;
  if (commit && slots.some(slot => !slot.unavailable && slot.expected !== slot.initial)) figma.commitUndo();

  const current = ++session;
  page = figma.currentPage;
  selected = [...page.selection];
  slots.length = 0;
  stagedImages = undefined;
  const images = imageSources = new Map<string, ImageSource>();

  const swatches = new Map<string, Swatch>();
  const pending: Promise<void>[] = [];
  const fonts = new Map<string, Promise<void>>();
  let protectedCount = 0;

  function capture(
    node: SceneNode,
    part: string,
    original: PaintList,
    linked: boolean,
    read: Slot['read'],
    write: Slot['write'],
    unavailable = false,
    span?: TextSpan,
  ) {
    let hasColor = false;
    mapPaintColors(original, (color, protectedColor) => {
      if (protectedColor || unavailable) {
        protectedCount++;
      } else {
        const id = swatchId(color);
        const swatch = swatches.get(id);
        if (swatch) swatch.count++;
        else swatches.set(id, { id, color: { r: color.r, g: color.g, b: color.b }, count: 1 });
        hasColor = true;
      }
      return color;
    }, linked);

    let hasImage = false;
    for (const paint of original) {
      if (paint.type !== 'IMAGE' || !paint.imageHash || paint.visible === false) continue;
      if (linked || unavailable) {
        protectedCount++;
        continue;
      }
      const source = images.get(paint.imageHash);
      if (source) source.count++;
      else images.set(paint.imageHash, { hash: paint.imageHash, name: node.name, count: 1 });
      hasImage = true;
    }
    if (!hasColor && !hasImage) return;
    const initial = JSON.stringify(original);
    slots.push({
      nodeId: node.id, layerName: node.name || 'Layer', part, span, original,
      read, write, initial, expected: initial, unavailable: false,
    });
  }

  for (const node of selectedNodes([...selected].reverse())) {
    const spans = cachedSpans(node.id);
    if ('fills' in node && node.fills !== figma.mixed && node.fillStyleId !== figma.mixed && !spans.length) {
      capture(node, 'fills', node.fills, Boolean(node.fillStyleId),
        () => !node.removed && !node.locked && node.visible && node.fills !== figma.mixed && node.fillStyleId === '' ? node.fills : null,
        paints => { node.fills = paints; });
    } else if (node.type === 'TEXT' || node.type === 'TEXT_PATH') {
      const text = node.characters;
      const segments = node.getStyledTextSegments(['fills', 'fillStyleId']);
      for (const { fills, fillStyleId, start, end } of splitTextSpans(segments, spans)) {
        const span = { start, end };
        const part = `text:${start}:${end}`;
        const read = () => {
          if (node.removed || node.locked || !node.visible || node.characters !== text || node.getRangeFillStyleId(start, end) !== '') return null;
          const paints = node.getRangeFills(start, end);
          return paints === figma.mixed ? null : paints;
        };
        const write = (paints: PaintList) => node.setRangeFills(start, end, [...paints]);
        if (fillStyleId || !fills.some(paint => paint.visible !== false &&
          (paint.type === 'SOLID' || paint.type === 'IMAGE' || 'gradientStops' in paint))) {
          capture(node, part, fills, Boolean(fillStyleId), read, write, false, span);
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
          if (current !== session || !sameSelection()) return;
          const failed = results.some(result => result.status === 'rejected') || read() === null;
          capture(node, part, fills, false, read, write, failed, span);
        }));
      }
    }

    if ('strokes' in node) {
      capture(node, 'strokes', node.strokes, Boolean(node.strokeStyleId),
        () => !node.removed && !node.locked && node.visible && node.strokeStyleId === '' ? node.strokes : null,
        paints => { node.strokes = paints; });
    }
  }

  if (pending.length) await Promise.all(pending);
  if (current !== session || !sameSelection()) return;
  post({
    type: 'selection', session, swatches: [...swatches.values()], images: [...images.values()], protectedCount,
    hasOriginals: selectionHasOriginals(),
  });
}

function writePaints(slot: Slot, paints: PaintList, original: PaintList): PaintList {
  slot.write(paints);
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

function writeSelection(
  next: (slot: Slot, live: PaintList, saved?: CachedPaint) => PaintList,
  matches: (slot: Slot, saved?: CachedPaint) => boolean = () => true,
) {
  const editedNodes = new Set<string>();
  let skipped = 0;
  for (const slot of slots) {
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
      const after = writePaints(slot, paints, original);
      pendingChanges.set(slot, { slot, before: existing?.before ?? live, after, original });
      editedNodes.add(slot.nodeId);
    } catch {
      slot.unavailable = true;
      skipped++;
    }
  }
  return { updated: editedNodes.size, skipped };
}

function render(edit?: Edit) {
  currentEdit = edit;
  const { skipped } = writeSelection((slot, live, saved) => edit
    ? mapPaintColors(slot.original, (color, linked) => linked ? color : previewColor(color, swatchId(color), edit))
    : saved?.original ?? live,
    (_slot, saved) => Boolean(edit || saved),
  );
  warnSkipped(skipped);
}

async function loadImage(message: Extract<UIMessage, { type: 'load-image' }>) {
  let bytes: Uint8Array | null = null;
  try {
    if (imageSources.has(message.hash)) bytes = await figma.getImageByHash(message.hash)?.getBytesAsync() ?? null;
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
      stagedImages.replacements.set(message.hash, figma.createImage(message.bytes).hash);
      ok = true;
    }
  } catch {
    // Figma validates the encoded image and its dimensions.
  }
  post({ type: 'image-stored', session, request: message.request, ok });
}

function applyImages(job: number) {
  const replacements = stagedImages?.job === job ? stagedImages.replacements : new Map<string, string>();
  stagedImages = undefined;
  checkpoint();
  const { updated, skipped } = writeSelection(
    (_slot, live) => replaceImageHashes(live, replacements),
    slot => slot.original.some(paint =>
      paint.type === 'IMAGE' && paint.visible !== false && Boolean(paint.imageHash && replacements.has(paint.imageHash))),
  );
  post({ type: 'images-applied', session, updated, skipped });
  if (updated) void readSelection(true);
}

function checkpoint() {
  const edited = JSON.stringify(initialEdit ?? neutralEdit) !== JSON.stringify(currentEdit ?? neutralEdit);
  if (!pendingChanges.size && !edited) return;
  const changes = [...pendingChanges.values()].filter(change =>
    JSON.stringify(change.before) !== JSON.stringify(change.after));
  if (changes.length || edited) {
    past.push({ session, before: initialEdit, after: currentEdit, changes });
    recordEditedLayers(changes);
    if (past.length > 60) past.shift();
    future.length = 0;
  }
  pendingChanges.clear();
  initialEdit = currentEdit;
}

async function restoreHistory(undo: boolean) {
  checkpoint();
  const step = (undo ? past : future).pop();
  if (!step) return;

  const applied: PaintChange[] = [];
  for (const change of step.changes) {
    const { slot, original, before, after } = change;
    try {
      const expected = undo ? after : before;
      if (JSON.stringify(slot.read()) !== JSON.stringify(expected)) continue;
      writePaints(slot, undo ? before : after, original);
      applied.push(change);
    } catch {
      // Deleted or newly protected layers cannot be restored.
    }
  }
  if (applied.length || step.session === session && !step.changes.length) (undo ? future : past).push({ ...step, changes: applied });

  if (step.session === session && applied.length === step.changes.length) {
    initialEdit = currentEdit = undo ? step.before : step.after;
    post({ type: 'edit', session, edit: currentEdit, hasOriginals: selectionHasOriginals() });
  } else {
    await readSelection();
    warnSkipped(step.changes.length - applied.length);
  }
}

figma.showUI(__html__, { width: 384, height: 632 });

figma.on('close', () => {
  closing = true;
  checkpoint();
});

figma.on('selectionchange', () => {
  if (!sameSelection()) void readSelection(true);
});

figma.ui.onmessage = (message: UIMessage) => {
  if (message.type === 'ready') {
    loadEditedLayers();
    void readSelection();
    return;
  }
  if (message.type === 'edited-layers') {
    if (pendingChanges.size) checkpoint();
    else postEditedLayers();
    return;
  }
  if (message.type === 'locate-layer') {
    void locateLayer(message.id);
    return;
  }
  if (message.session !== session || !sameSelection()) return;

  switch (message.type) {
    case 'load-image':
      void loadImage(message);
      break;
    case 'store-image':
      storeImage(message);
      break;
    case 'apply-images':
      applyImages(message.job);
      break;
    case 'undo':
    case 'redo':
      void restoreHistory(message.type === 'undo');
      break;
    case 'reset':
      checkpoint();
      render();
      void readSelection(true);
      break;
    case 'preview':
    case 'checkpoint':
      render(message.edit);
      if (message.type === 'checkpoint') checkpoint();
      break;
  }
};
