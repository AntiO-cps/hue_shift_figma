import {
  clamp, controls, formatColor, neutral, parseColor, sameColor, toHex, toRgb, wrapHue,
  type Adjustment, type Adjustments, type Color, type ColorFormat, type HueColor,
} from './color.ts';
import { previewColor, type Edit, type PluginMessage, type Swatch, type Target, type UIMessage } from './protocol.ts';
import { moveLinked, project, swatchState, unproject, wheelColors, wheelEdit, type WheelMode } from './wheel.ts';

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const wheel = element('wheel');
const wheelDisc = element('wheel-disc');
const wheelFade = element('wheel-fade');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const modes = [...document.querySelectorAll<HTMLButtonElement>('.modes button')];
const lock = element<HTMLButtonElement>('lock');
const markers = element('markers');
const needle = element('needle');
const swatchesBar = element('swatches');
const empty = element('empty');
const notice = element('notice');
const resetButton = element<HTMLButtonElement>('reset');
const editorButton = element<HTMLButtonElement>('open-editor');
const currentHex = element('current-hex');
const editor = element<HTMLDialogElement>('color-editor');
const editorFields = element('editor-fields');
const editorPreview = element('editor-preview');
const editorError = element('editor-error');
const selector = element<HTMLSelectElement>('format');

const paintUI = new Map<string, { marker: HTMLButtonElement; swatch: HTMLButtonElement }>();
type Tone = Extract<Adjustment, 'brightness' | 'contrast' | 'exposure'>;
type Control = { row: HTMLElement; setValue(value: number): void };
const wheelFields = new Map<keyof HueColor, Control>();
const toneFields = new Map<Tone, Control>();
const wheelControls = {
  h: { label: 'Hue', min: 0, max: 360, step: 0.1, unit: '°' },
  s: { label: 'Saturation', min: 0, max: 100, step: 0.1, unit: '%' },
  level: { label: 'Value', min: 0, max: 100, step: 0.1, unit: '%' },
};
let session = 0;
let swatches: Swatch[] = [];
let active = '';
let adjustments: Adjustments = { ...neutral };
let targets: Record<string, Target> = {};
let frame = 0;
let hasOriginals = false;
let mode: WheelMode = 'saturation';
let locked = false;
let validDraft = true;
let wheelAnimation: Animation | undefined;

type Movement = {
  positions: Map<string, HueColor>;
  previous: Record<string, Target>;
  mode: WheelMode;
  linked: boolean;
};
let colorDraft: { id: string; initial: Color; color: Color; previous?: Target } | undefined;
let drag: {
  pointer: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  started: boolean;
  movement: Movement;
} | undefined;

function send(message: UIMessage) {
  parent.postMessage({ pluginMessage: message }, '*');
}

