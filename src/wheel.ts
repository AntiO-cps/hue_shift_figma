import { clamp, fromRgb, shiftHsl, wrapHue, type HueColor } from './color.ts';
import { previewColor, type Edit, type Swatch } from './protocol.ts';

export type WheelMode = 'wheel' | 'saturation' | 'lightness';
type Point = { x: number; y: number };

export function swatchPosition(swatch: Swatch, edit: Edit): HueColor {
  const { id, color } = swatch;
  const result = fromRgb(previewColor(color, id, edit), 'HSL');
  const target = edit.targets[id];
  if (!target?.position || result.s) return result;

  const position = shiftHsl(
    target.position,
    edit.adjustments.hue - target.anchor.hue,
    edit.adjustments.saturation - target.anchor.saturation,
  );
  result.h = position.h;
  if (result.level === 0 || result.level === 1) result.s = position.s;
  return result;
}

export function project(position: HueColor, mode: WheelMode): Point {
  if (mode === 'wheel') {
    const angle = position.h * Math.PI / 180;
    return {
      x: (1 + Math.sin(angle) * position.s) / 2,
      y: (1 - Math.cos(angle) * position.s) / 2,
    };
  }
  return { x: position.h / 360, y: 1 - (mode === 'saturation' ? position.s : position.level) };
}

export function unproject({ x, y }: Point, from: HueColor, mode: WheelMode): HueColor {
  if (mode === 'wheel') {
    const dx = (x - 0.5) * 2;
    const dy = (0.5 - y) * 2;
    const s = clamp(Math.hypot(dx, dy));
    return {
      ...from,
      h: s ? wrapHue(Math.atan2(dx, dy) * 180 / Math.PI) : from.h,
      s,
    };
  }
  const h = clamp(x, 0, 359.99 / 360) * 360;
  return mode === 'saturation' ? { ...from, h, s: clamp(1 - y) } : { ...from, h, level: clamp(1 - y) };
}

export function moveLinked(
  source: HueColor, destination: HueColor, follower: HueColor, mode: WheelMode,
): HueColor {
  return {
    h: wrapHue(follower.h + destination.h - source.h),
    s: clamp(follower.s + (mode === 'lightness' ? 0 : destination.s - source.s)),
    level: follower.level,
  };
}
