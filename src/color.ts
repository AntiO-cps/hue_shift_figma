export type Color = { r: number; g: number; b: number };
export type HueColor = { h: number; s: number; level: number };
export type Adjustment = 'hue' | 'saturation' | 'lightness' | 'brightness' | 'contrast' | 'exposure';
export type Adjustments = Record<Adjustment, number>;
export type ColorFormat = 'HEX' | 'HSB' | 'RGB' | 'HSL';

export const colorChannelMax = {
  HSB: [360, 100, 100],
  HSL: [360, 100, 100],
  RGB: [255, 255, 255],
} as const;

export const controls = {
  hue: { min: -180, max: 180, step: 1, unit: '°', label: 'Hue' },
  saturation: { min: -100, max: 100, step: 1, unit: '%', label: 'Saturation' },
  lightness: { min: -100, max: 100, step: 1, unit: '%', label: 'Lightness' },
  brightness: { min: -100, max: 100, step: 1, unit: '%', label: 'Brightness' },
  contrast: { min: -100, max: 100, step: 1, unit: '%', label: 'Contrast' },
  exposure: { min: -3, max: 3, step: 0.1, unit: 'EV', label: 'Exposure' },
} satisfies Record<Adjustment, { min: number; max: number; step: number; unit: string; label: string }>;

export const neutral: Adjustments = {
  hue: 0, saturation: 0, lightness: 0, brightness: 0, contrast: 0, exposure: 0,
};

export function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

export function wrapHue(value: number): number {
  return ((value % 360) + 360) % 360;
}

export function hueDifference(from: number, to: number): number {
  return wrapHue(to - from + 180) - 180;
}

export function sameColor(a: Color, b: Color): boolean {
  return Math.abs(a.r - b.r) < 0.000001 &&
    Math.abs(a.g - b.g) < 0.000001 &&
    Math.abs(a.b - b.b) < 0.000001;
}

export function fromRgb({ r, g, b }: Color, space: 'HSB' | 'HSL'): HueColor {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const level = space === 'HSB' ? max : (max + min) / 2;
  if (!chroma) return { h: 0, s: 0, level };

  let sector = (r - g) / chroma + 4;
  if (max === r) sector = (g - b) / chroma;
  else if (max === g) sector = (b - r) / chroma + 2;

  return {
    h: wrapHue(sector * 60),
    s: clamp(chroma / (space === 'HSB' ? level : 1 - Math.abs(2 * level - 1))),
    level,
  };
}

export function toRgb({ h, s, level }: HueColor, space: 'HSB' | 'HSL'): Color {
  const sector = wrapHue(h) / 60;
  const chroma = s * (space === 'HSB' ? level : 1 - Math.abs(2 * level - 1));
  const offset = level - chroma * (space === 'HSB' ? 1 : 0.5);
  const second = chroma * (1 - Math.abs(sector % 2 - 1));
  const [r, g, b] = [
    [chroma, second, 0], [second, chroma, 0], [0, chroma, second],
    [0, second, chroma], [second, 0, chroma], [chroma, 0, second],
  ][Math.floor(sector)];
  return { r: clamp(r + offset), g: clamp(g + offset), b: clamp(b + offset) };
}

function scaleTowardLimit(channel: number, amount: number): number {
  const ratio = clamp(amount, -100, 100) / 100;
  return ratio < 0 ? channel * (1 + ratio) : channel + (1 - channel) * ratio;
}

export function shiftHsl(color: HueColor, hue: number, saturation: number, lightness = 0): HueColor {
  return {
    h: wrapHue(color.h + hue),
    s: scaleTowardLimit(color.s, saturation),
    level: scaleTowardLimit(color.level, lightness),
  };
}

function expose(channel: number, stops: number): number {
  if (!stops) return channel;
  const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  const result = linear * 2 ** stops;
  return result <= 0.0031308 ? result * 12.92 : 1.055 * result ** (1 / 2.4) - 0.055;
}

export function adjustColor(
  color: Color,
  adjustment: Adjustments,
  anchor: Adjustments = neutral,
  hsbPosition?: HueColor,
): Color {
  const hue = adjustment.hue - anchor.hue;
  const saturation = adjustment.saturation - anchor.saturation;
  const lightness = adjustment.lightness - anchor.lightness;
  const brightness = (adjustment.brightness - anchor.brightness) / 100;
  const contrast = (adjustment.contrast - anchor.contrast) / 100;
  const exposure = adjustment.exposure - anchor.exposure;

  let result = color;
  if (hue || saturation || lightness) {
    const hsl = fromRgb(color, 'HSL');
    if (hsbPosition && !hsl.s) {
      hsl.h = hsbPosition.h;
      if (!hsl.level) hsl.s = hsbPosition.s;
    }
    result = toRgb(shiftHsl(hsl, hue, saturation, lightness), 'HSL');
  }

  if (!(brightness || contrast || exposure)) return result;
  const contrastFactor = contrast <= 0 ? Math.max(0, 1 + contrast) : 1 + contrast * 2;
  const tone = (channel: number) => clamp((expose(channel, exposure) + brightness - 0.5) * contrastFactor + 0.5);
  return { r: tone(result.r), g: tone(result.g), b: tone(result.b) };
}

export function toHex({ r, g, b }: Color): string {
  return '#' + [r, g, b].map(channel => Math.round(clamp(channel) * 255)
    .toString(16).padStart(2, '0')).join('').toUpperCase();
}

export function parseHex(input: string): Color | null {
  let hex = input.trim().replace(/^#/, '');
  if (/^[a-f\d]{3}$/i.test(hex)) hex = Array.from(hex, digit => digit + digit).join('');
  if (!/^[a-f\d]{6}$/i.test(hex)) return null;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16) / 255,
    g: Number.parseInt(hex.slice(2, 4), 16) / 255,
    b: Number.parseInt(hex.slice(4, 6), 16) / 255,
  };
}

export function formatColor(color: Color, format: ColorFormat): string[] {
  if (format === 'HEX') return [toHex(color)];
  if (format === 'RGB') return [color.r, color.g, color.b].map(value => (+(value * 255).toFixed(2)).toString());
  const { h, s, level } = fromRgb(color, format);
  return [h, s * 100, level * 100].map(value => (+value.toFixed(2)).toString());
}

export function parseColor(values: string[], format: ColorFormat): Color | null {
  if (format === 'HEX') return parseHex(values[0] ?? '');
  if (values.length !== 3 || values.some(value => !value.trim())) return null;
  const max = colorChannelMax[format];
  const numbers = values.map(Number);
  if (numbers.some((value, index) => !Number.isFinite(value) || value < 0 || value > max[index])) return null;
  const [first, second, third] = numbers;
  if (format === 'RGB') return { r: first / 255, g: second / 255, b: third / 255 };
  return toRgb({ h: first, s: second / 100, level: third / 100 }, format);
}
