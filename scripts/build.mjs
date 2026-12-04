import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('dist', { recursive: true });

const [template, css, { outputFiles: [script] }] = await Promise.all([
  readFile('src/ui.html', 'utf8'),
  readFile('src/ui.css', 'utf8'),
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
]);

await writeFile('dist/ui.html', template
  .replace('<!-- styles -->', () => '<style>' + css + '</style>')
  .replace('<!-- script -->', () => '<script>' + script.text + '</script>'));
