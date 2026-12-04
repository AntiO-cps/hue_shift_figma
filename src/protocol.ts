import { adjustColor, type Adjustments, type Color } from './color.ts';

export type Swatch = { id: string; color: Color; count: number };
export type Target = { color: Color; anchor: Adjustments };
export type Edit = { adjustments: Adjustments; targets: Record<string, Target> };

export type UIMessage =
  | { type: 'ready' }
  | { type: 'preview' | 'apply'; session: number; edit: Edit }
  | { type: 'reset'; session: number };

export type PluginMessage =
  | { type: 'selection'; session: number; layers: number; swatches: Swatch[]; protectedCount: number }
  | { type: 'warning'; session: number; text: string };

export function previewColor(color: Color, id: string, edit: Edit): Color {
  const target = edit.targets[id];
  return adjustColor(target?.color ?? color, edit.adjustments, target?.anchor);
}
