import { adjustColor, fromRgb, neutral, shiftHsl, toRgb, type Color } from './color.ts';

export type ImageAdjustments = {
  hue: number;
  saturation: number;
  value: number;
  brightness: number;
  contrast: number;
  exposure: number;
  colorize: boolean;
};

export const neutralImage: ImageAdjustments = {
  hue: 0, saturation: 0, value: 0, brightness: 0, contrast: 0, exposure: 0, colorize: false,
};

export function sameImageEdit(a: ImageAdjustments, b: ImageAdjustments) {
  return (Object.keys(neutralImage) as (keyof ImageAdjustments)[]).every(key => a[key] === b[key]);
}

export function imageHasChanges(edit: ImageAdjustments): boolean {
  return Object.values(edit).some(Boolean);
}

export function imageColorPosition(color: Color, { hue, saturation, value, colorize }: ImageAdjustments) {
  if (!colorize) return shiftHsl(fromRgb(color, 'HSB'), hue, saturation, value);
  const level = color.r * 0.2126 + color.g * 0.7152 + color.b * 0.0722;
  return shiftHsl({ h: hue, s: saturation / 100, level }, 0, 0, value);
}

export function rasterTransform(edit: ImageAdjustments) {
  const { hue, saturation, value, brightness, contrast, exposure, colorize } = edit;
  const tone = { ...neutral, brightness, contrast, exposure };
  const curve = Float32Array.from({ length: 256 }, (_, index) => {
    const channel = index / 255;
    return adjustColor({ r: channel, g: channel, b: channel }, tone).r * 255;
  });
  const hasColorEdit = Boolean(colorize || hue || saturation || value);
  function toned(channel: number) {
    const index = channel * 255;
    const lower = Math.floor(index);
    return curve[lower] + (curve[Math.min(255, lower + 1)] - curve[lower]) * (index - lower);
  }

  return (source: Uint8ClampedArray, output: Uint8ClampedArray) => {
    for (let i = 0; i < source.length; i += 4) {
      output[i + 3] = source[i + 3];
      if (!hasColorEdit) {
        output[i] = curve[source[i]];
        output[i + 1] = curve[source[i + 1]];
        output[i + 2] = curve[source[i + 2]];
        continue;
      }
      const color = { r: source[i] / 255, g: source[i + 1] / 255, b: source[i + 2] / 255 };
      const edited = toRgb(imageColorPosition(color, edit), colorize ? 'HSL' : 'HSB');
      output[i] = toned(edited.r);
      output[i + 1] = toned(edited.g);
      output[i + 2] = toned(edited.b);
    }
  };
}

function gifHasMultipleFrames(bytes: Uint8Array) {
  const paletteSize = (flags: number) => flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0;
  let offset = 13 + paletteSize(bytes[10]);
  let images = 0;
  while (offset < bytes.length) {
    const marker = bytes[offset++];
    if (marker === 0x2c) {
      if (++images > 1) return true;
      offset += 10 + paletteSize(bytes[offset + 8]);
    } else if (marker === 0x21) {
      offset++;
    } else {
      break;
    }
    while (offset < bytes.length) {
      const size = bytes[offset++];
      if (!size) break;
      offset += size;
    }
  }
  return false;
}

export function isAnimatedImage(bytes: Uint8Array): boolean {
  const header = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));
  if (header(0, 3) === 'GIF') return gifHasMultipleFrames(bytes);
  if (header(0, 4) === 'RIFF' && header(8, 8) === 'WEBPVP8X') return Boolean(bytes[20] & 2);
  if (bytes.length < 8 || header(1, 3) !== 'PNG') return false;

  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 8; i + 12 <= bytes.length;) {
    const type = header(i + 4, 4);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    i += 12 + data.getUint32(i);
  }
  return false;
}
