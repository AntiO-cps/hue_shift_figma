import {
  adjustColor, clamp, colorChannelMax, controls, formatColor, fromRgb, hueDifference, neutral, parseColor, sameColor, toHex, toRgb, wrapHue,
  type Adjustment, type Adjustments, type Color, type ColorFormat, type HueColor,
} from './color.ts';
import { mountImageEditor } from './image-editor.ts';
import { imageColorPosition, neutralImage, type ImageAdjustments } from './image-color.ts';
import { mountTooltips } from './tooltips.ts';
import {
  applyImageChanges, imageChanges, neutralWheel, shiftWheel, splitWheelChanges, toneChanges, toneDelta,
  wheelDelta, wheelDeltaChanges, type AdjustmentChange,
} from './adjustment-changes.ts';
import { type Edit, type ImageSource, type PluginMessage, type Swatch, type Target, type UIMessage } from './protocol.ts';
import { dominantWheelAxis, moveFromPointer, moveLinked, project, swatchState, unproject, wheelColors, wheelEdit, wheelSliders, type WheelAxis, type WheelMode } from './wheel.ts';

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const wheel = element('wheel');
const toolbar = element('toolbar');
const viewStack = element('view-stack');
const selectionLimit = element('selection-limit');
const selectionLimitMessage = element('selection-limit-message');
const loadSelection = element<HTMLButtonElement>('load-selection');
const wheelDisc = element('wheel-disc');
const wheelFade = element('wheel-fade');
const toneChannels = document.querySelectorAll('#wheel-tone feComponentTransfer > *');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const modesGroup = element('modes');
const imageHeading = element('image-heading');
const viewSwitch = element('view-switch');
const viewSwitchRegion = element('view-switch-region');
const colorView = element('color-view');
const protectedRegion = element('protected-region');
const editProtected = element<HTMLInputElement>('edit-protected');
const imageView = element('image-editor');
const modes = [...document.querySelectorAll<HTMLButtonElement>('.modes button')];
const lock = element<HTMLButtonElement>('lock');
const markers = element('markers');
const needle = element('needle');
const swatchesBar = element('swatches');
const palettePages = element('palette-pages');
const palettePageLabel = element('palette-page');
const previousSwatches = element<HTMLButtonElement>('previous-swatches');
const nextSwatches = element<HTMLButtonElement>('next-swatches');
const empty = element('empty');
const notice = element('notice');
const resetButton = element<HTMLButtonElement>('reset');
const clipboardButton = element<HTMLButtonElement>('adjustment-clipboard');
const copyButton = element<HTMLButtonElement>('copy-adjustments');
const pasteButton = element<HTMLButtonElement>('paste-adjustments');
const feedback = element('adjustment-feedback');
const feedbackContent = element('adjustment-feedback-content');
const feedbackStatus = element('adjustment-feedback-status');
const editorButton = element<HTMLButtonElement>('open-editor');
const currentHex = element('current-hex');
const editor = element<HTMLDialogElement>('color-editor');
const editorFields = element('editor-fields');
const editorPicker = element<HTMLInputElement>('editor-picker');
const editorError = element('editor-error');
const selector = element<HTMLSelectElement>('format');
const dismissTooltip = mountTooltips(element('control-tooltip'));

const paintUI = new Map<string, { marker: HTMLButtonElement; swatch: HTMLButtonElement }>();
const swatchesPerPage = 120;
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
let visibleSwatches: Swatch[] = [];
let palettePage = 0;
let images: ImageSource[] = [];
let protectedCount = 0;
let view: 'colors' | 'images' = 'colors';
let active = '';
let adjustments: Adjustments = { ...neutral };
let targets: Record<string, Target> = {};
let linkedWheel = neutralWheel;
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
type ColorTransfer = ReturnType<typeof splitWheelChanges> & { tone: ReturnType<typeof toneDelta> };
let clipboard: { colors: ColorTransfer } | { before: ImageAdjustments; after: ImageAdjustments } | undefined;
let clipboardBaseline: { key: string; colors: Edit; images: ImageAdjustments } | undefined;
let valueDrag: {
  handle: HTMLElement;
  pointer: number;
  wheelColor: boolean;
  move(event: PointerEvent): void;
  finish(commit: boolean): void;
} | undefined;

