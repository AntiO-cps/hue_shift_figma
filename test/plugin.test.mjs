import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { adjustColor, formatColor, neutral, parseColor, parseHex, sameColor, toHex } from '../src/color.ts';
import { previewColor } from '../src/protocol.ts';
import { moveLinked, project, swatchState, unproject, wheelColors, wheelEdit } from '../src/wheel.ts';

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
  return { id, visible: true, locked: false, fills, fillStyleId: '', ...options };
}

const mixed = Symbol('mixed');

function runPlugin(selection) {
  const messages = [];
  const events = new Map();
  const currentPage = { id: 'page', selection };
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
  };
  vm.runInNewContext(compiled.outputFiles[0].text, { figma, __html__: '' });
  ui.onmessage({ type: 'ready' });

  return {
    get message() { return messages.at(-1); },
    get undoSteps() { return undoSteps; },
    send(type, edit, session) {
      ui.onmessage({ type, edit, session: session ?? messages.at(-1)?.session });
    },
    select(nodes) {
      currentPage.selection = nodes;
      events.get('selectionchange')();
    },
  };
}

function edit(changes = {}, targets = {}) {
  return { adjustments: { ...neutral, ...changes }, targets };
}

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

test('preview recolors fills, strokes and gradient stops without losing paint metadata', () => {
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
  const plugin = runPlugin([group, child]);
  assert.deepEqual(plugin.message.swatches.map(({ id, count }) => [id, count]), [['#FF0000', 3]]);
  assert.equal(plugin.message.protectedCount, 3);

  plugin.send('preview', edit({ hue: 120 }));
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

  plugin.send('preview', edit({ hue: 240 }));
  assert.equal(toHex(child.fills[0].color), '#0000FF');
  plugin.send('reset');
  assert.equal(child.fills, original);
  assert.equal(toHex(child.strokes[0].color), '#FF0000');
  assert.equal(plugin.undoSteps, 0);
});

test('selection changes keep originals available and reject stale UI edits', () => {
  const first = shape('first', [solid('#FF0000')]);
  const second = shape('second', [solid('#12ABDE')]);
  const plugin = runPlugin([first]);

  const firstSession = plugin.message.session;
  plugin.send('preview', edit({ hue: 120 }));
  plugin.send('checkpoint', edit({ hue: 120 }));
  assert.equal(toHex(first.fills[0].color), '#00FF00');

  plugin.select([second]);
  assert.equal(plugin.undoSteps, 1);
  plugin.send('preview', edit({ brightness: 100 }), firstSession);
  assert.equal(toHex(second.fills[0].color), '#12ABDE');

  plugin.select([first]);
  assert.equal(plugin.message.hasOriginals, true);
  assert.equal(plugin.message.swatches[0].id, '#00FF00');
  plugin.send('checkpoint', edit({ hue: 120 }));
  assert.equal(toHex(first.fills[0].color), '#0000FF');
  plugin.send('reset');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
});

test('undo groups live writes, redo restores the edit, and reset can be undone', () => {
  const first = shape('first', [solid('#FF0000')]);
  const plugin = runPlugin([first]);
  plugin.send('preview', edit({ hue: 70 }));
  plugin.send('preview', edit({ hue: 100 }));
  plugin.send('checkpoint', edit({ hue: 120 }));
  assert.equal(toHex(first.fills[0].color), '#00FF00');

  plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
  assert.equal(plugin.message.type, 'edit');
  assert.equal(plugin.message.hasOriginals, false);
  plugin.send('redo');
  assert.equal(toHex(first.fills[0].color), '#00FF00');
  assert.equal(plugin.message.edit.adjustments.hue, 120);

  plugin.send('reset');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
  plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#00FF00');
  assert.equal(plugin.message.hasOriginals, true);
  plugin.send('redo');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
});

test('undo remains usable after changing selection and preserves manual changes', () => {
  const first = shape('first', [solid('#FF0000')]);
  const second = shape('second', [solid('#123456')]);
  const plugin = runPlugin([first]);
  plugin.send('checkpoint', edit({ hue: 120 }));
  plugin.select([second]);
  plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#FF0000');
  assert.equal(toHex(second.fills[0].color), '#123456');
  plugin.send('redo');
  assert.equal(toHex(first.fills[0].color), '#00FF00');
  first.fills = [solid('#332211')];
  plugin.send('undo');
  assert.equal(toHex(first.fills[0].color), '#332211');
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

test('reset does not replace an external paint change', () => {
  const first = shape('first', [solid('#FF0000')]);
  const plugin = runPlugin([first]);
  plugin.send('preview', edit({ hue: 120 }));
  first.fills = [solid('#123456')];
  plugin.send('reset');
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
  const plugin = runPlugin([text]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.message.protectedCount, 1);
  assert.deepEqual(plugin.message.swatches.map(({ id }) => id), ['#FF0000']);
  plugin.send('preview', edit({ hue: 240 }));
  assert.equal(toHex(textPaints[0][0].color), '#0000FF');
  assert.equal(toHex(textPaints[1][0].color), '#00FF00');
  text.characters = 'CB';
  plugin.send('reset');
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
  const plugin = runPlugin([text]);
  await new Promise(resolve => setImmediate(resolve));
  plugin.send('checkpoint', edit({ saturation: -100 }));
  assert.notEqual(text.fills, mixed);
  plugin.select([]);
  plugin.select([text]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.message.hasOriginals, true);
  plugin.send('reset');
  assert.equal(toHex(paints[0][0].color), '#FF0000');
  assert.equal(toHex(paints[1][0].color), '#0000FF');
});

test('manifest uses local outputs and forbids network access', async () => {
  const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
  assert.equal(manifest.documentAccess, 'dynamic-page');
  assert.deepEqual(manifest.networkAccess.allowedDomains, ['none']);
});
