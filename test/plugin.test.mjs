import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { adjustColor, formatColor, neutral, parseColor, parseHex, sameColor, toHex } from '../src/color.ts';
import { isAnimatedImage, neutralImage, rasterTransform } from '../src/image-color.ts';
import { applyImageChanges, imageChanges, shiftWheel, splitWheelChanges, toneChanges, wheelChanges } from '../src/adjustment-changes.ts';
import { previewColor } from '../src/protocol.ts';
import { dominantWheelAxis, moveFromPointer, moveLinked, project, swatchState, unproject, wheelColors, wheelEdit, wheelSliders } from '../src/wheel.ts';

const compiled = await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'iife',
  write: false,
});

function solid(hex, options = {}) {
  return { type: 'SOLID', color: parseHex(hex), ...options };
}

function shape(id, fills, options = {}) {
  const data = new Map();
  return {
    id, visible: true, locked: false, fills, fillStyleId: '',
    getPluginData: key => data.get(key) ?? '',
    getPluginDataKeys: () => [...data.keys()],
    setPluginData: (key, value) => { if (value) data.set(key, value); else data.delete(key); },
    ...options,
  };
}

const mixed = Symbol('mixed');

async function runPlugin(selection, { metadata = new Map(), images = new Map(), variables = new Map() } = {}) {
  const messages = [];
  const events = new Map();
  const currentPage = { id: 'page', type: 'PAGE', selection };
  const ui = {
    postMessage: message => messages.push(JSON.parse(JSON.stringify(message))),
  };
  let undoSteps = 0;
  const figma = {
    currentPage, ui, mixed,
    on: (event, handler) => events.set(event, handler),
    showUI() {},
    commitUndo() { undoSteps++; },
    loadFontAsync: () => Promise.resolve(),
    root: {
      setPluginData: (key, value) => metadata.set(key, value),
    },
    getImageByHash: hash => images.has(hash) ? { getBytesAsync: async () => images.get(hash) } : null,
    createImage: bytes => {
      const hash = 'new-image-' + images.size;
      images.set(hash, bytes);
      return { hash };
    },
    variables: {
      getVariableByIdAsync: async id => variables.get(id) ?? null,
      setBoundVariableForPaint: ({ boundVariables, ...paint }) => paint,
    },
  };
  vm.runInNewContext(compiled.outputFiles[0].text, { figma, __html__: '', setTimeout });
  await ui.onmessage({ type: 'ready' });

  return {
    get message() { return messages.at(-1); },
    get undoSteps() { return undoSteps; },
    messages,
    messageFromUI(message) { return ui.onmessage(message); },
    send(type, edit, session) {
      return ui.onmessage({ type, edit, session: session ?? messages.at(-1)?.session });
    },
    async select(nodes) {
      currentPage.selection = nodes;
      events.get('selectionchange')();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

function edit(changes = {}, targets = {}) {
  return { adjustments: { ...neutral, ...changes }, targets };
}

test('adjustment feedback shows only changed channels with signs and units', () => {
  assert.deepEqual(wheelChanges({ h: 350, s: 0.8, level: 0.7 }, { h: 10, s: 0.75, level: 0.7 }), [
    { label: 'Hue', value: '+20°' },
    { label: 'Saturation', value: '-5%' },
  ]);
  assert.deepEqual(wheelChanges({ h: 0, s: 0.5, level: 1 }, { h: 360, s: 0.50000001, level: 1 }), []);
  assert.deepEqual(toneChanges({ ...neutral, brightness: 20, exposure: 0.5 }, { ...neutral, contrast: 12 }), [
    { label: 'Brightness', value: '-20%' },
    { label: 'Contrast', value: '+12%' },
    { label: 'Exposure', value: '-0.5 EV' },
  ]);
});

test('image feedback distinguishes Colorize settings from relative adjustments', () => {
  const colorized = { ...neutralImage, hue: 190, saturation: 25, exposure: 0.5, colorize: true };
  assert.deepEqual(imageChanges(neutralImage, colorized), [
    { label: 'Hue', value: '190°' },
    { label: 'Saturation', value: '25%' },
    { label: 'Exposure', value: '+0.5 EV' },
    { label: 'Colorize', value: 'On' },
  ]);
  assert.deepEqual(imageChanges(colorized, { ...colorized, colorize: false }), [{ label: 'Colorize', value: 'Off' }]);
  assert.deepEqual(imageChanges({ ...colorized, hue: 350 }, { ...colorized, hue: 10 }), [{ label: 'Hue', value: '+20°' }]);
  assert.deepEqual(imageChanges(colorized, colorized), []);
});

test('clipboard changes keep linked offsets separate from individual swatches', () => {
  const linked = { h: 20, s: 0.1, level: 0 };
  const first = { h: 10, s: 0.95, level: 0.8 };
  const second = { h: 105, s: 0.45, level: 0.7 };
  const secondResult = { h: 100, s: 0.55, level: 0.7 };
  const transfer = splitWheelChanges([
    { id: 'a', before: first, after: shiftWheel(first, linked) },
    { id: 'b', before: second, after: secondResult },
  ], linked);
  assert.deepEqual(transfer.shared, linked);
  assert.equal(transfer.overrides.has('a'), false);
  assert.deepEqual(shiftWheel(shiftWheel(second, transfer.shared), transfer.overrides.get('b')), secondResult);
  assert.deepEqual(splitWheelChanges([{ id: 'a', before: first, after: first }], linked).shared, { h: 0, s: 0, level: 0 });
});

test('pasting image changes preserves unrelated values and clamps the destination', () => {
  const before = { ...neutralImage, hue: 60, exposure: 0.5 };
  const after = { ...before, hue: 80, contrast: 20 };
  const target = { ...neutralImage, hue: 175, exposure: -1, contrast: 90 };
  assert.deepEqual(applyImageChanges(target, before, after), { ...target, hue: 180, contrast: 100 });
  assert.deepEqual(applyImageChanges(target, before, { ...after, hue: 200, saturation: 30, colorize: true }), {
    ...target, hue: 200, saturation: 30, contrast: 100, colorize: true,
  });
  const tinted = { ...neutralImage, hue: 350, colorize: true };
  assert.equal(applyImageChanges({ ...tinted, hue: 355 }, tinted, { ...tinted, hue: 10 }).hue, 15);
});

test('200 layers load automatically', async () => {
  const nodes = Array.from({ length: 200 }, (_, index) => shape(`layer-${index}`, [solid('#FF0000')]));
  const plugin = await runPlugin(nodes);
  assert.equal(plugin.message.type, 'selection');
  assert.equal(plugin.message.swatches[0].count, 200);
});

test('large nested selections require confirmation before paint access', async () => {
  let reads = 0;
  const nodes = Array.from({ length: 200 }, (_, index) => {
    const node = shape(`layer-${index}`, [solid('#FF0000')]);
    let fills = node.fills;
    Object.defineProperty(node, 'fills', {
      get: () => { reads++; return fills; },
      set: value => { fills = value; },
    });
    return node;
  });
  const group = shape('group', [], { children: nodes });
  const plugin = await runPlugin([group, nodes[0]]);
  assert.equal(plugin.message.type, 'selection-limit');
  assert.equal(plugin.message.limit, 200);
  assert.equal(reads, 0);
  await plugin.send('checkpoint', edit({ hue: 120 }));
  assert.equal(reads, 0);

  await plugin.send('load-selection');
  assert.equal(plugin.message.type, 'selection');
  assert.equal(plugin.message.swatches[0].count, 200);
  await plugin.send('checkpoint', edit({ hue: 120 }));
  assert.equal(toHex(nodes.at(-1).fills[0].color), '#00FF00');
  await plugin.send('reset');
  assert.equal(plugin.message.type, 'selection');
  assert.equal(toHex(nodes.at(-1).fills[0].color), '#FF0000');
});

test('new selections cancel earlier confirmations and interrupt an active load', async () => {
  const nodes = Array.from({ length: 240 }, (_, index) => shape(`layer-${index}`, [solid('#FF0000')]));
  const small = shape('small', [solid('#196AAC')]);
  const plugin = await runPlugin(nodes);
  assert.equal(plugin.message.type, 'selection-limit');
  const blocked = plugin.message.session;
  await plugin.select([small]);
  await plugin.send('load-selection', undefined, blocked);
  assert.equal(plugin.message.swatches[0].id, '#196AAC');

  await plugin.select(nodes);
  const deadline = Date.now() + 2000;
  while (plugin.message.type !== 'selection-limit' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.equal(plugin.message.type, 'selection-limit');
  let interrupted = false;
  const first = nodes[0].fills;
  const confirmSession = plugin.message.session;
  Object.defineProperty(nodes[0], 'fills', { get() {
    if (!interrupted) {
      interrupted = true;
      queueMicrotask(() => { void plugin.select([small]); });
    }
    return first;
  } });
  await plugin.send('load-selection');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(interrupted);
  assert.equal(plugin.message.swatches[0].id, '#196AAC');
  assert.ok(!plugin.messages.some(message => message.type === 'selection' && message.session === confirmSession));
});

test('HEX, HSB, RGB and HSL round-trip representative colors', () => {
  for (const hex of ['#000000', '#FFFFFF', '#7F7F7F', '#00FF00', '#316AC7', '#E92875']) {
    const rgb = parseHex(hex);
    for (const format of ['HEX', 'HSB', 'RGB', 'HSL']) {
      assert.equal(toHex(parseColor(formatColor(rgb, format), format)), hex, format);
    }
  }
  assert.deepEqual(parseHex('abc'), parseHex('#AABBCC'));
  assert.equal(parseHex('#AABBCCDD'), null);
  assert.equal(parseColor(['-1', '100', '100'], 'HSB'), null);
  assert.equal(parseColor(['', '100', '100'], 'RGB'), null);
});

test('the six adjustments produce distinct, bounded changes', () => {
  const color = parseHex('#9E4C28');
  assert.deepEqual(adjustColor(color, neutral), color);
  const results = new Set();
  for (const [key, value] of Object.entries({
    hue: 50, saturation: 25, lightness: 25, brightness: 25, contrast: 25, exposure: 1,
  })) {
    const result = adjustColor(color, { ...neutral, [key]: value });
    assert.ok(!sameColor(result, color));
    assert.ok(Object.values(result).every(channel => channel >= 0 && channel <= 1));
    results.add(toHex(result));
  }
  assert.equal(results.size, 6);
  assert.equal(toHex(adjustColor(color, { ...neutral, contrast: -100 })), '#808080');
});

test('the exact color is anchored to the current adjustment settings', () => {
  const original = parseHex('#E41D54');
  const color = parseHex('#2167FC');
  const anchor = { ...neutral, hue: 52, exposure: 1 };
  const targets = { '#E41D54': { color, anchor } };
  assert.deepEqual(previewColor(original, '#E41D54', { adjustments: anchor, targets }), color);
  assert.ok(!sameColor(previewColor(original, '#E41D54', edit({ ...anchor, brightness: 8 }, targets)), color));
});

test('preview recolors fills, strokes and gradient stops without losing paint metadata', async () => {
  const linkedColor = solid('#101010', { boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'token' } } });
  const hiddenColor = solid('#202020', { visible: false });
  const image = { type: 'IMAGE', imageHash: 'image', scaleMode: 'FILL' };
  const gradient = {
    type: 'GRADIENT_LINEAR',
    gradientTransform: [[1, 0, 0], [0, 1, 0]],
    gradientStops: [
      { position: 0, color: { ...parseHex('#FF0000'), a: 0.4 } },
      { position: 1, color: { ...parseHex('#00FF00'), a: 1 }, boundVariables: linkedColor.boundVariables },
    ],
  };
  const original = [solid('#FF0000', { opacity: 0.5 }), linkedColor, hiddenColor, image, gradient];
  const child = shape('child', original, { strokes: [solid('#FF0000')], strokeStyleId: '' });
  const linkedShape = shape('style', [solid('#E040B0')], { fillStyleId: 'style-id' });
  const group = { id: 'group', visible: true, children: [child, linkedShape] };
  const plugin = await runPlugin([group, child]);
  assert.deepEqual(plugin.message.swatches.map(({ id, count }) => [id, count]), [['#FF0000', 3]]);
  assert.equal(plugin.message.protectedCount, 3);

  await plugin.send('preview', edit({ hue: 120 }));
  assert.equal(toHex(child.fills[0].color), '#00FF00');
  assert.equal(toHex(child.strokes[0].color), '#00FF00');
  assert.equal(child.fills[0].opacity, 0.5);
  assert.equal(child.fills[1], linkedColor);
  assert.equal(child.fills[2], hiddenColor);
  assert.equal(child.fills[3], image);
  assert.equal(child.fills[4].gradientTransform, gradient.gradientTransform);
  assert.equal(child.fills[4].gradientStops[0].color.a, 0.4);
  assert.equal(child.fills[4].gradientStops[1], gradient.gradientStops[1]);
  assert.equal(toHex(linkedShape.fills[0].color), '#E040B0');

  await plugin.send('preview', edit({ hue: 240 }));
  assert.equal(toHex(child.fills[0].color), '#0000FF');
  await plugin.send('reset');
  assert.equal(child.fills, original);
  assert.equal(toHex(child.strokes[0].color), '#FF0000');
  assert.equal(plugin.undoSteps, 2);
});

test('selection changes keep originals available and reject stale UI edits', async () => {
  const first = shape('first', [solid('#FF0000')]);
  const second = shape('second', [solid('#12ABDE')]);
  const plugin = await runPlugin([first]);

  const firstSession = plugin.message.session;
  await plugin.send('preview', edit({ hue: 120 }));
  await plugin.send('checkpoint', edit({ hue: 120 }));
  assert.equal(toHex(first.fills[0].color), '#00FF00');

  await plugin.select([second]);
  assert.equal(plugin.undoSteps, 1);
  await plugin.send('preview', edit({ brightness: 100 }), firstSession);
  assert.equal(toHex(second.fills[0].color), '#12ABDE');

  await plugin.select([first]);
  assert.equal(plugin.message.hasOriginals, true);
  assert.equal(plugin.message.swatches[0].id, '#FF0000');
  assert.equal(plugin.message.edit.adjustments.hue, 120);
  await plugin.send('checkpoint', plugin.message.edit);
  assert.equal(toHex(first.fills[0].color), '#00FF00');
  await plugin.send('checkpoint', edit({ hue: 240 }));
  assert.equal(toHex(first.fills[0].color), '#0000FF');
  await plugin.send('reset');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
});

test('undo groups live writes, redo restores the edit, and reset can be undone', async () => {
  const first = shape('first', [solid('#FF0000')]);
  const plugin = await runPlugin([first]);
  await plugin.send('preview', edit({ hue: 70 }));
  await plugin.send('preview', edit({ hue: 100 }));
  await plugin.send('checkpoint', edit({ hue: 120 }));
  assert.equal(toHex(first.fills[0].color), '#00FF00');

  await plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
  assert.equal(plugin.message.type, 'selection');
  assert.equal(plugin.message.hasOriginals, false);
  await plugin.send('redo');
  assert.equal(toHex(first.fills[0].color), '#00FF00');
  assert.equal(plugin.message.edit.adjustments.hue, 120);

  await plugin.send('reset');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
  await plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#00FF00');
  assert.equal(plugin.message.hasOriginals, true);
  await plugin.send('redo');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
});

test('reselecting a single edited layer restores its grouped edit and independent history', async () => {
  const first = shape('first', [solid('#FF0000')], { name: 'First' });
  const second = shape('second', [solid('#FF0000')], { name: 'Second' });
  const plugin = await runPlugin([first, second]);
  const firstEdit = edit({ contrast: 20 }, {
    '#FF0000': { color: parseHex('#0055FF'), anchor: neutral, position: { h: 220, s: 1, level: 1 } },
  });
  await plugin.send('preview', firstEdit);
  const sharedColor = toHex(first.fills[0].color);
  assert.notEqual(sharedColor, '#FF0000');
  await plugin.select([]);
  await plugin.select([first]);
  assert.deepEqual(plugin.message.edit, firstEdit);
  assert.equal(plugin.message.swatches[0].id, '#FF0000');
  await plugin.send('checkpoint', { ...firstEdit, adjustments: { ...firstEdit.adjustments, exposure: -1 } });
  assert.notEqual(toHex(first.fills[0].color), sharedColor);
  await plugin.select([second]);
  assert.deepEqual(plugin.message.edit, firstEdit);
  assert.equal(toHex(second.fills[0].color), sharedColor);
  await plugin.select([first]);
  assert.equal(plugin.message.edit.adjustments.exposure, -1);
  await plugin.send('undo');
  assert.deepEqual(plugin.message.edit, firstEdit);
  assert.equal(toHex(first.fills[0].color), sharedColor);
  await plugin.send('redo');
  assert.equal(plugin.message.edit.adjustments.exposure, -1);
  assert.equal(toHex(second.fills[0].color), sharedColor);
});

test('reselection preserves state-only color coordinates and respects external paint changes', async () => {
  const first = shape('first', [solid('#000000')]);
  const plugin = await runPlugin([first]);
  const wheelEdit = edit({}, {
    '#000000': { color: parseHex('#000000'), anchor: neutral, position: { h: 360, s: 0.6, level: 0 } },
  });
  await plugin.send('checkpoint', wheelEdit);
  await plugin.select([]);
  await plugin.select([first]);
  assert.deepEqual(plugin.message.edit, wheelEdit);
  await plugin.send('undo');
  assert.equal(plugin.message.edit, undefined);
  await plugin.send('redo');
  assert.deepEqual(plugin.message.edit, wheelEdit);

  await plugin.select([]);
  first.fills = [solid('#203040')];
  await plugin.select([first]);
  assert.equal(plugin.message.edit, undefined);
  assert.equal(plugin.message.swatches[0].id, '#203040');
  await plugin.send('reset');
  assert.equal(toHex(first.fills[0].color), '#203040');
});

test('undo remains usable after changing selection and preserves manual changes', async () => {
  const first = shape('first', [solid('#FF0000')]);
  const second = shape('second', [solid('#123456')]);
  const plugin = await runPlugin([first]);
  await plugin.send('checkpoint', edit({ hue: 120 }));
  await plugin.select([second]);
  await plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
  assert.equal(toHex(second.fills[0].color), '#123456');
  await plugin.send('redo');
  assert.equal(toHex(first.fills[0].color), '#00FF00');
  first.fills = [solid('#332211')];
  await plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#332211');
});

test('color and tone parameters reopen from each node and still use the original paints', async () => {
  const first = shape('first', [solid('#FF0000')], { strokes: [solid('#FF0000')], strokeStyleId: '' });
  const second = shape('second', [solid('#0000FF')]);
  const firstRun = await runPlugin([first, second]);
  const params = edit({ hue: 120, exposure: -0.5 }, {
    '#FF0000': { color: parseHex('#AA6600'), anchor: neutral },
    '#0000FF': { color: parseHex('#6622AA'), anchor: neutral },
  });
  await firstRun.send('checkpoint', params);
  const displayed = [first.fills, first.strokes, second.fills];
  const firstRecord = JSON.parse(first.getPluginData('hue-shift/color/fills'));
  assert.deepEqual(Object.keys(firstRecord.edit.targets), ['#FF0000']);
  assert.ok(second.getPluginData('hue-shift/color/fills'));

  const reopened = await runPlugin([second, first]);
  assert.deepEqual(reopened.message.edit, params);
  assert.ok(reopened.message.hasOriginals);
  await reopened.send('checkpoint', params);
  assert.deepEqual([first.fills, first.strokes, second.fills], displayed);
  await reopened.select([first]);
  await reopened.send('reset');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
  assert.equal(first.getPluginData('hue-shift/color/fills'), '');
  await reopened.send('undo');
  assert.deepEqual(reopened.message.edit, { ...params, targets: { '#FF0000': params.targets['#FF0000'] } });
  assert.ok(first.getPluginData('hue-shift/color/strokes'));
  await reopened.select([second]);
  second.fills = [solid('#00FFFF')];
  const externallyEdited = await runPlugin([second]);
  assert.equal(externallyEdited.message.edit, undefined);
  assert.equal(externallyEdited.message.swatches[0].id, '#00FFFF');
});

test('both circular modes keep hue as the angle and use distinct radial channels', () => {
  const position = { h: 270, s: 0.25, level: 0.75 };
  assert.equal(project(position, 'saturation').x, 0.375);
  assert.equal(project(position, 'brightness').x, 0.125);
  for (const mode of ['saturation', 'brightness']) {
    const result = unproject(project(position, mode), position, mode);
    for (const key of Object.keys(position)) assert.ok(Math.abs(result[key] - position[key]) < 0.000001);
  }
  assert.deepEqual(unproject({ x: 0.5, y: 0.5 }, position, 'brightness'), { ...position, level: 0 });
  assert.deepEqual(unproject({ x: 2, y: 0.5 }, position, 'saturation'), { ...position, h: 90, s: 1 });
});

test('the saturation wheel follows brightness and the brightness wheel follows saturation', () => {
  const position = { h: 45, s: 0.25, level: 0.75 };
  const saturation = wheelColors(position, 'saturation');
  assert.equal(saturation.center, '#BFBFBF');
  assert.equal(saturation.rim[0], '#BF0000');
  assert.equal(wheelColors({ ...position, level: 0.25 }, 'saturation').rim[0], '#400000');

  const brightness = wheelColors(position, 'brightness');
  assert.equal(brightness.center, '#000000');
  assert.equal(brightness.rim[0], '#FFBFBF');
  assert.equal(wheelColors({ ...position, s: 1 }, 'brightness').rim[0], '#FF0000');
});

test('linked moves share hue and the selected radial channel', () => {
  const source = { h: 355, s: 0.25, level: 0.6 };
  const destination = { h: 5, s: 0.75, level: 0.9 };
  const follower = { h: 200, s: 0.25, level: 0.4 };
  assert.deepEqual(moveLinked(source, destination, follower, 'saturation'), { h: 210, s: 0.75, level: 0.4 });
  const increases = moveLinked(source, destination, follower, 'brightness');
  assert.equal(increases.h, 210);
  assert.equal(increases.s, 0.25);
  assert.ok(Math.abs(increases.level - 0.7) < 0.000001);

  const clamped = moveLinked(source, { ...destination, level: 1 }, { ...follower, level: 0.8 }, 'brightness');
  assert.equal(clamped.level, 1);
});

test('wheel color edits and tone adjustments compose without moving the wheel position', () => {
  const swatch = { id: '#FF0000', color: parseHex('#FF0000'), count: 1 };
  const color = parseHex('#0055AA');
  const changes = edit({ brightness: 15, exposure: -0.3 }, {
    [swatch.id]: { color, anchor: neutral },
  });
  assert.ok(!sameColor(previewColor(swatch.color, swatch.id, changes), color));
  const wheelColor = swatchState(swatch, wheelEdit(changes));
  assert.deepEqual(wheelColor.color, color);
  assert.deepEqual(wheelColor.position, { h: 210, s: 1, level: 170 / 255 });
  assert.equal(changes.adjustments.brightness, 15);
  assert.equal(changes.adjustments.exposure, -0.3);
});

test('a full turn retains 360 as the editable hue while sharing the color at 0 degrees', () => {
  const color = parseHex('#FF0000');
  const swatch = { id: '#FF0000', color, count: 1 };
  const position = { h: 360, s: 1, level: 1 };
  const changes = edit({}, { [swatch.id]: { color, anchor: neutral, position } });
  assert.deepEqual(swatchState(swatch, changes), { color, position });
  assert.deepEqual(project(position, 'saturation'), project({ ...position, h: 0 }, 'saturation'));
  assert.deepEqual(unproject({ x: 0.5, y: 0.25 }, position, 'saturation'), { ...position, s: 0.5 });

  const from = { ...position, h: 0 };
  assert.equal(moveLinked(from, position, position, 'saturation').h, 360);
  assert.equal(moveLinked(from, { ...position, h: 30 }, position, 'saturation').h, 30);
});

test('black retains hue and saturation so raising its brightness can reveal the chosen color', () => {
  const swatch = { id: '#000000', color: parseHex('#000000'), count: 1 };
  const position = { h: 120, s: 0.5, level: 0 };
  const target = { color: swatch.color, anchor: neutral, position };
  assert.deepEqual(swatchState(swatch, edit({}, { [swatch.id]: target })).position, position);
  const lit = previewColor(swatch.color, swatch.id, edit({ lightness: 50 }, { [swatch.id]: target }));
  assert.equal(toHex(lit), '#40BF40');
});

test('reset does not replace an external paint change', async () => {
  const first = shape('first', [solid('#FF0000')]);
  const plugin = await runPlugin([first]);
  await plugin.send('preview', edit({ hue: 120 }));
  first.fills = [solid('#123456')];
  await plugin.send('reset');
  assert.equal(toHex(first.fills[0].color), '#123456');
});

test('mixed text changes only editable runs and skips stale text ranges', async () => {
  const textPaints = [[solid('#FF0000')], [solid('#00FF00')]];
  const text = shape('text', mixed, {
    type: 'TEXT',
    characters: 'AB',
    fillStyleId: mixed,
    getStyledTextSegments: () => textPaints.map((fills, start) => ({
      fills, fillStyleId: start ? 'text-color-style' : '', start, end: start + 1,
    })),
    getRangeFills: start => textPaints[start],
    getRangeFillStyleId: start => start ? 'text-color-style' : '',
    setRangeFills: (start, _end, paints) => { textPaints[start] = paints; },
    getRangeAllFontNames: () => [{ family: 'Inter', style: 'Regular' }],
  });
  const plugin = await runPlugin([text]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.message.protectedCount, 1);
  assert.deepEqual(plugin.message.swatches.map(({ id }) => id), ['#FF0000']);
  await plugin.send('preview', edit({ hue: 240 }));
  assert.equal(toHex(textPaints[0][0].color), '#0000FF');
  assert.equal(toHex(textPaints[1][0].color), '#00FF00');
  text.characters = 'CB';
  await plugin.send('reset');
  assert.equal(toHex(textPaints[0][0].color), '#0000FF');
});

test('returning to a recolored text layer restores original runs after Figma merges them', async () => {
  const paints = [[solid('#FF0000')], [solid('#0000FF')]];
  const text = shape('text', mixed, {
    type: 'TEXT',
    characters: 'AB',
    getStyledTextSegments() {
      if (this.fills !== mixed) return [{ fills: this.fills, fillStyleId: '', start: 0, end: 2 }];
      return paints.map((fills, start) => ({ fills, fillStyleId: '', start, end: start + 1 }));
    },
    getRangeFills: start => paints[start],
    getRangeFillStyleId: () => '',
    setRangeFills(start, _end, value) {
      paints[start] = value;
      this.fills = toHex(paints[0][0].color) === toHex(paints[1][0].color) ? value : mixed;
    },
    getRangeAllFontNames: () => [{ family: 'Inter', style: 'Regular' }],
  });
  const plugin = await runPlugin([text]);
  await new Promise(resolve => setImmediate(resolve));
  await plugin.send('checkpoint', edit({ saturation: -100 }));
  assert.notEqual(text.fills, mixed);
  await plugin.select([]);
  await plugin.select([text]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.message.hasOriginals, true);
  await plugin.send('reset');
  assert.equal(toHex(paints[0][0].color), '#FF0000');
  assert.equal(toHex(paints[1][0].color), '#0000FF');
});

test('raster HSB edits and colorize preserve alpha and use the same tone curve', () => {
  const source = Uint8ClampedArray.from([255, 0, 0, 71, 64, 128, 192, 255]);
  const edited = new Uint8ClampedArray(source.length);
  rasterTransform({ ...neutralImage, hue: 120 })(source, edited);
  assert.deepEqual([...edited.slice(0, 4)], [0, 255, 0, 71]);

  rasterTransform({ ...neutralImage, colorize: true, hue: 240, saturation: 50 })(source, edited);
  assert.ok(edited[2] > edited[0] && edited[0] === edited[1]);
  assert.equal(edited[3], 71);

  rasterTransform({ ...neutralImage, contrast: -100 })(source, edited);
  assert.deepEqual([...edited], [128, 128, 128, 71, 128, 128, 128, 255]);
  rasterTransform(neutralImage)(source, edited);
  assert.deepEqual(edited, source);
});

test('animation detection protects multi-frame GIF, PNG and WebP', () => {
  const gif = Uint8Array.from(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
  assert.ok(!isAnimatedImage(gif));
  const imageBlock = Array.from(gif).indexOf(0x2c);
  const more = Uint8Array.from([...gif.slice(0, -1), ...gif.slice(imageBlock)]);
  assert.ok(isAnimatedImage(more));
  assert.ok(isAnimatedImage(Uint8Array.from([0x89, ...Buffer.from('PNG'), 13, 10, 26, 10,
    0, 0, 0, 0, ...Buffer.from('acTL'), 0, 0, 0, 0])));
  assert.ok(isAnimatedImage(Uint8Array.from([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBPVP8X'),
    0, 0, 0, 0, 2])));
});

test('staged images write only on Apply and preserve Figma paint metadata and undo', async () => {
  const image = {
    type: 'IMAGE', imageHash: 'existing', scaleMode: 'CROP',
    imageTransform: [[0.6, 0, 0.3], [0, 0.25, 0.1]], opacity: 0.42,
    filters: { contrast: 0.21 }, blendMode: 'MULTIPLY',
  };
  const picture = shape('a', [image], { name: 'Cropped image' });
  const elsewhere = shape('b', [image], { name: 'Unselected copy' });
  const protectedPicture = shape('c', [image], { fillStyleId: 'linked' });
  const images = new Map([['existing', Uint8Array.of(10, 20)]]);
  const metadata = new Map();
  const plugin = await runPlugin([picture, protectedPicture], { images, metadata });
  const { session } = plugin.message;
  assert.deepEqual(plugin.message.images, [{ hash: 'existing', name: 'Cropped image', count: 1,
    paintIds: [JSON.stringify([picture.id, 'fills', 0, 'existing'])] }]);
  assert.equal(plugin.message.swatches.length, 0);
  await plugin.messageFromUI({ type: 'load-image', request: 1, session, hash: 'existing' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.message.type, 'image-data');
  assert.equal(plugin.message.bytes[0], 10);
  await plugin.messageFromUI({ type: 'store-image', request: 2, job: 1, session, hash: 'existing', bytes: Uint8Array.of(40) });
  assert.equal(plugin.message.ok, true);
  assert.equal(picture.fills[0], image);

  await plugin.messageFromUI({ type: 'apply-images', job: 1, session });
  assert.equal(picture.fills[0].imageHash, 'new-image-1');
  assert.deepEqual({ ...picture.fills[0], imageHash: 'existing' }, image);
  assert.equal(elsewhere.fills[0], image);
  assert.equal(protectedPicture.fills[0], image);
  assert.deepEqual([...metadata.keys()], ['edited-layer/a']);
  assert.equal(JSON.parse(metadata.get('edited-layer/a')).name, 'Cropped image');
  await plugin.send('undo');
  assert.equal(picture.fills[0], image);
  await plugin.send('redo');
  assert.equal(picture.fills[0].imageHash, 'new-image-1');
  assert.ok(metadata.has('edited-layer/a'));
});

test('changing selection cancels staged images and edited layers stay recorded in the document', async () => {
  const image = { type: 'IMAGE', imageHash: 'existing', scaleMode: 'FIT' };
  const picture = shape('picture', [image], { name: 'Picture' });
  const colorLayer = shape('color', [solid('#FF0000')], { name: 'Colored layer' });
  const images = new Map([['existing', Uint8Array.of(10)]]);
  const metadata = new Map();
  const plugin = await runPlugin([picture], { images, metadata });
  const { session } = plugin.message;
  await plugin.messageFromUI({ type: 'store-image', request: 1, job: 1, session, hash: 'existing', bytes: Uint8Array.of(20) });
  await plugin.select([colorLayer]);
  await plugin.messageFromUI({ type: 'apply-images', job: 1, session });
  assert.equal(picture.fills[0], image);
  await plugin.send('checkpoint', edit({ hue: 120 }));
  assert.deepEqual([...metadata.keys()], ['edited-layer/color']);
  const record = metadata.get('edited-layer/color');
  assert.equal(JSON.parse(record).name, 'Colored layer');
  assert.ok(Number.isFinite(JSON.parse(record).time));
  const reopened = await runPlugin([picture], { images, metadata });
  assert.equal(metadata.get('edited-layer/color'), record);
  assert.deepEqual(reopened.messages.map(message => message.type), ['selection']);
});

test('image drafts and applied settings reopen against the original image hash', async () => {
  const original = { type: 'IMAGE', imageHash: 'source', scaleMode: 'FIT' };
  const picture = shape('picture', [original]);
  const images = new Map([['source', Uint8Array.of(10)]]);
  const draft = { ...neutralImage, hue: 70, contrast: 20 };
  const first = await runPlugin([picture], { images });
  await first.messageFromUI({ type: 'remember-image-draft', session: first.message.session, edit: draft });
  const reopened = await runPlugin([picture], { images });
  assert.deepEqual(reopened.message.imageEdit, { applied: neutralImage, draft });
  assert.equal(picture.fills[0].imageHash, 'source');

  const { session } = reopened.message;
  await reopened.messageFromUI({ type: 'store-image', request: 1, job: 1, session, hash: 'source', bytes: Uint8Array.of(90) });
  await reopened.messageFromUI({ type: 'apply-images', job: 1, session, edit: draft });
  assert.equal(picture.fills[0].imageHash, 'new-image-1');
  await reopened.send('undo');
  assert.deepEqual(reopened.message.imageEdit, { applied: neutralImage });
  await reopened.send('redo');
  assert.deepEqual(reopened.message.imageEdit, { applied: draft });
  const applied = await runPlugin([picture], { images });
  assert.deepEqual(applied.message.imageEdit, { applied: draft });
  assert.equal(applied.message.images[0].hash, 'source');
  await applied.send('reset');
  assert.deepEqual({ ...picture.fills[0] }, original);
  assert.deepEqual(applied.message.imageEdit, { applied: neutralImage });
});

test('a raster apply keeps a color adjustment in the same fill editable across runs', async () => {
  const picture = shape('mixed-fill', [solid('#FF0000'), { type: 'IMAGE', imageHash: 'source', scaleMode: 'FIT' }]);
  const images = new Map([['source', Uint8Array.of(1)]]);
  const plugin = await runPlugin([picture], { images });
  await plugin.send('checkpoint', edit({ hue: 120 }));
  const { session } = plugin.message;
  await plugin.messageFromUI({ type: 'store-image', request: 1, job: 1, session, hash: 'source', bytes: Uint8Array.of(2) });
  await plugin.messageFromUI({ type: 'apply-images', job: 1, session, edit: { ...neutralImage, exposure: 1 } });

  const reopened = await runPlugin([picture], { images });
  assert.equal(reopened.message.edit.adjustments.hue, 120);
  assert.equal(reopened.message.imageEdit.applied.exposure, 1);
  await reopened.send('checkpoint', edit({ hue: 240 }));
  assert.equal(toHex(picture.fills[0].color), '#0000FF');
  assert.equal(picture.fills[1].imageHash, 'new-image-1');
  await reopened.send('reset');
  assert.equal(toHex(picture.fills[0].color), '#FF0000');
  assert.equal(picture.fills[1].imageHash, 'source');
});

test('Shift-constrained movement changes only its dominant color axis', () => {
  const start = { h: 350, s: 0.7, level: 0.4 };
  const angular = { h: 15, s: 0.67, level: 0.4 };
  const radial = { h: 352, s: 0.45, level: 0.4 };
  const axis = dominantWheelAxis(start, angular, 'saturation');
  assert.equal(axis, 'hue');
  assert.deepEqual(moveFromPointer(start, start, angular, 'saturation', axis), { ...start, h: 15 });
  assert.equal(dominantWheelAxis(start, radial, 'saturation'), 'radius');
  const moved = moveFromPointer(start, start, radial, 'saturation', 'radius');
  assert.equal(moved.h, 350);
  assert.equal(moved.level, 0.4);
  assert.ok(Math.abs(moved.s - 0.45) < 0.000001);
});

test('wheel slider colors represent their respective HSB channels', () => {
  const sliders = wheelSliders({ h: 120, s: 0.5, level: 0.5 });
  assert.match(sliders.h, /#804040, #808040, #408040/);
  assert.match(sliders.s, /#808080, #008000/);
  assert.match(sliders.level, /#000000, #80FF80/);
});

test('opting into protected colors edits only changed local paints and restores styles and aliases', async () => {
  const linked = solid('#FF0000', { boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'token' } } });
  const other = solid('#0000FF', { boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'untouched' } } });
  const original = [linked, other];
  const selected = shape('selected', original, { fillStyleId: 'paint-style' });
  selected.setFillStyleIdAsync = async id => {
    selected.fillStyleId = id;
    if (id) selected.fills = original;
  };
  const outside = shape('outside', original, { fillStyleId: 'paint-style' });
  const variables = new Map([['token', { resolveForConsumer: () => ({ value: parseHex('#00FF00') }) }]]);
  const plugin = await runPlugin([selected], { variables });
  assert.equal(plugin.message.protectedCount, 2);
  assert.equal(plugin.message.editProtected, false);
  assert.deepEqual(plugin.message.swatches, []);
  await plugin.messageFromUI({ type: 'set-protected', enabled: true, session: plugin.message.session });
  assert.equal(plugin.message.editProtected, true);
  assert.deepEqual(plugin.message.swatches.map(item => item.id), ['#00FF00', '#0000FF']);
  assert.equal(selected.fillStyleId, 'paint-style');
  const exact = edit({}, { '#00FF00': { color: parseHex('#FFFF00'), anchor: neutral } });
  await plugin.send('checkpoint', exact);
  assert.equal(selected.fillStyleId, '');
  assert.equal(toHex(selected.fills[0].color), '#FFFF00');
  assert.equal(selected.fills[0].boundVariables, undefined);
  assert.equal(selected.fills[1].boundVariables, other.boundVariables);
  assert.equal(outside.fillStyleId, 'paint-style');
  await plugin.send('undo');
  assert.equal(selected.fillStyleId, 'paint-style');
  assert.equal(selected.fills[0].boundVariables.color.id, 'token');
  await plugin.send('redo');
  assert.equal(toHex(selected.fills[0].color), '#FFFF00');
  await plugin.send('reset');
  assert.equal(selected.fillStyleId, 'paint-style');
  assert.equal(selected.fills, original);
});

test('local gradient edits detach only the changed color stop and reset its variable', async () => {
  const alias = { type: 'VARIABLE_ALIAS', id: 'gradient-token' };
  const gradient = {
    type: 'GRADIENT_LINEAR',
    gradientTransform: [[1, 0, 0], [0, 1, 0]],
    gradientStops: [
      { position: 0, color: { ...parseHex('#FF0000'), a: 0.5 }, boundVariables: { color: alias } },
      { position: 1, color: { ...parseHex('#00FF00'), a: 1 }, boundVariables: { color: { ...alias, id: 'next' } } },
    ],
  };
  const node = shape('gradient', [gradient]);
  const plugin = await runPlugin([node]);
  await plugin.messageFromUI({ type: 'set-protected', enabled: true, session: plugin.message.session });
  await plugin.send('checkpoint', edit({}, { '#FF0000': { color: parseHex('#123456'), anchor: neutral } }));
  assert.equal(toHex(node.fills[0].gradientStops[0].color), '#123456');
  assert.equal(node.fills[0].gradientStops[0].color.a, 0.5);
  assert.equal(node.fills[0].gradientStops[0].boundVariables, undefined);
  assert.equal(node.fills[0].gradientStops[1].boundVariables.color.id, 'next');
  await plugin.send('reset');
  assert.equal(node.fills[0].gradientStops[0].boundVariables.color.id, 'gradient-token');
});

test('live image drafts revert on selection change, with tiled scale preserved', async () => {
  const image = { type: 'IMAGE', imageHash: 'existing', scaleMode: 'TILE', scalingFactor: 0.25 };
  const picture = shape('picture', [image]);
  const other = shape('other', [solid('#FFFFFF')]);
  const images = new Map([['existing', Uint8Array.of(10)]]);
  const metadata = new Map();
  const plugin = await runPlugin([picture], { images, metadata });
  const { session } = plugin.message;
  await plugin.messageFromUI({ type: 'store-image', request: 1, job: 1, session, hash: 'existing',
    bytes: Uint8Array.of(20), scale: 0.5 });
  await plugin.messageFromUI({ type: 'preview-images', session, job: 1 });
  assert.equal(picture.fills[0].imageHash, 'new-image-1');
  assert.equal(picture.fills[0].scalingFactor, 0.5);
  assert.equal(metadata.size, 0);
  await plugin.select([other]);
  assert.equal(picture.fills[0], image);
  assert.equal(plugin.undoSteps, 0);
});

test('manifest uses local outputs and forbids network access', async () => {
  const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
  assert.equal(manifest.documentAccess, 'dynamic-page');
  assert.deepEqual(manifest.networkAccess.allowedDomains, ['none']);
});