type Movement = {
  positions: Map<string, HueColor>;
  previous: Record<string, Target>;
  linkedWheel: HueColor;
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
  return { adjustments, targets, linkedWheel: Object.values(linkedWheel).some(value => Math.abs(value) > 0.000001) ? linkedWheel : undefined };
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
  for (const source of visibleSwatches) {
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
      button.dataset.tooltip = `${hex} · Double-click to edit`;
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
    ? imageEditor.isBusy() || !hasOriginals && !imageEditor.hasDraft() && !imageEditor.hasApplied()
    : !swatches.length || !hasOriginals && !Object.keys(targets).length && !Object.values(adjustments).some(Boolean);
  resetButton.dataset.tooltip = view === 'images'
    ? imageEditor.hasDraft() ? 'Discard changes to the current image draft' : 'Restore the original image'
    : 'Restore the selected colors to their original values';
  clipboardButton.disabled = view === 'images' ? !images.length || imageEditor.isBusy() : !swatches.length;
  pasteButton.disabled = clipboardButton.disabled || !clipboard;
}

function setVisible(region: HTMLElement, visible: boolean) {
  region.inert = !visible;
  region.setAttribute('aria-hidden', String(!visible));
}

function showView(next: typeof view) {
  view = next;
  const photos = view === 'images';
  modesGroup.hidden = lock.hidden = photos;
  imageHeading.hidden = !photos;
  setVisible(colorView, !photos);
  setVisible(imageView, photos);
  const resetLabel = photos ? 'Reset image adjustments' : 'Reset to original colors';
  resetButton.setAttribute('aria-label', resetLabel);
  setVisible(viewSwitchRegion, Boolean(images.length && (swatches.length || protectedCount)));
  viewSwitch.dataset.view = view;
  for (const button of viewSwitch.querySelectorAll<HTMLButtonElement>('button')) {
    button.setAttribute('aria-pressed', String(button.value === view));
  }
  imageEditor.show(photos);
  refreshReset();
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
  const linked = drag?.movement.linked ?? (locked !== Boolean(bindingModifier && (wheelSliderFocused || valueDrag?.wheelColor)));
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
    linkedWheel,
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
  if (movement.linked) {
    const delta = wheelDelta(source, destination);
    linkedWheel = {
      h: hueDifference(0, movement.linkedWheel.h + delta.h),
      s: movement.linkedWheel.s + (movement.mode === 'saturation' ? delta.s : 0),
      level: movement.linkedWheel.level + (movement.mode === 'brightness' ? delta.level : 0),
    };
  }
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
  if (event.button !== 0 || drag || valueDrag || !active) return;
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
  if (valueDrag?.pointer === event.pointerId) {
    valueDrag.move(event);
    return;
  }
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
    if (valueDrag?.pointer === event.pointerId) finishValueDrag();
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
  finishValueDrag();
  if (frame || sliderCheckpoint) checkpoint();
  shiftHeld = bindingModifier = false;
  showLock();
});

function fillPalette() {
  dismissTooltip();
  paintUI.clear();
  markers.replaceChildren();
  swatchesBar.replaceChildren();
  const start = palettePage * swatchesPerPage;
  visibleSwatches = swatches.slice(start, start + swatchesPerPage);
  const pages = Math.ceil(swatches.length / swatchesPerPage);
  palettePages.hidden = pages <= 1;
  palettePageLabel.textContent = `${palettePage + 1} / ${pages}`;
  previousSwatches.disabled = palettePage === 0;
  nextSwatches.disabled = palettePage + 1 >= pages;

  for (const { id } of visibleSwatches) {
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

function turnPalettePage(step: number) {
  finishDrag();
  palettePage += step;
  fillPalette();
  swatchesBar.scrollLeft = 0;
  active = visibleSwatches[0]?.id ?? '';
  render();
  const current = document.activeElement;
  if (current === previousSwatches && previousSwatches.disabled) nextSwatches.focus();
  if (current === nextSwatches && nextSwatches.disabled) previousSwatches.focus();
}

previousSwatches.addEventListener('click', () => turnPalettePage(-1));
nextSwatches.addEventListener('click', () => turnPalettePage(1));
loadSelection.addEventListener('click', () => {
  loadSelection.disabled = true;
  loadSelection.textContent = 'Loading…';
  send({ type: 'load-selection', session });
});

function dragHandle(className: string) {
  const handle = document.createElement('span');
  handle.className = `number-drag ${className}`;
  handle.setAttribute('aria-hidden', 'true');
  handle.dataset.tooltip = 'Drag left or right to adjust';
  return handle;
}

function finishValueDrag(commit = true) {
  if (!valueDrag) return;
  const { handle, pointer, finish } = valueDrag;
  valueDrag = undefined;
  handle.removeAttribute('data-dragging');
  if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
  showLock();
  finish(commit);
}

function enableValueDrag(
  input: HTMLInputElement, handles: HTMLElement[],
  { min, max, step }: { min: number; max: number; step: number },
  read: () => number, update: (value: number, event: PointerEvent) => void,
  begin = () => {}, end = (_commit: boolean) => {},
) {
  const unitsPerPixel = Math.min(1, (max - min) / 240);
  const precision = String(step).split('.')[1]?.length ?? 0;
  for (const handle of handles) handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || valueDrag || drag || input.matches(':disabled')) return;
    event.preventDefault();
    let origin = event.clientX;
    let value = 0;
    let start = 0;
    let started = false;
    handle.setPointerCapture(event.pointerId);
    valueDrag = {
      handle, pointer: event.pointerId, wheelColor: !!input.closest('#color-controls'),
      move(event) {
        const distance = event.clientX - origin;
        if (!started) {
          if (Math.abs(distance) < 3) return;
          begin();
          start = value = read();
          if (event.pointerType !== 'touch') input.focus({ preventScroll: true });
          started = true;
          handle.setAttribute('data-dragging', '');
        }
        const requested = start + Math.round(distance * unitsPerPixel / step) * step;
        const next = Number(clamp(requested, min, max).toFixed(precision));
        if (requested < min || requested > max) {
          origin = event.clientX;
          start = next;
        }
        if (next === value) return;
        value = next;
        input.value = String(value);
        update(value, event);
      },
      finish(commit) {
        if (started) end(commit);
      },
    };
    showLock();
  });
}

