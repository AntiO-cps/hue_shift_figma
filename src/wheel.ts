import { clamp, fromRgb, shiftHsl, toHex, toRgb, wrapHue, type HueColor } from './color.ts';
import { previewColor, type Edit, type Swatch } from './protocol.ts';

export type WheelMode = 'saturation' | 'brightness';
type Point = { x: number; y: number };

export function wheelEdit(edit: Edit): Edit {
  return { ...edit, adjustments: { ...edit.adjustments, brightness: 0, contrast: 0, exposure: 0 } };
}

export function swatchState({ id, color: original }: Swatch, edit: Edit) {
  const color = previewColor(original, id, edit);
  const position = fromRgb(color, 'HSB');
  const target = edit.targets[id];

  if (target?.position && !position.s) {
    const remembered = shiftHsl(
      target.position,
      edit.adjustments.hue - target.anchor.hue,
      edit.adjustments.saturation - target.anchor.saturation,
    );
    position.h = remembered.h;
    if (!position.level) position.s = remembered.s;
  }
  return { color, position };
}

export function wheelColors(position: HueColor, mode: WheelMode) {
  const saturation = mode === 'saturation' ? 1 : position.s;
  const level = mode === 'saturation' ? position.level : 1;
  return {
    center: toHex(toRgb({ h: 0, s: 0, level: mode === 'saturation' ? level : 0 }, 'HSB')),
    rim: [0, 60, 120, 180, 240, 300, 360].map(h => toHex(toRgb({ h, s: saturation, level }, 'HSB'))),
  };
}

export function project(position: HueColor, mode: WheelMode): Point {
  const angle = position.h * Math.PI / 180;
  const radius = mode === 'saturation' ? position.s : position.level;
  return {
    x: (1 + Math.sin(angle) * radius) / 2,
    y: (1 - Math.cos(angle) * radius) / 2,
  };
}

export function unproject({ x, y }: Point, from: HueColor, mode: WheelMode): HueColor {
  const dx = (x - 0.5) * 2;
  const dy = (0.5 - y) * 2;
  const radius = clamp(Math.hypot(dx, dy));
  const h = radius ? wrapHue(Math.atan2(dx, dy) * 180 / Math.PI) : from.h;
  return mode === 'saturation' ? { ...from, h, s: radius } : { ...from, h, level: radius };
}

export function moveLinked(
  source: HueColor, destination: HueColor, follower: HueColor, mode: WheelMode,
): HueColor {
  return {
    h: wrapHue(follower.h + destination.h - source.h),
    s: mode === 'saturation' ? clamp(follower.s + destination.s - source.s) : follower.s,
    level: mode === 'brightness' ? clamp(follower.level + destination.level - source.level) : follower.level,
  };
}
