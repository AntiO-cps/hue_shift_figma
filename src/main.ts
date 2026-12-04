import { mapPaintColors, swatchId } from './paints.ts';
import { previewColor, type Edit, type PluginMessage, type Swatch, type UIMessage } from './protocol.ts';

type PaintList = readonly Paint[];
type Slot = {
  original: PaintList;
  expected: string;
  read: () => PaintList | null;
  write: (paints: PaintList) => void;
  changed: boolean;
  unavailable: boolean;
};

const slots: Slot[] = [];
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

function addSlot(original: PaintList, read: Slot['read'], write: Slot['write']) {
  slots.push({
    original, read, write, expected: JSON.stringify(original), changed: false, unavailable: false,
  });
}

async function readSelection(keepPreview = false) {
  if (keepPreview && slots.some(slot => slot.changed)) figma.commitUndo();

  const current = ++session;
  page = figma.currentPage;
  selected = [...page.selection];
  slots.length = 0;

  const swatches = new Map<string, Swatch>();
  const layers = new Set<string>();
  const pending: Promise<void>[] = [];
  const fonts = new Map<string, Promise<void>>();
  let protectedCount = 0;

  function capture(
    node: SceneNode,
    original: PaintList,
    linked: boolean,
    read: Slot['read'],
    write: Slot['write'],
    unavailable = false,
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
    layers.add(node.id);
    addSlot(original, read, write);
  }

  for (const node of selectedNodes([...selected].reverse())) {
    if ('fills' in node && node.fills !== figma.mixed && node.fillStyleId !== figma.mixed) {
      capture(node, node.fills, Boolean(node.fillStyleId),
        () => !node.removed && node.fills !== figma.mixed && node.fillStyleId === '' ? node.fills : null,
        paints => { node.fills = paints; });
    } else if (node.type === 'TEXT' || node.type === 'TEXT_PATH') {
      const text = node.characters;
      for (const { fills, fillStyleId, start, end } of node.getStyledTextSegments(['fills', 'fillStyleId'])) {
        const read = () => {
          if (node.removed || node.characters !== text || node.getRangeFillStyleId(start, end) !== '') return null;
          const paints = node.getRangeFills(start, end);
          return paints === figma.mixed ? null : paints;
        };
        const write = (paints: PaintList) => node.setRangeFills(start, end, [...paints]);
        if (fillStyleId || !fills.some(paint => paint.visible !== false &&
          (paint.type === 'SOLID' || 'gradientStops' in paint))) {
          capture(node, fills, Boolean(fillStyleId), read, write);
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
          capture(node, fills, false, read, write, failed);
        }));
      }
    }

    if ('strokes' in node) {
      capture(node, node.strokes, Boolean(node.strokeStyleId),
        () => !node.removed && node.strokeStyleId === '' ? node.strokes : null,
        paints => { node.strokes = paints; });
    }
  }

  if (pending.length) await Promise.all(pending);
  if (current !== session || !sameSelection()) return;
  post({ type: 'selection', session, layers: layers.size, swatches: [...swatches.values()], protectedCount });
}

function render(edit?: Edit) {
  let skipped = 0;
  for (const slot of slots) {
    if (slot.unavailable) {
      skipped++;
      continue;
    }
    if (!edit && !slot.changed) continue;

    try {
      if (JSON.stringify(slot.read()) !== slot.expected) {
        slot.unavailable = true;
        slot.changed = false;
        skipped++;
        continue;
      }

      const paints = edit
        ? mapPaintColors(slot.original, (color, linked) => linked ? color : previewColor(color, swatchId(color), edit))
        : slot.original;
      const encoded = JSON.stringify(paints);
      if (encoded === slot.expected) continue;

      slot.write(paints);
      slot.expected = JSON.stringify(slot.read());
      slot.changed = slot.expected !== JSON.stringify(slot.original);
    } catch {
      slot.unavailable = true;
      skipped++;
    }
  }

  if (skipped) post({ type: 'warning', session, text: `有 ${skipped} 项颜色属性无法更新。重新选择图层后可再试。` });
}

figma.showUI(__html__, { width: 390, height: 716 });

figma.on('selectionchange', () => {
  if (!sameSelection()) void readSelection(true);
});

figma.ui.onmessage = (message: UIMessage) => {
  if (message.type === 'ready') {
    void readSelection();
    return;
  }
  if (message.session !== session || !sameSelection()) return;

  if (message.type === 'reset') {
    render();
    void readSelection();
    return;
  }

  render(message.edit);
  if (message.type === 'apply') void readSelection(true);
};