const adjustmentTooltips: Record<string, string> = {
  'wheel-h': 'Move the hue around the color wheel',
  'wheel-s': 'Change how vivid the color is',
  'wheel-level': 'Set the color’s HSB value from black to full brightness',
  brightness: 'Make the selected colors lighter or darker',
  contrast: 'Change the difference between light and dark colors',
  exposure: 'Adjust the selected colors’ exposure in EV stops',
  'image-hue': 'Shift image hues or set the tint when Colorize is on',
  'image-saturation': 'Change how vivid the image colors or tint are',
  'image-value': 'Raise or lower the image’s HSB value',
  'image-brightness': 'Make the image lighter or darker',
  'image-contrast': 'Change the difference between light and dark areas',
  'image-exposure': 'Adjust the image’s exposure in EV stops',
};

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
  const description = adjustmentTooltips[id] ?? `Adjust ${config.label.toLowerCase()}`;
  label.dataset.tooltip = description;
  const range = document.createElement('input');
  range.type = 'range';
  range.id = id;
  range.min = String(config.min);
  range.max = String(config.max);
  range.step = String(config.step);
  range.dataset.tooltip = `${description} · Double-click to reset`;

  const readout = document.createElement('div');
  readout.className = 'readout';
  const input = document.createElement('input');
  input.type = 'number';
  input.min = range.min;
  input.max = range.max;
  input.step = range.step;
  input.setAttribute('aria-label', id === 'wheel-level' ? 'HSB value' : `${config.label} value`);
  input.dataset.tooltip = `Enter a ${config.label.toLowerCase()} value`;
  const edge = dragHandle('number-drag-edge');
  const unit = dragHandle('readout-unit');
  unit.textContent = config.unit;
  readout.append(edge, input, unit);
  row.append(label, range, readout);

  enableValueDrag(input, [edge, unit], config, () => range.valueAsNumber,
    (value, event) => update(value, event.ctrlKey || event.metaKey),
    () => {
      if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      if (recordChanges && pendingSlider) checkpoint();
    }, commit => {
      end();
      if (recordChanges && commit) checkpoint();
    });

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
    if (movement.linked) linkedWheel = { ...linkedWheel, [key]: 0 };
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

const fieldLabels: Record<ColorFormat, string[]> = {
  HEX: ['HEX'],
  HSB: ['H (°)', 'S (%)', 'B (%)'],
  HSL: ['H (°)', 'S (%)', 'L (%)'],
  RGB: ['R', 'G', 'B'],
};

const fieldTooltips: Record<ColorFormat, string[]> = {
  HEX: ['Enter a hexadecimal color'],
  HSB: ['Hue in degrees', 'Saturation as a percentage', 'HSB brightness as a percentage'],
  HSL: ['Hue in degrees', 'Saturation as a percentage', 'Lightness as a percentage'],
  RGB: ['Red channel from 0 to 255', 'Green channel from 0 to 255', 'Blue channel from 0 to 255'],
};

