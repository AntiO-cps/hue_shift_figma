import { adjustColor, type Adjustments, type Color, type HueColor } from './color.ts';

export type Swatch = { id: string; color: Color; count: number };
export type Target = {
  color: Color;
  anchor: Adjustments;
  position?: HueColor; // HSB coordinates preserve the wheel position of achromatic colors.
};
export type Edit = { adjustments: Adjustments; targets: Record<string, Target> };
export type ImageSource = { hash: string; name: string; count: number };
export type EditedLayer = { id: string; name: string };
export type ImageMessage =
  | { type: 'image-data'; session: number; request: number; bytes: Uint8Array | null }
  | { type: 'image-stored'; session: number; request: number; ok: boolean }
  | { type: 'images-applied'; session: number; updated: number; skipped: number };

export type UIMessage =
  | { type: 'ready' }
  | { type: 'edited-layers' }
  | { type: 'locate-layer'; id: string }
  | { type: 'load-image'; session: number; request: number; hash: string }
  | { type: 'store-image'; session: number; job: number; request: number; hash: string; bytes: Uint8Array; scale?: number }
  | { type: 'apply-images' | 'preview-images'; session: number; job: number }
  | { type: 'discard-image-preview'; session: number }
  | { type: 'set-protected'; session: number; enabled: boolean }
  | { type: 'preview' | 'checkpoint'; session: number; edit: Edit }
  | { type: 'reset'; session: number }
  | { type: 'undo' | 'redo'; session: number };

export type PluginMessage =
  | ImageMessage
  | { type: 'selection'; session: number; swatches: Swatch[]; images: ImageSource[]; protectedCount: number; editProtected: boolean; hasOriginals: boolean }
  | { type: 'edited-layers'; session: number; layers: EditedLayer[] }
  | { type: 'layer-unavailable' | 'layer-located'; id: string }
  | { type: 'edit'; session: number; edit?: Edit; hasOriginals: boolean }
  | { type: 'warning'; session: number; text: string };

export function previewColor(color: Color, id: string, edit: Edit): Color {
  const target = edit.targets[id];
  return adjustColor(target?.color ?? color, edit.adjustments, target?.anchor, target?.position);
}
