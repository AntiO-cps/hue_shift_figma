import {
  adjustColor, clamp, controls, formatColor, fromRgb, neutral, parseColor, sameColor, toHex, toRgb, wrapHue,
  type Adjustment, type Adjustments, type Color, type ColorFormat, type HueColor,
} from './color.ts';
import { mountImageEditor } from './image-editor.ts';
import { type Edit, type EditedLayer, type ImageSource, type PluginMessage, type Swatch, type Target, type UIMessage } from './protocol.ts';
import { dominantWheelAxis, moveFromPointer, moveLinked, project, swatchState, unproject, wheelColors, wheelEdit, wheelSliders, type WheelAxis, type WheelMode } from './wheel.ts';

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const wheel = element('wheel');
const wheelDisc = element('wheel-disc');
const wheelFade = element('wheel-fade');
const toneChannels = document.querySelectorAll('#wheel-tone feComponentTransfer > *');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const modesGroup = element('modes');
const imageHeading = element('image-heading');
const viewSwitch = element('view-switch');
const layerDialog = element<HTMLDialogElement>('layers-dialog');
const layerList = element('layers-list');
const layerMessage = element('layers-message');
const colorView = element('color-view');
const protectedToggle = element('protected-toggle');
const editProtected = element<HTMLInputElement>('edit-protected');
const imageView = element('image-editor');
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
const editorPicker = element<HTMLInputElement>('editor-picker');
const editorError = element('editor-error');
const selector = element<HTMLSelectElement>('format');

const paintUI = new Map<string, { marker: HTMLButtonElement; swatch: HTMLButtonElement }>();
type Tone = Extract<Adjustment, 'brightness' | 'contrast' | 'exposure'>;
type Control = { row: HTMLElement; setValue(value: number): void; paint(gradient: string, color: string): void };
const wheelFields = new Map<keyof HueColor, Control>();
const toneFields = new Map<Tone, Control>();
const wheelControls = {
  h: { label: 'Hue', min: 0, max: 360, step: 0.1, unit: '°' },
  s: { label: 'Saturation', min: 0, max: 100, step: 0.1, unit: '%' },
  level: { label: 'Value', min: 0, max: 100, step: 0.1, unit: '%' },
};
let session = 0;
let swatches: Swatch[] = [];
let images: ImageSource[] = [];
let view: 'colors' | 'images' = 'colors';
let active = '';
let adjustments: Adjustments = { ...neutral };
let targets: Record<string, Target> = {};
let frame = 0;
let hasOriginals = false;
let mode: WheelMode = 'saturation';
let locked = true;
let shiftHeld = false;
let bindingModifier = false;
let sliderCheckpoint = 0;
let pendingSlider = '';
let validDraft = true;
let wheelAnimation: Animation | undefined;
let toneSignature = '';

type Movement = {
  positions: Map<string, HueColor>;
  previous: Record<string, Target>;
  mode: WheelMode;
  linked: boolean;
};
let colorDraft: {
  id: string;
  initial: Color;
  color: Color;
  initialFullHue: boolean;
  fullHue: boolean;
  previous?: Target;
} | undefined;
let drag: {
  pointer: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  started: boolean;
  movement: Movement;
  pointerAnchor: HueColor;
  pointerPosition: HueColor;
  axis?: WheelAxis;
  singleAxis: boolean;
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

function clearSliderCheckpoint() {
  window.clearTimeout(sliderCheckpoint);
  sliderCheckpoint = 0;
  pendingSlider = '';
}

function checkpoint() {
  clearSliderCheckpoint();
  clearPreviewRequest();
  send({ type: 'checkpoint', session, edit: edit() });
}

function loadEdit(value?: Edit) {
  adjustments = value?.adjustments ?? { ...neutral };
  targets = value?.targets ?? {};
}

function renderWheelTone(tone: Adjustments) {
  const { brightness, contrast, exposure } = tone;
  const enabled = Boolean(brightness || contrast || exposure);
  wheel.toggleAttribute('data-tone', enabled);
  const signature = `${brightness}/${contrast}/${exposure}`;
  if (!enabled || toneSignature === signature) return;

  // The RGB channels use the same tone curve as the paint written to Figma.
  const table = Array.from({ length: 256 }, (_, index) => {
    const channel = index / 255;
    return adjustColor({ r: channel, g: channel, b: channel }, tone).r.toFixed(6);
  }).join(' ');
  for (const curve of toneChannels) curve.setAttribute('tableValues', table);
  toneSignature = signature;
}

function render() {
  const currentEdit = wheelEdit(edit());
  const { brightness, contrast, exposure } = adjustments;
  const tone = { ...neutral, brightness, contrast, exposure };
  renderWheelTone(tone);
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
      button.style.setProperty('--swatch', button === marker ? toHex(adjustColor(color, tone)) : hex);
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
  refreshReset();

  const tracks = activePosition && wheelSliders(activePosition);
  const thumb = activePosition ? toHex(toRgb(activePosition, 'HSB')) : '';
  for (const [key, field] of wheelFields) {
    const value = activePosition?.[key] ?? 0;
    field.setValue(key === 'h' ? value : value * 100);
    field.paint(tracks?.[key] ?? '', thumb);
  }
  for (const [key, field] of toneFields) field.setValue(adjustments[key]);
}

function refreshReset() {
  resetButton.disabled = view === 'images'
    ? imageEditor.isBusy() || !hasOriginals && !imageEditor.hasDraft()
    : !swatches.length || !hasOriginals && !Object.keys(targets).length && !Object.values(adjustments).some(Boolean);
}

function showView(next: typeof view) {
  view = next;
  const photos = view === 'images';
  colorView.hidden = modesGroup.hidden = lock.hidden = photos;
  imageView.hidden = imageHeading.hidden = !photos;
  const resetLabel = photos ? 'Reset image adjustments' : 'Reset to original colors';
  resetButton.setAttribute('aria-label', resetLabel);
  resetButton.title = resetLabel;
  viewSwitch.hidden = !(images.length && swatches.length);
  for (const button of viewSwitch.querySelectorAll<HTMLButtonElement>('button')) {
    button.setAttribute('aria-pressed', String(button.value === view));
  }
  imageEditor.show(photos);
  refreshReset();
}

function showEditedLayers(layers: EditedLayer[]) {
  layerList.replaceChildren(...layers.map(layer => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = layer.name;
    button.addEventListener('click', () => {
      layerMessage.textContent = '';
      send({ type: 'locate-layer', id: layer.id });
    });
    item.append(button);
    return item;
  }));
  layerMessage.textContent = layers.length ? '' : 'No edited layers yet.';
}