function editorInputs() {
  return [...editorFields.querySelectorAll('input')];
}

function fillEditor(color: Color, focus = false) {
  const format = selector.value as ColorFormat;
  const fields = fieldLabels[format];
  finishValueDrag(false);
  editorFields.replaceChildren();
  const values = editorValues(color, format);
  for (const [index, name] of fields.entries()) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    label.textContent = name;
    label.dataset.tooltip = fieldTooltips[format][index];
    input.type = 'text';
    input.inputMode = format === 'HEX' ? 'text' : 'decimal';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = values[index];
    if (format === 'HEX') {
      label.append(input);
    } else {
      const field = document.createElement('span');
      field.className = 'editor-number';
      const edge = dragHandle('number-drag-edge');
      field.append(edge, input);
      label.append(field);
      enableValueDrag(input, [edge], { min: 0, max: colorChannelMax[format][index], step: 0.01 },
        () => Number(input.value), () => input.dispatchEvent(new Event('input', { bubbles: true })),
        () => {
          if (validDraft || !colorDraft) return;
          const values = editorValues(colorDraft.color, format);
          editorInputs().forEach((field, index) => { field.value = values[index]; });
        });
    }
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
  finishValueDrag(false);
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
  finishValueDrag(false);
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
  closeAdjustmentFeedback(true);
  if (view === 'images' && imageEditor.hasDraft()) {
    imageEditor.resetDraft();
    return;
  }
  checkpoint();
  send({ type: 'reset', session });
});

function changeList(changes: AdjustmentChange[]) {
  const list = document.createElement('dl');
  for (const { label, value } of changes) {
    const row = document.createElement('div');
    const name = document.createElement('dt');
    const detail = document.createElement('dd');
    name.textContent = label;
    detail.textContent = value;
    row.append(name, detail);
    list.append(row);
  }
  return list;
}

function colorTransfer(before: Edit, after: Edit): ColorTransfer {
  const beforeWheel = wheelEdit(before);
  const afterWheel = wheelEdit(after);
  const states = swatches.map(swatch => ({
    id: swatch.id,
    before: swatchState(swatch, beforeWheel).position,
    after: swatchState(swatch, afterWheel).position,
  }));
  const common = wheelDelta(before.linkedWheel ?? neutralWheel, after.linkedWheel ?? neutralWheel);
  return { ...splitWheelChanges(states, common), tone: toneDelta(before.adjustments, after.adjustments) };
}

function showAdjustmentFeedback(shared: AdjustmentChange[], overrides = new Map<string, HueColor>()) {
  const fragment = document.createDocumentFragment();
  if (shared.length) {
    if (overrides.size) {
      const caption = document.createElement('p');
      caption.className = 'adjustment-swatch-group';
      caption.textContent = 'All colors';
      fragment.append(caption);
    }
    fragment.append(changeList(shared));
  }
  for (const [id, delta] of overrides) {
    const caption = document.createElement('p');
    caption.className = 'adjustment-swatch-group';
    caption.textContent = id;
    fragment.append(caption, changeList(wheelDeltaChanges(delta)));
  }
  if (!fragment.hasChildNodes()) {
    const empty = document.createElement('p');
    empty.textContent = 'No changes';
    fragment.append(empty);
  }
  feedbackContent.replaceChildren(fragment);
  feedbackContent.scrollTop = 0;
}

function showColorFeedback(transfer: ColorTransfer) {
  showAdjustmentFeedback([
    ...wheelDeltaChanges(transfer.shared), ...toneChanges(neutral, transfer.tone),
  ], transfer.overrides);
}

function hasColorChanges(transfer: ColorTransfer) {
  return transfer.overrides.size > 0 || wheelDeltaChanges(transfer.shared).length > 0 ||
    toneChanges(neutral, transfer.tone).length > 0;
}

function closeAdjustmentFeedback(restoreFocus = false) {
  if (restoreFocus && feedback.contains(document.activeElement)) clipboardButton.focus();
  feedback.hidden = true;
  clipboardButton.setAttribute('aria-expanded', 'false');
  delete feedback.dataset.action;
  feedbackStatus.textContent = '';
}

element('close-adjustment-feedback').addEventListener('click', () => closeAdjustmentFeedback(true));
function dismissFeedbackOutside(event: Event) {
  const target = event.target;
  if (feedback.hidden || !(target instanceof Node)) return;
  if (feedback.contains(target) || clipboardButton.contains(target)) return;
  closeAdjustmentFeedback();
}

