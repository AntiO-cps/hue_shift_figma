import { sameColor, toHex, type Color } from './color.ts';

export function mapPaintColors(
  paints: readonly Paint[],
  map: (color: Color, linked: boolean) => Color,
  usesStyle = false,
): readonly Paint[] {
  let changed = false;
  const result = paints.map(paint => {
    if (paint.visible === false) return paint;
    if (paint.type === 'SOLID') {
      const color = map(paint.color, usesStyle || Boolean(paint.boundVariables?.color));
      if (sameColor(paint.color, color)) return paint;
      changed = true;
      return { ...paint, color: { ...paint.color, ...color } };
    }

    if (!('gradientStops' in paint)) return paint;
    let changedStop = false;
    const gradientStops = paint.gradientStops.map(stop => {
      const color = map(stop.color, usesStyle || Boolean(stop.boundVariables?.color));
      if (sameColor(stop.color, color)) return stop;
      changed = changedStop = true;
      return { ...stop, color: { ...stop.color, ...color } };
    });
    return changedStop ? { ...paint, gradientStops } : paint;
  });
  return changed ? result : paints;
}

export const swatchId = toHex;

export function replaceImageHashes(paints: readonly Paint[], replacements: ReadonlyMap<string, string>): readonly Paint[] {
  let changed = false;
  const result = paints.map(paint => {
    if (paint.type !== 'IMAGE' || !paint.imageHash || paint.visible === false) return paint;
    const imageHash = replacements.get(paint.imageHash);
    if (!imageHash || imageHash === paint.imageHash) return paint;
    changed = true;
    return { ...paint, imageHash };
  });
  return changed ? result : paints;
}
