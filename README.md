# Hue Shift · 色彩调整

在 Figma Design 中通过色轮和滑块调整选区颜色。画布会在拖动或输入有效色值时即时更新。

## 安装

本目录已经构建时，可直接在 Figma 桌面端选择 **Plugins → Development → Import plugin from manifest…**，打开项目根目录的 `manifest.json`。之后从 **Plugins → Development → Hue Shift · 色彩调整** 运行。

从 Git 检出项目或修改源码后，使用 Node.js 22.18 或更新版本重新构建：

```sh
npm ci
npm run build
```

## 操作

1. 在 Figma 中选择一个或多个图层。可见、未锁定的子图层也会参与调整。
2. 拖动滑块或输入数值，对所有可编辑颜色调整色相、饱和度、明度、亮度、对比度和曝光。明度使用 HSL，曝光以 EV 为单位。
3. 拖动色轮节点调整对应颜色的色相和饱和度。双击节点、双击色板或点击右侧色值，可用 HEX、HSB、RGB、HSL 设置颜色。选区中相同 HEX 的颜色共用一个节点。
4. 点击 **重置** 恢复到本轮调整开始时的颜色。点击 **应用** 设置新的基线，并在 Figma 中创建撤销点。切换选区或关闭插件时，已预览的颜色会保留。

插件处理纯色填充、描边、渐变色标和可编辑的文字颜色，保留原有透明度与渐变位置。与颜色变量或样式关联的颜色会被跳过。图片像素和图层效果属于其他调整范围。

## 验证

```sh
npm run typecheck
npm test
npm run build
```
