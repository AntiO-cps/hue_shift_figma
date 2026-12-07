import { hueDifference, type Adjustments, type HueColor } from './color.ts';
import type { ImageAdjustments } from './image-color.ts';

export type AdjustmentChange = { label: string; value: string };
type Tone = Pick<Adjustments, 'brightness' | 'contrast' | 'exposure'>;

function signedChanges(entries: [label: string, delta: number, unit: string][]): AdjustmentChange[] {
  return entries.flatMap(([label, delta, unit]) => {
    const value = Number(delta.toFixed(2));
    return value ? [{ label, value: `${value > 0 ? '+' : ''}${value}${unit}` }] : [];
  });
}

export function wheelChanges(before: HueColor, after: HueColor): AdjustmentChange[] {
  return signedChanges([
    ['Hue', hueDifference(before.h, after.h), '°'],
    ['Saturation', (after.s - before.s) * 100, '%'],
    ['Value', (after.level - before.level) * 100, '%'],
  ]);
}

export function toneChanges(before: Tone, after: Tone): AdjustmentChange[] {
  return signedChanges([
    ['Brightness', after.brightness - before.brightness, '%'],
    ['Contrast', after.contrast - before.contrast, '%'],
    ['Exposure', after.exposure - before.exposure, ' EV'],
  ]);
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