function activate(id: string) {
  active = id;
  render();
}

function setTarget(id: string, color: Color, fullHue: boolean) {
  const position = fullHue ? { ...fromRgb(color, 'HSB'), h: 360 } : undefined;
  targets[id] = { color, anchor: wheelEdit(edit()).adjustments, position };
  render();
  requestPreview();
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
    modesGroup.dataset.mode = mode;
    wheel.setAttribute('aria-label', mode === 'saturation' ? 'Hue and saturation wheel' : 'Hue and HSB brightness wheel');
    for (const tab of modes) tab.setAttribute('aria-pressed', String(button === tab));
    render();
  });
}

function showLock() {
  const wheelSliderFocused = document.activeElement?.matches('#color-controls input[type="range"]');
  const linked = drag?.movement.linked ?? (locked !== Boolean(bindingModifier && wheelSliderFocused));
  lock.setAttribute('aria-pressed', String(Boolean(linked)));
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

function updateDragModifiers() {
  const linked = locked !== bindingModifier;
  if (!drag || drag.movement.linked === linked && drag.singleAxis === shiftHeld) return;
  drag.movement = beginMovement(linked, drag.movement.mode);
  drag.pointerAnchor = drag.pointerPosition;
  if (drag.singleAxis !== shiftHeld) drag.axis = undefined;
  drag.singleAxis = shiftHeld;
  showLock();
}

function updateMovement(movement: Movement, destination: (id: string, from: HueColor) => HueColor) {
  const anchor = wheelEdit(edit()).adjustments;
  for (const [id, from] of movement.positions) {
    const position = destination(id, from);
    if (Math.abs(position.h - from.h) < 0.000001 && Math.abs(position.s - from.s) < 0.000001 &&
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

function move(destination: HueColor, movement: Movement) {
  const source = movement.positions.get(active);
  if (!source) return;
  updateMovement(movement, (id, from) =>
    id === active ? destination : moveLinked(source, destination, from, movement.mode));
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
  const mode = drag.movement.mode;
  const pointer = unproject(point, drag.pointerPosition, mode);
  drag.pointerPosition = pointer;
  if (drag.singleAxis && !drag.axis) drag.axis = dominantWheelAxis(drag.pointerAnchor, pointer, mode);
  move(moveFromPointer(from, drag.pointerAnchor, pointer, mode, drag.axis), drag.movement);
}

wheel.addEventListener('pointerdown', event => {
  const marker = (event.target as HTMLElement).closest<HTMLButtonElement>('.marker');
  if (event.button !== 0 || drag || !active) return;
  if (pendingSlider) checkpoint();
  stopWheelMotion();
  if (marker?.dataset.id) activate(marker.dataset.id);
  const movement = beginMovement(locked !== (event.ctrlKey || event.metaKey));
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
    pointerAnchor: from,
    pointerPosition: from,
    singleAxis: event.shiftKey,
  };
  showLock();
  if (!marker) {
    wheel.setPointerCapture(event.pointerId);
    positionColor(event);
  }
});

window.addEventListener('pointermove', event => {
  if (!drag || drag.pointer !== event.pointerId) return;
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
for (const type of ['keydown', 'keyup', 'pointerdown', 'pointermove'] as const) {
  window.addEventListener(type, event => {
    const binding = event.ctrlKey || event.metaKey;
    if (shiftHeld === event.shiftKey && bindingModifier === binding) return;
    shiftHeld = event.shiftKey;
    bindingModifier = binding;
    updateDragModifiers();
    showLock();
  }, { capture: true });
}
window.addEventListener('blur', () => {
  finishDrag();
  shiftHeld = bindingModifier = false;
  showLock();
});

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
        const movement = beginMovement(locked !== (event.ctrlKey || event.metaKey));
        const position = movement.positions.get(id)!;
        const step = event.shiftKey ? 10 : 1;
        const delta = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? step : -step;
        const destination = { ...position };
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          const nextHue = position.h + delta;
          destination.h = nextHue === 360 ? 360 : wrapHue(nextHue);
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
  update: (value: number, extend: boolean) => void,
  reset: (extend: boolean) => void,
  end = () => {},
  recordChanges = true,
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
  range.title = 'Double-click to reset';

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

  let pointerEdit = false;
  range.addEventListener('pointerdown', () => {
    if (recordChanges && pendingSlider && pendingSlider !== id) checkpoint();
    pointerEdit = true;
  });
  range.addEventListener('keydown', () => {
    if (recordChanges && pendingSlider) checkpoint();
    pointerEdit = false;
  });
  range.addEventListener('focus', showLock);
  range.addEventListener('blur', () => {
    pointerEdit = false;
    showLock();
  });
  range.addEventListener('input', () => update(range.valueAsNumber, bindingModifier));
  range.addEventListener('change', () => {
    end();
    if (!recordChanges) return;
    if (pointerEdit) {
      clearSliderCheckpoint();
      pendingSlider = id;
      sliderCheckpoint = window.setTimeout(checkpoint, 500);
    } else {
      checkpoint();
    }
    pointerEdit = false;
  });
  range.addEventListener('dblclick', event => {
    event.preventDefault();
    end();
    reset(event.ctrlKey || event.metaKey);
    if (recordChanges) checkpoint();
  });
  input.addEventListener('input', () => {
    if (input.value && input.validity.valid) update(input.valueAsNumber, false);
  });
  input.addEventListener('blur', () => {
    input.value = range.value;
    end();
    if (recordChanges) checkpoint();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') input.blur();
  });

  return {
    row,
    paint(gradient, color) {
      range.style.setProperty('--wheel-track', gradient);
      range.style.setProperty('--wheel-thumb', color);
    },
    setValue(value) {
      const { min, max } = config;
      const baseline = -min / (max - min) * 100;
      const rounded = Number(value.toFixed(1));
      const percent = (rounded - min) / (max - min) * 100;
      range.value = String(rounded);
      range.setAttribute('aria-valuenow', range.value);
      range.toggleAttribute('data-adjusted', rounded !== 0);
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
  const movementMode = key === 'level' ? 'brightness' : 'saturation';
  const control = makeControl(`wheel-${key}`, config, (value, extend) => {
    const linked = locked !== extend;
    if (adjustment?.id !== active || adjustment.session !== session || adjustment.movement.linked !== linked) {
      adjustment = { id: active, session, movement: beginMovement(linked, movementMode) };
    }
    const movement = adjustment.movement;
    const position = movement.positions.get(active);
    if (position) move({ ...position, [key]: key === 'h' ? value : value / 100 }, movement);
  }, extend => {
    const movement = beginMovement(locked !== extend, movementMode);
    const original = new Map(swatches.map(swatch => [swatch.id, fromRgb(swatch.color, 'HSB')]));
    updateMovement(movement, (id, from) => ({ ...from, [key]: original.get(id)![key] }));
  }, () => {
    adjustment = undefined;
  });
  wheelFields.set(key, control);
  element('color-controls').append(control.row);
}
for (const key of ['brightness', 'contrast', 'exposure'] as const) {
  const update = (value: number) => {
    if (adjustments[key] === value) return;
    adjustments[key] = value;
    render();
    requestPreview();
  };
  const control = makeControl(key, controls[key], update, () => update(0));
  toneFields.set(key, control);
  element('tone-controls').append(control.row);
}
element('adjustments').addEventListener('submit', event => event.preventDefault());

const imageEditor = mountImageEditor(imageView, send,
  (id, fields, update, reset, commit) => makeControl(id, fields, update, reset, commit, false), refreshReset);

viewSwitch.addEventListener('click', event => {
  const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
  if (!target || imageEditor.isBusy()) return;
  if (pendingSlider) checkpoint();
  showView(target.value as typeof view);
});
editProtected.addEventListener('change', () => {
  if (pendingSlider) checkpoint();
  editProtected.disabled = true;
  send({ type: 'set-protected', session, enabled: editProtected.checked });
});
element('edited-layers').addEventListener('click', () => {
  if (!layerDialog.open) layerDialog.showModal();
  send({ type: 'edited-layers' });
});
element('close-layers').addEventListener('click', () => layerDialog.close());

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
  const values = editorValues(color, format);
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
  editorPicker.value = toHex(color);
  if (focus) {
    const first = editorInputs()[0];
    first.focus();
    first.select();
  }
}

function editorValues(color: Color, format: ColorFormat) {
  const values = formatColor(color, format);
  if (colorDraft?.fullHue && (format === 'HSB' || format === 'HSL')) values[0] = '360';
  return values;
}

function openEditor(id: string) {
  if (editor.open) return;
  if (pendingSlider) checkpoint();
  const source = swatches.find(swatch => swatch.id === id);
  if (!source) return;
  const { color, position } = swatchState(source, wheelEdit(edit()));
  activate(id);
  const fullHue = position.h === 360;
  colorDraft = { id, initial: color, color, initialFullHue: fullHue, fullHue, previous: targets[id] };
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
function applyDraftColor(color: Color | null, fullHue: boolean) {
  if (!colorDraft) return;
  validDraft = color !== null;
  editorError.textContent = color ? '' : 'Enter a valid color.';
  if (!color || sameColor(color, colorDraft.color) && fullHue === colorDraft.fullHue) return;

  colorDraft.color = color;
  colorDraft.fullHue = fullHue;
  const hex = toHex(color).toLowerCase();
  if (editorPicker.value !== hex) editorPicker.value = hex;
  if (sameColor(color, colorDraft.initial) && fullHue === colorDraft.initialFullHue) restoreDraftTarget();
  else setTarget(colorDraft.id, color, fullHue);
}

editorFields.addEventListener('input', () => {
  const format = selector.value as ColorFormat;
  const values = editorInputs().map(input => input.value);
  applyDraftColor(parseColor(values, format), (format === 'HSB' || format === 'HSL') && Number(values[0]) === 360);
});
editorPicker.addEventListener('input', () => {
  const color = parseColor([editorPicker.value], 'HEX');
  if (!color || !colorDraft) return;
  applyDraftColor(color, false);
  const values = editorValues(color, selector.value as ColorFormat);
  editorInputs().forEach((input, index) => { input.value = values[index]; });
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
  if (view === 'images' && imageEditor.hasDraft()) {
    imageEditor.resetDraft();
    return;
  }
  checkpoint();
  send({ type: 'reset', session });
});

window.addEventListener('keydown', event => {
  if (event.altKey || !(event.metaKey || event.ctrlKey) || event.defaultPrevented) return;
  const focused = event.target;
  if (editor.open || layerDialog.open) return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  event.preventDefault();
  event.stopPropagation();
  if (focused instanceof HTMLInputElement && focused.type === 'number') focused.blur();
  const redo = key === 'y' || event.shiftKey;
  if (view === 'images' && imageEditor.undoDraft(!redo)) return;
  if (drag) finishDrag();
  else if (frame || sliderCheckpoint) checkpoint();
  send({ type: redo ? 'redo' : 'undo', session });
}, { capture: true });

window.addEventListener('message', (event: MessageEvent<{ pluginMessage?: PluginMessage }>) => {
  const message = event.data?.pluginMessage;
  if (!message) return;
  if (message.type === 'edited-layers') {
    showEditedLayers(message.layers);
    return;
  }
  if (message.type === 'layer-unavailable') {
    layerMessage.textContent = 'This layer is no longer available.';
    return;
  }
  if (message.type === 'layer-located') {
    if (layerDialog.open) layerDialog.close();
    return;
  }
  if (message.type === 'image-data' || message.type === 'image-stored' || message.type === 'images-applied') {
    imageEditor.receive(message);
    return;
  }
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
  clearSliderCheckpoint();
  if (editor.open) editor.close();
  colorDraft = undefined;
  finishDrag(false);
  stopWheelMotion();
  session = message.session;
  loadEdit();
  hasOriginals = message.hasOriginals;
  swatches = message.swatches;
  images = message.images ?? [];
  imageEditor.select(session, images);
  showView(images.length && (!swatches.length || view === 'images') ? 'images' : 'colors');
  active = swatches[0]?.id ?? '';
  empty.textContent = message.protectedCount ? 'No editable colors' : 'Select a layer with a color or image fill';
  protectedToggle.hidden = message.protectedCount === 0;
  editProtected.checked = message.editProtected;
  editProtected.disabled = false;
  notice.hidden = true;
  fillPalette();
  render();
});

render();
send({ type: 'ready' });
