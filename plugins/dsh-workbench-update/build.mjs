import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { zipReaderBuildOptions } from '../dsh-workbench/scripts/zip-reader-build.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const dist = path.join(root, 'dist');
await build({
  entryPoints: [path.join(root, 'index.mjs')],
  outfile: path.join(dist, 'index.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node24',
  packages: 'external',
  ...zipReaderBuildOptions(),
});
fs.copyFileSync(path.join(root, '../dsh-workbench/scripts/safe-start-sqlite.py'), path.join(dist, 'safe-start-sqlite.py'));
