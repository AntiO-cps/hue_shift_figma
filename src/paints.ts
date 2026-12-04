import { sameColor, toHex, type Color } from './color.ts';

export function mapPaintColors(
  paints: readonly Paint[],
  map: (color: Color, alias?: VariableAlias) => Color,
  unbind?: (paint: SolidPaint) => SolidPaint,
): readonly Paint[] {
  let changed = false;
  const result = paints.map(paint => {
    if (paint.visible === false) return paint;
    if (paint.type === 'SOLID') {
      const alias = paint.boundVariables?.color;
      const color = map(paint.color, alias);
      if (sameColor(paint.color, color)) return paint;
      changed = true;
      const source = unbind && alias ? unbind(paint) : paint;
      return { ...source, color: { ...source.color, ...color } };
    }

    if (!('gradientStops' in paint)) return paint;
    let changedStop = false;
    const gradientStops = paint.gradientStops.map(stop => {
      const color = map(stop.color, stop.boundVariables?.color);
      if (sameColor(stop.color, color)) return stop;
      changed = changedStop = true;
      const { boundVariables, ...localStop } = stop;
      const source = unbind && boundVariables?.color ? localStop : stop;
      return { ...source, color: { ...source.color, ...color } };
    });
    return changedStop ? { ...paint, gradientStops } : paint;
  });
  return changed ? result : paints;
}

export const swatchId = toHex;

export type ImageReplacement = { hash: string; scale: number };

export function replaceImageHashes(
  paints: readonly Paint[], replacements: ReadonlyMap<string, ImageReplacement>,
  sourceFor: (index: number, hash: string) => string | undefined,
): readonly Paint[] {
  let changed = false;
  const result = paints.map((paint, index) => {
    if (paint.type !== 'IMAGE' || !paint.imageHash || paint.visible === false) return paint;
    const source = sourceFor(index, paint.imageHash);
    const replacement = source ? replacements.get(source) : undefined;
    if (!replacement || replacement.hash === paint.imageHash) return paint;
    changed = true;
    const next = { ...paint, imageHash: replacement.hash };
    return paint.scaleMode === 'TILE' && replacement.scale !== 1
      ? { ...next, scalingFactor: (paint.scalingFactor ?? 1) / replacement.scale }
      : next;
  });
  return changed ? result : paints;
}
