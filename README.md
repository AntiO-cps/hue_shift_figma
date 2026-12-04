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

- **Saturation** shows hue around the wheel and saturation from the center to the edge. Moving a node keeps its HSB brightness.
- **Brightness** shows hue around the same wheel and HSB brightness from black at the center to full brightness at the edge. Moving a node keeps its saturation.
- The lock starts on. Hold **Ctrl** or **Command** to invert binding while dragging the wheel or a Wheel Color slider. Hold **Shift** to constrain a wheel drag to its first dominant direction: hue or the active radial channel.
- **Wheel Color** shows the active node’s Hue, Saturation and HSB Value. Edit them to move the node. The **Tone** panel previews Brightness, Contrast and Exposure on the color wheel and the canvas. Wheel Color values continue to describe the underlying color.
- **Edit Protected Colors** appears for linked colors. Turning it on makes those selected colors editable as local paints. Reset and undo restore the bindings.
- Double-click any slider to reset its value. Wheel Color restores the channel captured when the selection was loaded. Tone returns to zero. Hue accepts 0–360° and preserves a value of 360° in the interface.
- Double-click a node or swatch to edit HEX, HSB, RGB, or HSL. Click the swatch next to the Edit Color inputs to open the system color picker. Picking a color or typing a valid value updates the canvas immediately. Enter closes the editor, and Escape cancels the color edit.
- Use **Cmd/Ctrl+Z** to undo and **Cmd/Ctrl+Shift+Z** or **Ctrl+Y** to redo while the plugin has focus. Text fields keep their own editing shortcuts.
- Use the reset icon to restore the selected colors to their original values from this plugin run. The cache survives selection changes until you close the plugin.

### Images and edited layers

- A selection with image fills shows the image editor. When the selection also contains editable colors, use **Colors** or **Images** to switch views.
- Adjust HSB, Brightness, Contrast and Exposure with live preview on the Figma canvas. Turn on **Colorize** to apply one hue to the image while retaining its tonal variation. Click **Apply** to confirm a full-resolution transform. Switching away from an unconfirmed image draft restores the original fills. Use undo and redo while editing an image to step through the draft. The preview uses the source image. Figma retains the fill’s crop, opacity, blend mode and existing filters.
- Each Apply is one undo step. The reset icon clears a draft or restores the selected paints to the values before this plugin run. Animated sources and linked styles are skipped.
- Open **Edited layers** in the toolbar and select a layer to locate it on the canvas. The document retains the list across selection changes and plugin sessions.

Hue Shift changes editable solid fills, strokes, text fills and gradient stops. It preserves opacity and gradient positions. Styles and variable bindings are protected until you enable local edits.

The build embeds the Latin variable versions of [Plus Jakarta Sans](https://fonts.google.com/specimen/Plus+Jakarta+Sans) and [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono). Their SIL Open Font Licenses are in `src/fonts`. The build also embeds the [Iconify MDI](https://icon-sets.iconify.design/mdi/) icons used in the interface.

## Verify

```sh
npm run typecheck
npm test
npm run build
```
