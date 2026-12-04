import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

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
]);

await writeFile('dist/ui.html', template
  .replace('<!-- styles -->', () => '<style>' + styles.outputFiles[0].text + '</style>')
  .replace('<!-- script -->', () => '<script>' + script.outputFiles[0].text + '</script>'));
