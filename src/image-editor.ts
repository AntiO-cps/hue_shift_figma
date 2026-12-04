import { controls, wrapHue } from './color.ts';
import { imageHasChanges, isAnimatedImage, neutralImage, rasterTransform, type ImageAdjustments } from './image-color.ts';
import type { ImageMessage, ImageSource, UIMessage } from './protocol.ts';

type NumericSetting = Exclude<keyof ImageAdjustments, 'colorize'>;
type Fields = { label: string; min: number; max: number; step: number; unit: string };
type Control = { row: HTMLElement; setValue(value: number): void };
type BuildControl = (id: string, fields: Fields, update: (value: number) => void, reset: () => void) => Control;

const fields: Record<NumericSetting, Fields> = {
  hue: controls.hue,
  saturation: controls.saturation,
  value: { ...controls.lightness, label: 'Value' },
  brightness: controls.brightness,
  contrast: controls.contrast,
  exposure: controls.exposure,
};

const nextFrame = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function decode(bytes: Uint8Array) {
  if (isAnimatedImage(bytes)) throw new Error('Animated images are skipped.');
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
  if (bitmap.width <= 4096 && bitmap.height <= 4096) return bitmap;
  bitmap.close();
  throw new Error('This image exceeds Figma’s 4096 px limit.');
}

