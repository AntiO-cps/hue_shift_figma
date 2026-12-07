import { adjustColor, type Adjustments, type Color, type HueColor } from './color.ts';
import type { ImageAdjustments } from './image-color.ts';

export type Swatch = { id: string; color: Color; count: number };
export type Target = {
  color: Color;
  anchor: Adjustments;
  position?: HueColor; // HSB coordinates preserve the wheel position of achromatic colors.
};
export type Edit = { adjustments: Adjustments; targets: Record<string, Target>; linkedWheel?: HueColor };
export type ImageSource = { hash: string; name: string; count: number; paintIds: string[] };
export type ImageEditState = { applied: ImageAdjustments; draft?: ImageAdjustments };
export type ImageMessage =
  | { type: 'image-data'; session: number; request: number; bytes: Uint8Array | null }
  | { type: 'image-stored'; session: number; request: number; ok: boolean }
  | { type: 'images-applied'; session: number; updated: number; skipped: number };

export type UIMessage =
  | { type: 'ready' }
  | { type: 'load-selection'; session: number }
  | { type: 'load-image'; session: number; request: number; hash: string }
  | { type: 'store-image'; session: number; job: number; request: number; hash: string; bytes: Uint8Array; scale?: number }
  | { type: 'preview-images'; session: number; job: number }
  | { type: 'apply-images'; session: number; job: number; edit: ImageAdjustments }
  | { type: 'remember-image-draft'; session: number; edit: ImageAdjustments }
  | { type: 'discard-image-preview'; session: number }
  | { type: 'set-protected'; session: number; enabled: boolean }
  | { type: 'preview' | 'checkpoint'; session: number; edit: Edit }
  | { type: 'reset'; session: number }
  | { type: 'undo' | 'redo'; session: number };

export type PluginMessage =
  | ImageMessage
  | { type: 'selection-limit'; session: number; limit: number }
  | { type: 'selection'; session: number; selectionKey: string; swatches: Swatch[]; images: ImageSource[]; protectedCount: number; editProtected: boolean; hasOriginals: boolean; edit?: Edit; imageEdit?: ImageEditState }
  | { type: 'warning'; session: number; text: string };

export function previewColor(color: Color, id: string, edit: Edit): Color {
  const target = edit.targets[id];
  return adjustColor(target?.color ?? color, edit.adjustments, target?.anchor, target?.position);
}