document.addEventListener('pointerdown', dismissFeedbackOutside);
document.addEventListener('focusin', dismissFeedbackOutside);

function showSelectionFeedback() {
  if (!clipboardBaseline) return;
  if (view === 'images') {
    const changes = imageChanges(clipboardBaseline.images, imageEditor.getAdjustments());
    copyButton.disabled = !changes.length;
    showAdjustmentFeedback(changes);
  } else {
    const transfer = colorTransfer(clipboardBaseline.colors, edit());
    copyButton.disabled = !hasColorChanges(transfer);
    showColorFeedback(transfer);
  }
}

clipboardButton.addEventListener('click', () => {
  if (!feedback.hidden) {
    closeAdjustmentFeedback();
    return;
  }
  showSelectionFeedback();
  feedback.hidden = false;
  clipboardButton.setAttribute('aria-expanded', 'true');
});

copyButton.addEventListener('click', () => {
  if (!clipboardBaseline) return;
  if (view === 'images') {
    const before = clipboardBaseline.images;
    const after = imageEditor.getAdjustments();
    if (!imageChanges(before, after).length) return;
    clipboard = { before, after };
  } else {
    const colors = colorTransfer(clipboardBaseline.colors, edit());
    if (!hasColorChanges(colors)) return;
    clipboard = { colors };
  }
  refreshReset();
  showSelectionFeedback();
  feedback.dataset.action = 'copy';
  feedbackStatus.textContent = 'Copied changes';
});

function imageTransfer(transfer: ColorTransfer): ImageAdjustments {
  return {
    ...neutralImage, ...transfer.tone,
    hue: transfer.shared.h, saturation: transfer.shared.s * 100, value: transfer.shared.level * 100,
  };
}

function pasteColors(transfer: ColorTransfer, colorize?: ImageAdjustments) {
  if (frame || sliderCheckpoint) checkpoint();
  const before = wheelEdit(edit());
  const previousTone = adjustments;
  adjustments = {
    ...adjustments,
    brightness: clamp(adjustments.brightness + transfer.tone.brightness, controls.brightness.min, controls.brightness.max),
    contrast: clamp(adjustments.contrast + transfer.tone.contrast, controls.contrast.min, controls.contrast.max),
    exposure: clamp(adjustments.exposure + transfer.tone.exposure, controls.exposure.min, controls.exposure.max),
  };
  const anchor = wheelEdit(edit()).adjustments;
  const states = swatches.map(swatch => {
    const position = swatchState(swatch, before).position;
    const common = shiftWheel(position, transfer.shared);
    const override = transfer.overrides.get(swatch.id);
    const adjusted = override ? shiftWheel(common, override) : common;
    const color = colorize
      ? toRgb(imageColorPosition(toRgb(position, 'HSB'), colorize), 'HSL')
      : toRgb(adjusted, 'HSB');
    const after = colorize ? fromRgb(color, 'HSB') : adjusted;
    if (wheelDeltaChanges(wheelDelta(position, after)).length) {
      targets[swatch.id] = { color, anchor, position: after };
    }
    return { id: swatch.id, before: position, after };
  });
  const actual = splitWheelChanges(states, transfer.shared);
  linkedWheel = {
    h: hueDifference(0, linkedWheel.h + actual.shared.h),
    s: linkedWheel.s + actual.shared.s,
    level: linkedWheel.level + actual.shared.level,
  };
  render();
  checkpoint();
  const tone = toneDelta(previousTone, adjustments);
  if (colorize && (actual.overrides.size || wheelDeltaChanges(actual.shared).length)) {
    showAdjustmentFeedback(imageChanges(neutralImage, { ...colorize, ...tone }));
  } else {
    showColorFeedback({ ...actual, tone });
  }
}

pasteButton.addEventListener('click', () => {
  if (!clipboard) return;
  const copiedImage = 'colors' in clipboard
    ? { before: neutralImage, after: imageTransfer(clipboard.colors) }
    : clipboard;
  if (view === 'images') {
    const before = imageEditor.getAdjustments();
    const after = applyImageChanges(before, copiedImage.before, copiedImage.after);
    imageEditor.setDraft(after);
    const changes = imageChanges(before, after);
    copyButton.disabled = !clipboardBaseline || !imageChanges(clipboardBaseline.images, after).length;
    showAdjustmentFeedback(changes);
  } else if ('colors' in clipboard) {
    pasteColors(clipboard.colors);
  } else {
    const image = applyImageChanges(neutralImage, copiedImage.before, copiedImage.after);
    const shared = image.colorize ? neutralWheel : { h: image.hue, s: image.saturation / 100, level: image.value / 100 };
    pasteColors({ shared, overrides: new Map(), tone: image }, image.colorize ? image : undefined);
  }
  if (view === 'colors' && clipboardBaseline) copyButton.disabled = !hasColorChanges(colorTransfer(clipboardBaseline.colors, edit()));
  feedback.dataset.action = 'paste';
  feedbackStatus.textContent = 'Pasted changes';
});

