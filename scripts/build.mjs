import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import mdi from '@iconify-json/mdi/icons.json' with { type: 'json' };

function renderIcon(_placeholder, name) {
  const icon = mdi.icons[name];
  if (!icon) throw new Error(`Unknown Iconify icon mdi:${name}`);
  const width = icon.width ?? mdi.width;
  const height = icon.height ?? mdi.height;
  return `<svg class="icon" data-icon="mdi:${name}" viewBox="0 0 ${width} ${height}" aria-hidden="true" focusable="false">${icon.body}</svg>`;
}

await mkdir('dist', { recursive: true });

const [template, styles, script] = await Promise.all([
  readFile('src/ui.html', 'utf8'),
  build({
    entryPoints: ['src/ui.css'],
    bundle: true,
    loader: { '.woff2': 'dataurl' },
    target: 'chrome100',
    write: false,
  }),
  build({
    entryPoints: ['src/ui.ts'],
    bundle: true,
    format: 'iife',
    target: 'chrome100',
    write: false,
  }),
  build({
    entryPoints: ['src/main.ts'],
    bundle: true,
    format: 'iife',
    target: 'es2017',
    outfile: 'dist/code.js',
  }),
  copyFile('src/fonts/OFL-Plus-Jakarta-Sans.txt', 'dist/OFL-Plus-Jakarta-Sans.txt'),
  copyFile('src/fonts/OFL-JetBrains-Mono.txt', 'dist/OFL-JetBrains-Mono.txt'),
  copyFile('src/icons/LICENSE-MDI.txt', 'dist/LICENSE-MDI.txt'),
]);

await writeFile('dist/ui.html', template
  .replaceAll(/<!-- mdi:([a-z-]+) -->/g, renderIcon)
  .replace('<!-- styles -->', () => '<style>' + styles.outputFiles[0].text + '</style>')
  .replace('<!-- script -->', () => '<script>' + script.outputFiles[0].text + '</script>'));
