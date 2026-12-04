import {
  clamp, controls, formatColor, fromRgb, neutral, parseColor, sameColor, toHex, toRgb,
  type Adjustment, type Adjustments, type Color, type ColorFormat, type HueColor,
} from './color.ts';
import { previewColor, type PluginMessage, type Swatch, type Target, type UIMessage } from './protocol.ts';

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const wheel = element('wheel');
const markers = element('markers');
const needle = element('needle');
const swatchesBar = element('swatches');
const status = element('selection-status');
const live = element('live');
const notice = element('notice');
const resetButton = element<HTMLButtonElement>('reset');
const applyButton = element<HTMLButtonElement>('apply');
const editorButton = element<HTMLButtonElement>('open-editor');
const currentHex = element('current-hex');
const editor = element<HTMLDialogElement>('color-editor');
const editorFields = element('editor-fields');
const editorPreview = element('editor-preview');
const editorError = element('editor-error');
const editorConfirm = element<HTMLButtonElement>('confirm-editor');
const selector = element<HTMLSelectElement>('format');

const paintUI = new Map<string, { marker: HTMLButtonElement; swatch: HTMLButtonElement }>();
const ranges = new Map<Adjustment, { range: HTMLInputElement; input: HTMLInputElement }>();
const tracks: Record<Adjustment, string> = {
  hue: 'linear-gradient(90deg, #50cfcb, #a58af3, #eb7474, #d6d96c, #50cfcb)',
  saturation: 'linear-gradient(90deg, #545961, #748592, #67b6d9)',
  lightness: 'linear-gradient(90deg, #2c3036, #858a91, #d1d5db)',
  brightness: 'linear-gradient(90deg, #343840, #797f88, #d4d8de)',
  contrast: 'linear-gradient(90deg, #595e65, #838890, #c0c5cb)',
  exposure: 'linear-gradient(90deg, #343840, #787967, #d4d5ac)',
};

let session = 0;
let swatches: Swatch[] = [];
let active = '';
let adjustments: Adjustments = { ...neutral };
let targets: Record<string, Target> = {};
let frame = 0;
let colorDraft: { id: string; initial: Color; color: Color; previous?: Target } | undefined;
let drag: { pointer: number; x: number; y: number; started: boolean; base: number } | undefined;

function send(message: UIMessage) {
  parent.postMessage({ pluginMessage: message }, '*');
}

function edit() {
  return { adjustments, targets };
}

function requestPreview() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    send({ type: 'preview', session, edit: edit() });
  });
}

function clearPreviewRequest() {
  cancelAnimationFrame(frame);
  frame = 0;
}

function dirty() {
  return Boolean(Object.keys(targets).length || Object.values(adjustments).some(value => value !== 0));
}

function render() {
  const currentEdit = edit();
  for (const { id, color, count } of swatches) {
    const current = previewColor(color, id, currentEdit);
    const { h, s } = fromRgb(current, 'HSB');
    const hex = toHex(current);
    const angle = h * Math.PI / 180;
    const { marker, swatch } = paintUI.get(id)!;
    const selected = id === active;

    marker.style.left = `${50 + Math.sin(angle) * s * 50}%`;
    marker.style.top = `${50 - Math.cos(angle) * s * 50}%`;
    marker.tabIndex = selected ? 0 : -1;

    for (const button of [marker, swatch]) {
      button.style.setProperty('--swatch', hex);
      button.setAttribute('aria-pressed', String(selected));
      button.setAttribute('aria-label', `${hex}，${count} 处`);
      button.title = `${hex} · 双击设置色值`;
    }
    if (selected) {
      currentHex.textContent = hex;
      needle.style.width = `${s * 50}%`;
      needle.style.transform = `rotate(${h - 90}deg)`;
    }
  }

  const available = swatches.length > 0;
  wheel.toggleAttribute('data-empty', !available);
  needle.hidden = !available;
  live.hidden = !available;
  editorButton.disabled = !available;
  element<HTMLFieldSetElement>('color-controls').disabled = !available;
  element<HTMLFieldSetElement>('tone-controls').disabled = !available;
  resetButton.disabled = applyButton.disabled = !available || !dirty();
  if (!available) currentHex.textContent = '—';

  for (const [key, { range, input }] of ranges) {
    range.value = String(adjustments[key]);
    if (input !== document.activeElement) input.value = range.value;
  }
}