function edit(): Edit {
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

function checkpoint() {
  clearPreviewRequest();
  send({ type: 'checkpoint', session, edit: edit() });
}

function loadEdit(value?: Edit) {
  adjustments = value?.adjustments ?? { ...neutral };
  targets = value?.targets ?? {};
}

function render() {
  const currentEdit = wheelEdit(edit());
  let activePosition: HueColor | undefined;
  for (const source of swatches) {
    const { id, count } = source;
    const { color, position } = swatchState(source, currentEdit);
    const { x, y } = project(position, mode);
    const hex = toHex(color);
    const { marker, swatch } = paintUI.get(id)!;
    const selected = id === active;

    marker.style.left = `${x * 100}%`;
    marker.style.top = `${y * 100}%`;
    marker.tabIndex = selected ? 0 : -1;

    for (const button of [marker, swatch]) {
      button.style.setProperty('--swatch', hex);
      button.setAttribute('aria-pressed', String(selected));
      button.setAttribute('aria-label', `${hex}, ${count} occurrences`);
      button.title = `${hex} · Double-click to edit`;
    }
    if (selected) {
      currentHex.textContent = hex;
      activePosition = position;
      needle.style.width = `${Math.hypot(x - 0.5, y - 0.5) * 100}%`;
      needle.style.transform = `rotate(${position.h - 90}deg)`;
    }
  }

  const colors = wheelColors(activePosition ?? { h: 0, s: 0.75, level: 0.84 }, mode);
  wheel.style.setProperty('--wheel-center', colors.center);
  wheel.style.setProperty('--wheel-rim', colors.rim.join(', '));

  const available = swatches.length > 0;
  wheel.toggleAttribute('data-empty', !available);
  needle.hidden = !available;
  empty.hidden = available;
  swatchesBar.hidden = !available;
  editorButton.hidden = !available;
  element<HTMLFieldSetElement>('color-controls').disabled = !available;
  element<HTMLFieldSetElement>('tone-controls').disabled = !available;
  resetButton.disabled = !available || !hasOriginals &&
    !Object.keys(targets).length && !Object.values(adjustments).some(Boolean);

  for (const [key, field] of wheelFields) {
    const value = activePosition?.[key] ?? 0;
    field.setValue(key === 'h' ? value : value * 100);
  }
  for (const [key, field] of toneFields) field.setValue(adjustments[key]);
}

function activate(id: string) {
  active = id;
  render();
}

function setTarget(id: string, color: Color) {
  targets[id] = { color, anchor: wheelEdit(edit()).adjustments };
  render();
  requestPreview();
}

function activeColor(id = active): Color | undefined {
  const item = swatches.find(swatch => swatch.id === id);
  return item && previewColor(item.color, item.id, wheelEdit(edit()));
}

function stopWheelMotion() {
  wheelAnimation?.cancel();
  wheelAnimation = undefined;
  wheel.removeAttribute('data-mode-transition');
}

function animateWheelMode() {
  if (reduceMotion.matches) return;
  wheelFade.style.backgroundImage = getComputedStyle(wheelDisc).backgroundImage;
  wheel.setAttribute('data-mode-transition', '');
  const opacity = getComputedStyle(wheelDisc).opacity;
  const animation = wheelFade.animate([{ opacity }, { opacity: 0 }], { duration: 180, easing: 'ease-out' });
  wheelAnimation = animation;
  animation.onfinish = () => {
    if (wheelAnimation === animation) stopWheelMotion();
  };
}

for (const button of modes) {
  button.addEventListener('click', () => {
    if (mode === button.value || drag) return;
    stopWheelMotion();
    animateWheelMode();
    mode = button.value as WheelMode;
    wheel.setAttribute('aria-label', mode === 'saturation' ? 'Hue and saturation wheel' : 'Hue and HSB brightness wheel');
    for (const tab of modes) tab.setAttribute('aria-pressed', String(button === tab));
    render();
  });
}

function showLock() {
  lock.setAttribute('aria-pressed', String(drag?.movement.linked ?? locked));
}

lock.addEventListener('click', () => {
  if (drag) return;
  locked = !locked;
  showLock();
});

function beginMovement(linked = locked, movementMode = mode): Movement {
  const current = wheelEdit(edit());
  const affected = linked ? swatches : swatches.filter(swatch => swatch.id === active);
  return {
    positions: new Map(affected.map(swatch => [swatch.id, swatchState(swatch, current).position])),
    previous: { ...targets },
    mode: movementMode,
    linked,
  };
}

function setDragLink(shiftHeld: boolean) {
  const linked = locked !== shiftHeld;
  if (!drag || drag.movement.linked === linked) return;
  // The modifier applies to movement from the current pointer position.
  drag.movement = beginMovement(linked, drag.movement.mode);
  showLock();
}

function move(destination: HueColor, movement: Movement) {
  const source = movement.positions.get(active);
  if (!source) return;
  const anchor = wheelEdit(edit()).adjustments;
  for (const [id, from] of movement.positions) {
    const position = id === active ? destination : moveLinked(source, destination, from, movement.mode);
    const hue = Math.abs(wrapHue(position.h - from.h + 180) - 180);
    if (hue < 0.000001 && Math.abs(position.s - from.s) < 0.000001 &&
      Math.abs(position.level - from.level) < 0.000001) {
      if (movement.previous[id]) targets[id] = movement.previous[id];
      else delete targets[id];
    } else {
      targets[id] = { color: toRgb(position, 'HSB'), anchor, position };
    }
  }
  render();
  requestPreview();
}

function positionColor(event: PointerEvent) {
  if (!drag) return;
  const from = drag.movement.positions.get(active);
  if (!from) return;
  const box = wheel.getBoundingClientRect();
  const point = {
    x: (event.clientX - box.left - drag.offsetX) / box.width,
    y: (event.clientY - box.top - drag.offsetY) / box.height,
  };
  move(unproject(point, from, drag.movement.mode), drag.movement);
}

wheel.addEventListener('pointerdown', event => {
  const marker = (event.target as HTMLElement).closest<HTMLButtonElement>('.marker');
  if (event.button !== 0 || drag || !active) return;
  stopWheelMotion();
  if (marker?.dataset.id) activate(marker.dataset.id);
  const movement = beginMovement(locked !== event.shiftKey);
  const from = movement.positions.get(active);
  if (!from) return;

  const point = project(from, mode);
  const box = wheel.getBoundingClientRect();
  drag = {
    pointer: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    offsetX: marker ? event.clientX - box.left - point.x * box.width : 0,
    offsetY: marker ? event.clientY - box.top - point.y * box.height : 0,
    started: !marker,
    movement,
  };
  showLock();
  if (!marker) {
    wheel.setPointerCapture(event.pointerId);
    positionColor(event);
  }
});

window.addEventListener('pointermove', event => {
  if (!drag || drag.pointer !== event.pointerId) return;
  setDragLink(event.shiftKey);
  if (!drag.started) {
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 3) return;
    drag.started = true;
    wheel.setPointerCapture(event.pointerId);
  }
  positionColor(event);
});
function finishDrag(commit = true) {
  if (!drag) return;
  const { pointer, started } = drag;
  drag = undefined;
  if (wheel.hasPointerCapture(pointer)) wheel.releasePointerCapture(pointer);
  showLock();
  if (commit && started) checkpoint();
}