async function exportImage(bitmap: ImageBitmap, edit: ImageAdjustments, isCurrent: () => boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  const apply = rasterTransform(edit);

  try {
    for (let y = 0; y < canvas.height; y += 64) {
      if (!isCurrent()) return null;
      const block = context.getImageData(0, y, canvas.width, Math.min(64, canvas.height - y));
      apply(block.data, block.data);
      context.putImageData(block, 0, y);
      if (y + 64 < canvas.height) await nextFrame();
    }
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export function mountImageEditor(
  panel: HTMLElement, send: (message: UIMessage) => void, makeControl: BuildControl, onState: () => void,
) {
  const sourceList = panel.querySelector<HTMLSelectElement>('#image-sources')!;
  const canvas = panel.querySelector<HTMLCanvasElement>('#image-preview')!;
  const status = panel.querySelector<HTMLElement>('#image-status')!;
  const message = panel.querySelector('#image-message')!;
  const colorize = panel.querySelector<HTMLInputElement>('#image-colorize')!;
  const apply = panel.querySelector<HTMLButtonElement>('#apply-images')!;
  const colorFields = panel.querySelector<HTMLFieldSetElement>('#image-color-controls')!;
  const toneFields = panel.querySelector<HTMLFieldSetElement>('#image-tone-controls')!;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  const requests = new Map<number, (response?: ImageMessage) => void>();

  let session = 0;
  let request = 0;
  let job = 0;
  let sources: ImageSource[] = [];
  let draft = { ...neutralImage };
  let previousHue = 0;
  let previousSaturation = 0;
  let sourcePixels: ImageData | undefined;
  let outputPixels: ImageData | undefined;
  let generation = 0;
  let frame = 0;
  let busy = false;
  let omitted = 0;
  let visible = false;
  let retainMessage = false;

  function updateUI() {
    colorize.checked = draft.colorize;
    colorize.disabled = !sources.length || busy;
    sourceList.disabled = busy;
    colorFields.disabled = toneFields.disabled = !sources.length || busy;
    apply.disabled = !sources.length || busy || !imageHasChanges(draft);
    apply.textContent = busy ? 'Applying…' : 'Apply';
    onState();
  }

  function renderControls() {
    colorFields.querySelectorAll('.control').forEach(row => row.remove());
    toneFields.querySelectorAll('.control').forEach(row => row.remove());
    for (const key of Object.keys(fields) as NumericSetting[]) {
      const field = fields[key];
      const min = draft.colorize && (key === 'hue' || key === 'saturation') ? 0 : field.min;
      const max = draft.colorize && key === 'hue' ? 360 : field.max;
      const control = makeControl(`image-${key}`, { ...field, min, max }, value => {
        draft[key] = value;
        control.setValue(value);
        updateUI();
        queuePreview();
      }, () => {
        draft[key] = draft.colorize && key === 'saturation' ? 25 : 0;
        control.setValue(draft[key]);
        updateUI();
        queuePreview();
      });
      control.setValue(draft[key]);
      (key === 'hue' || key === 'saturation' || key === 'value' ? colorFields : toneFields).append(control.row);
    }
  }

  function queuePreview() {
    if (!sourcePixels || !outputPixels || frame || !visible) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!sourcePixels || !outputPixels) return;
      rasterTransform(draft)(sourcePixels.data, outputPixels.data);
      context.putImageData(outputPixels, 0, 0);
    });
  }

  function ask(data:
    | Omit<Extract<UIMessage, { type: 'load-image' }>, 'request'>
    | Omit<Extract<UIMessage, { type: 'store-image' }>, 'request'>,
  ) {
    const id = ++request;
    return new Promise<ImageMessage | undefined>(resolve => {
      requests.set(id, resolve);
      send({ ...data, request: id });
    });
  }

  async function imageBytes(current: number, hash: string) {
    const result = await ask({ type: 'load-image', session: current, hash });
    return result?.type === 'image-data' ? result.bytes : null;
  }

  async function showPreview() {
    const hash = sourceList.value;
    const current = ++generation;
    sourcePixels = outputPixels = undefined;
    canvas.hidden = true;
    status.textContent = hash ? 'Loading image…' : 'No editable images';
    status.hidden = false;
    if (!hash || !visible) return;
    try {
      const bytes = await imageBytes(session, hash);
      if (current !== generation) return;
      if (!bytes) throw new Error('Image unavailable.');
      const bitmap = await decode(bytes);
      try {
        if (current !== generation) return;
        const scale = Math.min(1, 600 / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        sourcePixels = context.getImageData(0, 0, canvas.width, canvas.height);
        outputPixels = context.createImageData(canvas.width, canvas.height);
      } finally {
        bitmap.close();
      }
      canvas.hidden = false;
      status.hidden = true;
      queuePreview();
    } catch (error) {
      if (current === generation) status.textContent = error instanceof Error ? error.message : 'Image unavailable.';
    }
  }

  function resetDraft() {
    draft = { ...neutralImage };
    previousHue = previousSaturation = 0;
    renderControls();
    queuePreview();
    updateUI();
  }

  colorize.addEventListener('change', () => {
    if (colorize.checked) {
      previousHue = draft.hue;
      previousSaturation = draft.saturation;
      draft.hue = wrapHue(draft.hue);
      draft.saturation = draft.saturation > 0 ? draft.saturation : 25;
    } else {
      draft.hue = previousHue;
      draft.saturation = previousSaturation;
    }
    draft.colorize = colorize.checked;
    renderControls();
    queuePreview();
    updateUI();
  });
  sourceList.addEventListener('change', () => { void showPreview(); });

  apply.addEventListener('click', async () => {
    const current = session;
    const edit = { ...draft };
    const images = [...sources];
    const currentJob = ++job;
    const stillCurrent = () => session === current && job === currentJob;
    let stored = 0;
    omitted = 0;
    busy = true;
    updateUI();

    for (const [index, source] of images.entries()) {
      if (!stillCurrent()) return;
      message.textContent = `Processing ${index + 1} of ${images.length}…`;
      try {
        const bytes = await imageBytes(current, source.hash);
        if (!stillCurrent()) return;
        if (!bytes) throw new Error('Image unavailable.');
        const bitmap = await decode(bytes);
        let edited: Uint8Array | null;
        try {
          edited = await exportImage(bitmap, edit, stillCurrent);
        } finally {
          bitmap.close();
        }
        if (!stillCurrent()) return;
        if (!edited) throw new Error('Image encoding failed.');
        const result = await ask({
          type: 'store-image', session: current, job: currentJob, hash: source.hash, bytes: edited,
        });
        if (!stillCurrent()) return;
        if (result?.type === 'image-stored' && result.ok) stored++;
        else omitted++;
      } catch {
        if (!stillCurrent()) return;
        omitted++;
      }
    }
    if (stored) {
      send({ type: 'apply-images', session: current, job: currentJob });
    } else {
      busy = false;
      message.textContent = 'No images could be processed.';
      updateUI();
    }
  });

  renderControls();
  return {
    hasDraft: () => imageHasChanges(draft),
    isBusy: () => busy,
    resetDraft,
    show(value: boolean) {
      if (visible === value) return;
      visible = value;
      if (visible) void showPreview();
    },
    select(next: number, images: ImageSource[]) {
      generation++;
      for (const resolve of requests.values()) resolve();
      requests.clear();
      cancelAnimationFrame(frame);
      frame = 0;
      sourcePixels = outputPixels = undefined;
      session = next;
      sources = images;
      busy = false;
      if (!retainMessage) message.textContent = '';
      retainMessage = false;
      sourceList.replaceChildren(...images.map((image, index) =>
        new Option(image.name || `Image ${index + 1}`, image.hash)));
      sourceList.hidden = images.length < 2;
      resetDraft();
      if (visible) void showPreview();
    },
    receive(result: ImageMessage) {
      if (result.session !== session) return;
      if (result.type !== 'images-applied') {
        requests.get(result.request)?.(result);
        requests.delete(result.request);
        return;
      }
      busy = false;
      retainMessage = Boolean(result.updated);
      const skipped = result.skipped + omitted;
      message.textContent = result.updated
        ? `Applied to ${result.updated} ${result.updated === 1 ? 'layer' : 'layers'}.${skipped ? ' Some images were skipped.' : ''}`
        : 'No image fills were changed.';
      updateUI();
    },
  };
}
