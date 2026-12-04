import { neutral } from './color.ts';
import { mapPaintColors, swatchId } from './paints.ts';
import { previewColor, type Edit, type PluginMessage, type Swatch, type UIMessage } from './protocol.ts';

type PaintList = readonly Paint[];
type TextSpan = { start: number; end: number };
type Slot = {
  nodeId: string;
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

function post(message: PluginMessage) {
  figma.ui.postMessage(message);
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

    if (!hasColor) return;
    const initial = JSON.stringify(original);
    slots.push({ nodeId: node.id, part, span, original, read, write, initial, expected: initial, unavailable: false });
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
          (paint.type === 'SOLID' || 'gradientStops' in paint))) {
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
    type: 'selection', session, swatches: [...swatches.values()], protectedCount,
    hasOriginals: selectionHasOriginals(),
  });
}

function writeColor(slot: Slot, paints: PaintList, original: PaintList): PaintList {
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

function render(edit?: Edit) {
  currentEdit = edit;
  let skipped = 0;
  for (const slot of slots) {
    const saved = originals.get(slot.nodeId)?.get(slot.part);
    if (!edit && !saved) continue;
    if (slot.unavailable) {
      skipped++;
      continue;
    }

    try {
      const live = slot.read();
      if (!live || JSON.stringify(live) !== slot.expected) {
        forgetOriginal(slot.nodeId, slot.part);
        throw new Error('Color property changed since selection');
      }

      const original = saved?.original ?? slot.original;
      const paints = edit
        ? mapPaintColors(slot.original, (color, linked) => linked ? color : previewColor(color, swatchId(color), edit))
        : original;
      if (JSON.stringify(paints) === slot.expected) continue;

      const existing = pendingChanges.get(slot);
      const after = writeColor(slot, paints, original);
      pendingChanges.set(slot, { slot, before: existing?.before ?? live, after, original });
    } catch {
      slot.unavailable = true;
      skipped++;
    }
  }
  warnSkipped(skipped);
}

function checkpoint() {
  const edited = JSON.stringify(initialEdit ?? neutralEdit) !== JSON.stringify(currentEdit ?? neutralEdit);
  if (!pendingChanges.size && !edited) return;
  const changes = [...pendingChanges.values()].filter(change =>
    JSON.stringify(change.before) !== JSON.stringify(change.after));
  if (changes.length || edited) {
    past.push({ session, before: initialEdit, after: currentEdit, changes });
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
      writeColor(slot, undo ? before : after, original);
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

figma.showUI(__html__, { width: 378, height: 625 });

figma.on('selectionchange', () => {
  if (!sameSelection()) void readSelection(true);
});

figma.ui.onmessage = (message: UIMessage) => {
  if (message.type === 'ready') {
    void readSelection();
    return;
  }
  if (message.session !== session || !sameSelection()) return;

  switch (message.type) {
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
