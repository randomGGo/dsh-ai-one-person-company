import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { zipReaderBuildOptions } from '../dsh-workbench/scripts/zip-reader-build.mjs';
import { developmentDistPath, mainRepositoryRoot, stagePackageMetadata } from '../dsh-workbench/scripts/artifact-paths.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const repository = mainRepositoryRoot(root);
const dist = developmentDistPath(repository, root, 'dsh-workbench-update');
const { build } = createRequire(path.join(repository, 'package.json'))('esbuild');
await build({
  entryPoints: [path.join(root, 'index.mjs')],
  outfile: path.join(dist, 'index.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node24',
  packages: 'external',
  ...zipReaderBuildOptions(repository),
});
fs.copyFileSync(path.join(root, '../dsh-workbench/scripts/safe-start-sqlite.py'), path.join(dist, 'safe-start-sqlite.py'));
stagePackageMetadata(root, dist);