for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
  window.addEventListener(type, event => {
    if (drag?.pointer === event.pointerId) finishDrag();
  });
}
for (const type of ['keydown', 'keyup'] as const) {
  window.addEventListener(type, event => {
    if (event.key === 'Shift') setDragLink(event.shiftKey);
  });
}
window.addEventListener('blur', () => finishDrag());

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

        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        activate(id);
        const movement = beginMovement();
        const position = movement.positions.get(id)!;
        const step = event.shiftKey ? 10 : 1;
        const delta = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? step : -step;
        const destination = { ...position };
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          destination.h = wrapHue(position.h + delta);
        } else if (mode === 'brightness') {
          destination.level = clamp(position.level + delta / 100);
        } else {
          destination.s = clamp(position.s + delta / 100);
        }
        move(destination, movement);
        checkpoint();
      });
    }

    markers.append(marker);
    swatchesBar.append(swatch);
    paintUI.set(id, { marker, swatch });
  }
}

function makeControl(
  id: string,
  config: { label: string; min: number; max: number; step: number; unit: string },
  update: (value: number) => void,
  commit = checkpoint,
): Control {
  const row = document.createElement('div');
  row.className = 'control';

  const label = document.createElement('label');
  label.htmlFor = id;
  label.textContent = config.label;
  const range = document.createElement('input');
  range.type = 'range';
  range.id = id;
  range.min = String(config.min);
  range.max = String(config.max);
  range.step = String(config.step);

  const readout = document.createElement('div');
  readout.className = 'readout';
  const input = document.createElement('input');
  input.type = 'number';
  input.min = range.min;
  input.max = range.max;
  input.step = range.step;
  input.setAttribute('aria-label', id === 'wheel-level' ? 'HSB value' : `${config.label} value`);
  const unit = document.createElement('span');
  unit.textContent = config.unit;
  readout.append(input, unit);
  row.append(label, range, readout);

  range.addEventListener('input', () => update(range.valueAsNumber));
  range.addEventListener('change', commit);
  input.addEventListener('input', () => {
    if (input.value && input.validity.valid) update(input.valueAsNumber);
  });
  input.addEventListener('blur', () => {
    input.value = range.value;
    commit();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') input.blur();
  });

  return {
    row,
    setValue(value) {
      const { min, max } = config;
      const baseline = -min / (max - min) * 100;
      const percent = (value - min) / (max - min) * 100;
      range.value = String(Number(value.toFixed(1)));
      range.setAttribute('aria-valuenow', range.value);
      range.toggleAttribute('data-adjusted', value !== 0);
      range.style.setProperty('--track-origin', `${baseline}%`);
      range.style.setProperty('--fill-start', `${Math.min(baseline, percent)}%`);
      range.style.setProperty('--fill-end', `${Math.max(baseline, percent)}%`);
      if (input !== document.activeElement) input.value = range.value;
    },
  };
}

