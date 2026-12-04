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
- Use the lock to move hue and the current radial channel together. Hold **Shift** during a wheel drag to invert the lock until you release the key.
- **Wheel Color** shows the active node’s Hue, Saturation and HSB Value. Edit them to move the node. The **Tone** panel applies Brightness, Contrast and Exposure to the canvas after the wheel colors.
- Double-click a node or swatch to edit HEX, HSB, RGB, or HSL. Valid inputs update the canvas immediately. Enter closes the editor, and Escape cancels the color edit.
- Use **Cmd/Ctrl+Z** to undo and **Cmd/Ctrl+Shift+Z** or **Ctrl+Y** to redo while the plugin has focus. Text fields keep their own editing shortcuts.
- Use the reset icon to restore the selected colors to their original values from this plugin run. The cache survives selection changes until you close the plugin.

Hue Shift changes editable solid fills, strokes, text fills and gradient stops. It preserves opacity, gradient positions, styles and variable bindings.

The build embeds the Latin variable versions of [Plus Jakarta Sans](https://fonts.google.com/specimen/Plus+Jakarta+Sans) and [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono). Their SIL Open Font Licenses are in `src/fonts`. The build also embeds the [Iconify MDI](https://icon-sets.iconify.design/mdi/) icons used in the interface.

## Verify

```sh
npm run typecheck
npm test
npm run build
```
