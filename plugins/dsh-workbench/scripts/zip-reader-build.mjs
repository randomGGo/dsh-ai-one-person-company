import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mainRepositoryRoot } from './artifact-paths.mjs';

export function zipReaderBuildOptions(repository = mainRepositoryRoot()) {
  const require = createRequire(path.join(repository, 'package.json'));
  const yauzl = createRequire(require.resolve('yauzl'));
  const fdSlicer = createRequire(yauzl.resolve('fd-slicer'));
  const licenses = [['yauzl', require], ['fd-slicer', yauzl], ['buffer-crc32', yauzl], ['pend', fdSlicer]]
    .map(([name, resolveFrom]) => {
      const directory = path.dirname(resolveFrom.resolve(`${name}/package.json`));
      return `${name}\n${fs.readFileSync(path.join(directory, 'LICENSE'), 'utf8').trim()}`;
    });
  return {
    plugins: [{
      name: 'bundle-workbench-zip-reader',
      setup(build) {
        build.onResolve({ filter: /^(yauzl|fd-slicer|buffer-crc32|pend)$/ }, ({ path: name, importer }) => ({
          path: (name === 'yauzl' ? require : createRequire(importer)).resolve(name),
        }));
      },
    }],
    banner: { js: 'import { createRequire as createZipRequire } from "node:module"; const require = createZipRequire(import.meta.url);' },
    footer: { js: `/*!\n${licenses.join('\n\n').replaceAll('*/', '* /')}\n*/` },
  };
}
