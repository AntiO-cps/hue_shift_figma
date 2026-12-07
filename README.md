# Hue Shift

Edit selection colors directly on the Figma Design canvas.

## Install

In Figma Desktop, choose **Plugins → Development → Import plugin from manifest…** and select the root `manifest.json`. Start **Hue Shift** from the same menu.

Build the plugin after checking out the source or changing it. Use Node.js 22.18 or later.

```sh
npm ci
npm run build
```

## Use

- Selections up to 200 layers load automatically. Larger selections, including layers inside selected containers, require **Load selection**. Switch selections to stop the current load. Large palettes show swatches in pages.
- **Saturation** shows hue around the wheel and saturation from the center to the edge. Moving a node keeps its HSB brightness.
- **Brightness** shows hue around the same wheel and HSB brightness from black at the center to full brightness at the edge. Moving a node keeps its saturation.
- Color nodes start linked. Hold **Ctrl** or **Command** to invert binding while dragging the wheel or a Wheel Color slider or readout. Hold **Shift** to constrain a wheel drag to its first dominant direction: hue or the active radial channel.
- **Wheel Color** shows the active node’s Hue, Saturation and HSB Value. Edit them to move the node. The **Tone** panel previews Brightness, Contrast and Exposure on the color wheel and the canvas. Wheel Color values continue to describe the underlying color.
- **Edit Protected Colors** appears below the swatches when the selection contains linked colors. It starts off for each new selection. Turning it on enables local editing and restores any saved protected-color adjustments. Reset and undo restore the bindings.
- Double-click any slider to reset its value. Wheel Color restores the channel captured when the selection was loaded. Tone returns to zero. Hue accepts 0–360° and preserves a value of 360° in the interface.
- Drag a number field’s left grip or its unit to adjust the value. Dragging right raises it. Click the number to type a value directly. This also works for numeric fields in Edit Color.
- Double-click a node or swatch to edit HEX, HSB, RGB, or HSL. Click the swatch next to the Edit Color inputs to open the system color picker. Picking a color or typing a valid value updates the canvas immediately. Enter closes the editor, and Escape cancels the color edit.
- Use **Cmd/Ctrl+Z** to undo and **Cmd/Ctrl+Shift+Z** or **Ctrl+Y** to redo while the plugin has focus. Text fields keep their own editing shortcuts.
- **Copy adjustments** captures the relative HSB changes and Tone settings. **Paste adjustments** applies them to the destination’s source colors or image. A matching swatch keeps its own adjustments. Other colors use the active swatch’s adjustment. The next copy replaces the current clipboard entry.
- The adjustment popover lists the source layer’s changes after Copy and the destination layer’s changes after Paste. Click outside the popover or press Escape to dismiss it.
- Hue Shift stores adjustments on each edited layer. Reselect the layer to resume editing after reopening the plugin. Use the reset icon to restore the original paints.

### Images

- A selection with image fills shows the image editor. When the selection also contains editable colors, use **Colors** or **Images** to switch views.
- Adjust HSB, Brightness, Contrast and Exposure with live preview on the Figma canvas. Turn on **Colorize** to apply one hue while retaining the image’s tonal variation. Click **Apply** to confirm a full-resolution transform. Deselecting a layer restores the image fills from before the draft. Reselect it to resume the saved settings and live preview. Draft undo history is available during the current plugin run. Figma retains the fill’s crop, opacity, blend mode and existing filters.
- Each Apply is one undo step. The reset icon clears a draft or restores the selected paints to the values before this plugin run. Animated sources and linked styles are skipped.

Hue Shift changes editable solid fills, strokes, text fills and gradient stops. It preserves opacity and gradient positions. Styles and variable bindings are protected until you enable local edits.

The build embeds the Latin variable versions of [Plus Jakarta Sans](https://fonts.google.com/specimen/Plus+Jakarta+Sans) and [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono). Their SIL Open Font Licenses are in `src/fonts`. The build also embeds the [Iconify MDI](https://icon-sets.iconify.design/mdi/) icons used in the interface.

## Verify

```sh
npm run typecheck
npm test
npm run build
```
