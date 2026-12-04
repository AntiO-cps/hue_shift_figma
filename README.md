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

- **Wheel** shows hue around the circle and saturation from its center to the edge. The wheel uses the selected swatch’s HSL lightness.
- **Saturation** and **Lightness** put hue on the horizontal axis and the named property on the vertical axis. A drag keeps the third HSL property fixed.
- Use the lock to move the selection’s hue and saturation together. In Lightness view, the horizontal hue movement is linked and the vertical lightness movement affects the active swatch.
- Double-click a node or swatch to edit HEX, HSB, RGB, or HSL. Valid inputs update the canvas immediately. Enter closes the editor, and Escape cancels the color edit.
- Use **Cmd/Ctrl+Z** to undo and **Cmd/Ctrl+Shift+Z** or **Ctrl+Y** to redo while the plugin has focus. Text fields keep their own editing shortcuts.
- Use the reset icon to restore the selected colors to their original values from this plugin run. The cache survives selection changes until you close the plugin.

Hue Shift changes editable solid fills, strokes, text fills and gradient stops. It preserves opacity, gradient positions, styles and variable bindings.

The build embeds the Latin variable versions of [Manrope](https://fonts.google.com/specimen/Manrope) and [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono). Their SIL Open Font Licenses are in `src/fonts`.

## Verify

```sh
npm run typecheck
npm test
npm run build
```
