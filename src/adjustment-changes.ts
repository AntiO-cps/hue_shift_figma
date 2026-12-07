import { clamp, hueDifference, wrapHue, type Adjustments, type HueColor } from './color.ts';
import type { ImageAdjustments } from './image-color.ts';

export type AdjustmentChange = { label: string; value: string };
export type Tone = Pick<Adjustments, 'brightness' | 'contrast' | 'exposure'>;
export const neutralWheel: HueColor = { h: 0, s: 0, level: 0 };

export function wheelDelta(before: HueColor, after: HueColor): HueColor {
  return { h: hueDifference(before.h, after.h), s: after.s - before.s, level: after.level - before.level };
}

export function shiftWheel(position: HueColor, delta: HueColor): HueColor {
  return {
    h: delta.h ? wrapHue(position.h + delta.h) : position.h,
    s: clamp(position.s + delta.s),
    level: clamp(position.level + delta.level),
  };
}

function signedChanges(entries: [label: string, delta: number, unit: string][]): AdjustmentChange[] {
  return entries.flatMap(([label, delta, unit]) => {
    const value = Number(delta.toFixed(2));
    return value ? [{ label, value: `${value > 0 ? '+' : ''}${value}${unit}` }] : [];
  });
}

export function wheelChanges(before: HueColor, after: HueColor): AdjustmentChange[] {
  return wheelDeltaChanges(wheelDelta(before, after));
}

export function wheelDeltaChanges({ h, s, level }: HueColor): AdjustmentChange[] {
  return signedChanges([
    ['Hue', h, '°'],
    ['Saturation', s * 100, '%'],
    ['Value', level * 100, '%'],
  ]);
}

export function splitWheelChanges(
  states: { id: string; before: HueColor; after: HueColor }[], linked: HueColor,
) {
  const shared = states.length === 1 ? wheelDelta(states[0].before, states[0].after) : { ...linked };
  const deltas = states.map(({ before, after }) => wheelDelta(before, after));
  for (const key of ['h', 's', 'level'] as const) {
    if (!deltas.some(delta => Math.abs(delta[key]) > 0.000001)) shared[key] = 0;
  }
  const overrides = new Map<string, HueColor>();
  for (const { id, before, after } of states) {
    const remainder = wheelDelta(shiftWheel(before, shared), after);
    if (wheelDeltaChanges(remainder).length) overrides.set(id, remainder);
  }
  return { shared, overrides };
}

export function toneDelta(before: Tone, after: Tone): Tone {
  return {
    brightness: after.brightness - before.brightness,
    contrast: after.contrast - before.contrast,
    exposure: after.exposure - before.exposure,
  };
}

export function toneChanges(before: Tone, after: Tone): AdjustmentChange[] {
  const delta = toneDelta(before, after);
  return signedChanges([
    ['Brightness', delta.brightness, '%'],
    ['Contrast', delta.contrast, '%'],
    ['Exposure', delta.exposure, ' EV'],
  ]);
}

export function applyImageChanges(current: ImageAdjustments, before: ImageAdjustments, after: ImageAdjustments): ImageAdjustments {
  const switched = before.colorize !== after.colorize;
  const colorize = switched ? after.colorize : current.colorize;
  const hueDelta = before.colorize && after.colorize ? hueDifference(before.hue, after.hue) : after.hue - before.hue;
  const hue = switched ? after.hue : current.hue + hueDelta;
  return {
    colorize,
    hue: colorize ? (hue === 360 ? 360 : wrapHue(hue)) : clamp(hue, -180, 180),
    saturation: clamp(switched ? after.saturation : current.saturation + after.saturation - before.saturation, colorize ? 0 : -100, 100),
    value: clamp(current.value + after.value - before.value, -100, 100),
    brightness: clamp(current.brightness + after.brightness - before.brightness, -100, 100),
    contrast: clamp(current.contrast + after.contrast - before.contrast, -100, 100),
    exposure: clamp(current.exposure + after.exposure - before.exposure, -3, 3),
  };
}

export function imageChanges(before: ImageAdjustments, after: ImageAdjustments): AdjustmentChange[] {
  const colorizeChanged = before.colorize !== after.colorize;
  const color = colorizeChanged && after.colorize
    ? [
        { label: 'Hue', value: `${Number(after.hue.toFixed(2))}°` },
        { label: 'Saturation', value: `${Number(after.saturation.toFixed(2))}%` },
      ]
    : signedChanges([
        ['Hue', after.colorize ? hueDifference(before.hue, after.hue) : after.hue - before.hue, '°'],
        ['Saturation', after.saturation - before.saturation, '%'],
      ]);
  return [
    ...color,
    ...signedChanges([['Value', after.value - before.value, '%']]),
    ...toneChanges(before, after),
    ...(colorizeChanged ? [{ label: 'Colorize', value: after.colorize ? 'On' : 'Off' }] : []),
  ];
}