for (const key of ['h', 's', 'level'] as const) {
  let adjustment: { id: string; session: number; movement: Movement } | undefined;
  const config = wheelControls[key];
  const control = makeControl(`wheel-${key}`, config, value => {
    if (adjustment?.id !== active || adjustment.session !== session) {
      adjustment = { id: active, session, movement: beginMovement(locked, key === 'level' ? 'brightness' : 'saturation') };
    }
    const movement = adjustment.movement;
    const position = movement.positions.get(active);
    if (position) move({ ...position, [key]: key === 'h' ? wrapHue(value) : value / 100 }, movement);
  }, () => {
    adjustment = undefined;
    checkpoint();
  });
  wheelFields.set(key, control);
  element('color-controls').append(control.row);
}
for (const key of ['brightness', 'contrast', 'exposure'] as const) {
  const control = makeControl(key, controls[key], value => {
    if (adjustments[key] === value) return;
    adjustments[key] = value;
    render();
    requestPreview();
  });
  toneFields.set(key, control);
  element('tone-controls').append(control.row);
}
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
  validDraft = true;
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
  checkpoint();
}

selector.addEventListener('change', () => {
  if (colorDraft) fillEditor(colorDraft.color);
});
editorFields.addEventListener('input', () => {
  if (!colorDraft) return;
  const format = selector.value as ColorFormat;
  const values = editorInputs().map(input => input.value);
  const color = parseColor(values, format);
  validDraft = color !== null;
  editorError.textContent = color ? '' : 'Enter a valid color.';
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
function closeEditor() {
  colorDraft = undefined;
  editor.close();
  checkpoint();
}

element('close-editor').addEventListener('click', closeEditor);
element('editor-form').addEventListener('submit', event => event.preventDefault());
editorFields.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  if (validDraft) closeEditor();
});
editorButton.addEventListener('click', () => openEditor(active));

resetButton.addEventListener('click', () => {
  checkpoint();
  send({ type: 'reset', session });
});

window.addEventListener('keydown', event => {
  if (event.altKey || !(event.metaKey || event.ctrlKey) || event.defaultPrevented) return;
  const focused = event.target;
  if (editor.open || focused instanceof HTMLInputElement && focused.type !== 'range') return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  event.preventDefault();
  event.stopPropagation();
  if (drag) finishDrag();
  else if (frame) checkpoint();
  send({ type: key === 'y' || event.shiftKey ? 'redo' : 'undo', session });
}, { capture: true });

window.addEventListener('message', (event: MessageEvent<{ pluginMessage?: PluginMessage }>) => {
  const message = event.data?.pluginMessage;
  if (!message) return;
  if (message.type === 'warning' && message.session === session) {
    notice.textContent = message.text;
    notice.hidden = false;
  }
  if (message.type === 'edit' && message.session === session) {
    clearPreviewRequest();
    loadEdit(message.edit);
    hasOriginals = message.hasOriginals;
    render();
    return;
  }
  if (message.type !== 'selection') return;

  clearPreviewRequest();
  if (editor.open) editor.close();
  colorDraft = undefined;
  finishDrag(false);
  stopWheelMotion();
  session = message.session;
  loadEdit();
  hasOriginals = message.hasOriginals;
  swatches = message.swatches;
  active = swatches[0]?.id ?? '';
  empty.textContent = message.protectedCount ? 'No editable colors' : 'Select a layer with editable colors';
  notice.textContent = `Protected colors skipped: ${message.protectedCount}`;
  notice.hidden = !swatches.length || message.protectedCount === 0;
  fillPalette();
  render();
});

render();
send({ type: 'ready' });