function activate(id: string) {
  active = id;
  render();
}

function setTarget(id: string, color: Color) {
  targets[id] = { color, anchor: { ...adjustments } };
  render();
  requestPreview();
}

function activeColor(id = active): Color | undefined {
  const item = swatches.find(swatch => swatch.id === id);
  return item && previewColor(item.color, item.id, edit());
}

function positionColor(x: number, y: number) {
  const box = wheel.getBoundingClientRect();
  const radius = box.width / 2;
  const dx = x - box.left - radius;
  const dy = y - box.top - radius;
  const h = Math.atan2(dx, -dy) * 180 / Math.PI;
  const s = clamp(Math.hypot(dx, dy) / radius);
  if (drag) setTarget(active, toRgb({ h, s, level: drag.base }, 'HSB'));
}

wheel.addEventListener('pointerdown', event => {
  const marker = (event.target as HTMLElement).closest<HTMLButtonElement>('.marker');
  if (event.button !== 0 || drag || !active) return;
  if (marker?.dataset.id) activate(marker.dataset.id);
  const color = activeColor();
  if (!color) return;

  const base = fromRgb(color, 'HSB').level || 1;
  drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, started: !marker, base };
  if (!marker) positionColor(event.clientX, event.clientY);
});

window.addEventListener('pointermove', event => {
  if (!drag || drag.pointer !== event.pointerId) return;
  if (!drag.started && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 3) return;
  drag.started = true;
  positionColor(event.clientX, event.clientY);
});
for (const type of ['pointerup', 'pointercancel'] as const) {
  window.addEventListener(type, event => {
    if (drag?.pointer === event.pointerId) drag = undefined;
  });
}

function fillPalette() {
  paintUI.clear();
  markers.replaceChildren();
  swatchesBar.replaceChildren();

  for (const { id } of swatches) {
    const marker = document.createElement('button');
    const swatch = document.createElement('button');
    marker.className = 'marker';
    marker.dataset.id = id;
    swatch.className = 'swatch';

    for (const button of [marker, swatch]) {
      button.type = 'button';
      button.addEventListener('click', () => activate(id));
      button.addEventListener('dblclick', () => openEditor(id));
      button.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          openEditor(id);
          return;
        }
        if (button !== marker) return;

        const color = activeColor(id);
        if (!color) return;
        const position = fromRgb(color, 'HSB');
        const step = event.shiftKey ? 10 : 1;
        const actions: Record<string, (value: HueColor) => void> = {
          ArrowLeft: value => { value.h -= step; },
          ArrowRight: value => { value.h += step; },
          ArrowUp: value => { value.s = clamp(value.s + step / 100); },
          ArrowDown: value => { value.s = clamp(value.s - step / 100); },
        };
        if (!Object.hasOwn(actions, event.key)) return;
        event.preventDefault();
        actions[event.key](position);
        position.level ||= 1;
        setTarget(id, toRgb(position, 'HSB'));
      });
    }

    markers.append(marker);
    swatchesBar.append(swatch);
    paintUI.set(id, { marker, swatch });
  }
}

function makeControl(key: Adjustment) {
  const config = controls[key];
  const row = document.createElement('div');
  row.className = 'control';

  const label = document.createElement('label');
  label.htmlFor = key;
  label.textContent = config.label;
  const range = document.createElement('input');
  range.type = 'range';
  range.id = key;
  range.min = String(config.min);
  range.max = String(config.max);
  range.step = String(config.step);
  range.style.setProperty('--track', tracks[key]);

  const readout = document.createElement('div');
  readout.className = 'readout';
  const input = document.createElement('input');
  input.type = 'number';
  input.min = range.min;
  input.max = range.max;
  input.step = range.step;
  input.setAttribute('aria-label', `${config.label}数值`);
  const unit = document.createElement('span');
  unit.textContent = config.unit;
  readout.append(input, unit);
  row.append(label, range, readout);

  function update(value: number) {
    if (adjustments[key] === value) return;
    adjustments[key] = value;
    render();
    requestPreview();
  }

  range.addEventListener('input', () => update(range.valueAsNumber));
  input.addEventListener('input', () => {
    if (input.value && input.validity.valid) update(input.valueAsNumber);
  });
  input.addEventListener('blur', () => { input.value = String(adjustments[key]); });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') input.blur();
  });

  ranges.set(key, { range, input });
  return row;
}

