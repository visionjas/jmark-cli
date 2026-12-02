import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  define: {
    __AMARK_VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
};

await esbuild.build({
  ...common,
  entryPoints: [path.join(rootDir, 'src/server/index.ts')],
  outfile: path.join(rootDir, 'dist/server/index.mjs'),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(rootDir, 'src/hook/index.ts')],
  outfile: path.join(rootDir, 'dist/hook/index.mjs'),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(rootDir, 'src/chunker/index.ts')],
  outfile: path.join(rootDir, 'dist/chunk/index.mjs'),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(rootDir, 'src/cli/index.ts')],
  outfile: path.join(rootDir, 'dist/cli/index.mjs'),
});

// Copy standalone on-demand Mermaid browser bundle into `dist/ui/mermaid.bundle.js` (0 KB added to `app.html`!)
const mermaidSrc = path.join(rootDir, 'node_modules/mermaid/dist/mermaid.min.js');
const distUiDir = path.join(rootDir, 'dist/ui');
fs.mkdirSync(distUiDir, { recursive: true });
fs.copyFileSync(mermaidSrc, path.join(distUiDir, 'mermaid.bundle.js'));

console.log(`[build:node] Built server, hook, chunker & lazy mermaid bundles (v${pkg.version})`);