window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !feedback.hidden && !editor.open) {
    closeAdjustmentFeedback(true);
    event.preventDefault();
    return;
  }
  if (event.altKey || !(event.metaKey || event.ctrlKey) || event.defaultPrevented) return;
  const focused = event.target;
  if (editor.open || !selectionLimit.hidden) return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  event.preventDefault();
  event.stopPropagation();
  closeAdjustmentFeedback();
  if (focused instanceof HTMLInputElement && focused.type === 'number') focused.blur();
  const redo = key === 'y' || event.shiftKey;
  finishValueDrag();
  if (view === 'images' && imageEditor.undoDraft(!redo)) return;
  if (drag) finishDrag();
  else if (frame || sliderCheckpoint) checkpoint();
  send({ type: redo ? 'redo' : 'undo', session });
}, { capture: true });

window.addEventListener('message', (event: MessageEvent<{ pluginMessage?: PluginMessage }>) => {
  const message = event.data?.pluginMessage;
  if (!message) return;
  if (message.type === 'image-data' || message.type === 'image-stored' || message.type === 'images-applied') {
    imageEditor.receive(message);
    return;
  }
  if (message.type === 'warning' && message.session === session) {
    if (selectionLimit.hidden) {
      notice.textContent = message.text;
      notice.hidden = false;
    } else {
      selectionLimitMessage.textContent = message.text;
      loadSelection.textContent = 'Retry';
      loadSelection.disabled = false;
    }
  }
  if (message.type !== 'selection' && message.type !== 'selection-limit') return;

  closeAdjustmentFeedback();
  clearPreviewRequest();
  clearSliderCheckpoint();
  if (editor.open) editor.close();
  colorDraft = undefined;
  finishDrag(false);
  finishValueDrag(false);
  stopWheelMotion();
  session = message.session;
  const selection = message.type === 'selection' ? message : undefined;
  selectionLimit.hidden = Boolean(selection);
  toolbar.hidden = viewStack.hidden = !selection;
  if (message.type === 'selection-limit') {
    selectionLimitMessage.textContent = `More than ${message.limit} layers selected.`;
    loadSelection.textContent = 'Load selection';
    loadSelection.disabled = false;
  }
  adjustments = selection?.edit?.adjustments ?? { ...neutral };
  targets = selection?.edit?.targets ?? {};
  linkedWheel = selection?.edit?.linkedWheel ?? neutralWheel;
  hasOriginals = selection?.hasOriginals ?? false;
  swatches = selection?.swatches ?? [];
  images = selection?.images ?? [];
  protectedCount = selection?.protectedCount ?? 0;
  imageEditor.select(session, images, selection?.imageEdit);
  const key = selection && JSON.stringify([selection.selectionKey, swatches.map(swatch => swatch.id).sort(), images.map(image => image.hash).sort()]);
  if (!key) clipboardBaseline = undefined;
  else if (clipboardBaseline?.key !== key) {
    clipboardBaseline = {
      key,
      colors: { ...edit(), adjustments: { ...adjustments }, targets: { ...targets } },
      images: imageEditor.getAdjustments(),
    };
  }
  const hasColorView = Boolean(swatches.length || protectedCount);
  showView(images.length && (!hasColorView || view === 'images') ? 'images' : 'colors');
  const activeIndex = swatches.findIndex(swatch => swatch.id === active);
  if (activeIndex < 0) active = swatches[0]?.id ?? '';
  palettePage = Math.floor(Math.max(0, activeIndex) / swatchesPerPage);
  empty.textContent = protectedCount ? 'No editable colors' : 'Select a layer with a color or image fill';
  setVisible(protectedRegion, protectedCount > 0);
  editProtected.checked = selection?.editProtected ?? false;
  editProtected.disabled = false;
  notice.hidden = true;
  fillPalette();
  render();
});

render();
send({ type: 'ready' });
