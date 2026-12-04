import { adjustColor, type Adjustments, type Color, type HueColor } from './color.ts';

export type Swatch = { id: string; color: Color; count: number };
export type Target = {
  color: Color;
  anchor: Adjustments;
  position?: HueColor; // HSB coordinates preserve the wheel position of achromatic colors.
};
export type Edit = { adjustments: Adjustments; targets: Record<string, Target> };

export type UIMessage =
  | { type: 'ready' }
  | { type: 'preview' | 'checkpoint'; session: number; edit: Edit }
  | { type: 'reset'; session: number }
  | { type: 'undo' | 'redo'; session: number };

export type PluginMessage =
  | { type: 'selection'; session: number; swatches: Swatch[]; protectedCount: number; hasOriginals: boolean }
  | { type: 'edit'; session: number; edit?: Edit; hasOriginals: boolean }
  | { type: 'warning'; session: number; text: string };

export function previewColor(color: Color, id: string, edit: Edit): Color {
  const target = edit.targets[id];
  return adjustColor(target?.color ?? color, edit.adjustments, target?.anchor, target?.position);
}