for (const key of ['hue', 'saturation', 'lightness'] as const) element('color-controls').append(makeControl(key));
for (const key of ['brightness', 'contrast', 'exposure'] as const) element('tone-controls').append(makeControl(key));
element('adjustments').addEventListener('submit', event => event.preventDefault());

const fieldLabels: Record<ColorFormat, string[]> = {
  HEX: ['HEX'],
  HSB: ['H (°)', 'S (%)', 'B (%)'],
  HSL: ['H (°)', 'S (%)', 'L (%)'],
  RGB: ['R', 'G', 'B'],
};

function editorInputs() {
  return [...editorFields.querySelectorAll('input')];
}

function fillEditor(color: Color, focus = false) {
  const format = selector.value as ColorFormat;
  const fields = fieldLabels[format];
  editorFields.replaceChildren();
  const values = formatColor(color, format);
  for (const [index, name] of fields.entries()) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    label.textContent = name;
    input.type = 'text';
    input.inputMode = format === 'HEX' ? 'text' : 'decimal';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = values[index];
    label.append(input);
    editorFields.append(label);
  }

  editorError.textContent = '';
  editorConfirm.disabled = false;
  editorPreview.style.background = toHex(color);
  if (focus) {
    const first = editorInputs()[0];
    first.focus();
    first.select();
  }
}

function openEditor(id: string) {
  if (editor.open) return;
  const color = activeColor(id);
  if (!color) return;
  activate(id);
  colorDraft = { id, initial: color, color, previous: targets[id] };
  editor.showModal();
  fillEditor(color, true);
}

function restoreDraftTarget() {
  if (!colorDraft) return;
  if (colorDraft.previous) targets[colorDraft.id] = colorDraft.previous;
  else delete targets[colorDraft.id];
  render();
  requestPreview();
}

function cancelEditor() {
  restoreDraftTarget();
  colorDraft = undefined;
  editor.close();
}

selector.addEventListener('change', () => {
  if (colorDraft) fillEditor(colorDraft.color);
});
editorFields.addEventListener('input', () => {
  if (!colorDraft) return;
  const format = selector.value as ColorFormat;
  const values = editorInputs().map(input => input.value);
  const color = parseColor(values, format);
  editorConfirm.disabled = color === null;
  editorError.textContent = color ? '' : '请输入有效色值。';
  if (!color) return;
  if (sameColor(color, colorDraft.color)) return;
  colorDraft.color = color;
  editorPreview.style.background = toHex(color);
  if (sameColor(color, colorDraft.initial)) restoreDraftTarget();
  else setTarget(colorDraft.id, color);
});
editor.addEventListener('cancel', event => {
  event.preventDefault();
  cancelEditor();
});
element('cancel-editor').addEventListener('click', cancelEditor);
element('editor-form').addEventListener('submit', event => {
  event.preventDefault();
  if (editorConfirm.disabled) return;
  colorDraft = undefined;
  editor.close();
});
editorButton.addEventListener('click', () => openEditor(active));

resetButton.addEventListener('click', () => {
  clearPreviewRequest();
  send({ type: 'reset', session });
});

applyButton.addEventListener('click', () => {
  clearPreviewRequest();
  send({ type: 'apply', session, edit: edit() });
});

window.addEventListener('message', (event: MessageEvent<{ pluginMessage?: PluginMessage }>) => {
  const message = event.data?.pluginMessage;
  if (!message) return;
  if (message.type === 'warning' && message.session === session) {
    notice.textContent = message.text;
    notice.hidden = false;
  }
  if (message.type !== 'selection') return;

  clearPreviewRequest();
  if (editor.open) editor.close();
  colorDraft = drag = undefined;
  session = message.session;
  adjustments = { ...neutral };
  targets = {};
  swatches = message.swatches;
  active = swatches[0]?.id ?? '';
  status.textContent = swatches.length ? `${message.layers} 个图层 · ${swatches.length} 种颜色`
    : message.protectedCount ? '没有可直接编辑的颜色' : '请选择含填充或描边的图层';
  notice.textContent = `已跳过 ${message.protectedCount} 处来自样式、变量或暂不可编辑的颜色。`;
  notice.hidden = message.protectedCount === 0;
  fillPalette();
  render();
});

render();
send({ type: 'ready' });
