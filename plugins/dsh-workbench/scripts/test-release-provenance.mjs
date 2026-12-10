import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createReleaseProvenance, verifyReleaseProvenance, writeReleaseProvenance } from './release-provenance.mjs';
import { zipReaderBuildOptions } from './zip-reader-build.mjs';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const esbuild = require('esbuild');
const packageJson = {
  name: '@local/dsh-workbench', version: '0.1.0', license: 'Apache-2.0',
  peerDependencies: { react: '^18.2.0', '@peer/host': '^1.0.0', 'playwright-core': '^1.56.0' },
  peerDependenciesMeta: { 'playwright-core': { optional: true } },
};
const packageLock = { lockfileVersion: 3, packages: {
  'node_modules/fixture-parent': { version: '1.0.0' },
  'node_modules/fixture-kept': { version: '2.0.0' },
} };
const source = { commit: 'a'.repeat(40), commitTree: 'b'.repeat(40), dirty: true, changedFiles: ['plugins/dsh-workbench/src/client.mjs'] };
const build = { startedAt: '2026-11-15T00:00:00.000Z', completedAt: '2026-11-15T00:00:01.000Z',
  node: process.versions.node, esbuild: esbuild.version, targets: { host: { target: 'node24' }, client: { target: 'es2022' } } };
const runtimePackages = { '@peer/host': { version: '1.0.0' }, '@deepseek-ai/dsh-typert-protocol': { version: '0.2.1-rc.5' }, zod: { version: '4.4.3' } };
const injectedPackages = ['@deepseek-ai/dsh-typert-protocol'];
const assets = [
  { name: 'index.mjs', contents: Buffer.from('host output') },
  { name: 'client.bundle.js', contents: Buffer.from('client output') },
  { name: 'native-archive-metadata.py', contents: Buffer.from('metadata output') },
];

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-provenance-fixture-'));
try {
  const write = (name, contents) => {
    const file = path.join(temp, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  const packageFixture = (name, version, source) => {
    write(`node_modules/${name}/package.json`, JSON.stringify({ name, version, sideEffects: false }));
    write(`node_modules/${name}/index.js`, source);
  };
  packageFixture('fixture-parent', '1.0.0', "export { kept } from 'fixture-kept'; export { dropped } from 'fixture-unused';\n");
  packageFixture('fixture-kept', '2.0.0', 'export const kept = 1;\n');
  packageFixture('fixture-unused', '3.0.0', 'export const dropped = 2;\n');
  packageFixture('fixture-unlisted', '4.0.0', 'export const unknown = 3;\n');
  write('host-entry.mjs', "import peer from '@peer/host'; import playwright from 'playwright-core'; console.log(peer, playwright);\n");
  write('client-entry.mjs', "import React from 'react'; import { kept } from 'fixture-parent'; import { schema } from 'fixture-zod'; console.log(React, kept, schema);\n");
  write('client-unknown-entry.mjs', "import { unknown } from 'fixture-unlisted'; console.log(unknown);\n");

  const host = await esbuild.build({ entryPoints: [path.join(temp, 'host-entry.mjs')], bundle: true, platform: 'node', format: 'esm', packages: 'external', write: false, metafile: true });
  const client = await esbuild.build({ entryPoints: [path.join(temp, 'client-entry.mjs')], bundle: true, platform: 'browser', format: 'esm', target: 'es2022', external: ['react'], write: false, metafile: true, treeShaking: true, plugins: [{
    name: 'synthetic-asar-zod',
    setup(build) {
      build.onResolve({ filter: /^fixture-zod$/ }, () => ({ path: 'dsh/node_modules/zod/index.js', namespace: 'dsh-zod' }));
      build.onLoad({ filter: /.*/, namespace: 'dsh-zod' }, () => ({ contents: 'export const schema = 1;\n', loader: 'js' }));
    },
  }] });
  const clientUnknown = await esbuild.build({ entryPoints: [path.join(temp, 'client-unknown-entry.mjs')], bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false, metafile: true, treeShaking: true });
  const metafiles = { host: host.metafile, client: client.metafile };
  const manifestArgs = { packageJson, packageLock, source, build, metafiles, runtimePackages, injectedPackages, assets };

  assert.ok(Object.keys(client.metafile.inputs).some((name) => name.includes('fixture-unused')), 'fixture must include the re-exported but unused dependency in the input graph');
  assert.ok(Object.values(client.metafile.outputs).every((output) => !Object.keys(output.inputs).some((name) => name.includes('fixture-unused') && output.inputs[name].bytesInOutput > 0)), 'tree-shaken dependency must contribute no output bytes');

  const manifest = createReleaseProvenance(manifestArgs);
  assert.equal(manifest.sbomStandard, null);
  assert.deepEqual(manifest.source, source);
  assert.equal(manifest.build.startedAt, build.startedAt);
  assert.equal(manifest.build.completedAt, build.completedAt);
  assert.deepEqual(manifest.dependencies.bundled, [
    { name: '@deepseek-ai/dsh-typert-protocol', version: '0.2.1-rc.5', source: 'dsh-app-asar-package-metadata' },
    { name: 'fixture-kept', version: '2.0.0', source: 'package-lock-and-esbuild-metafile' },
    { name: 'zod', version: '4.4.3', source: 'dsh-app-asar-package-metadata' },
  ]);
  assert.deepEqual(manifest.dependencies.externals, { host: ['@peer/host', 'playwright-core'], client: ['react'] });
  assert.equal(manifest.dependencies.hostPeerContracts.find(({ name }) => name === '@peer/host').hostExternal, true);
  assert.equal(manifest.dependencies.hostPeerContracts.find(({ name }) => name === 'react').hostExternal, false);
  const playwrightPeer = manifest.dependencies.hostPeerContracts.find(({ name }) => name === 'playwright-core');
  assert.deepEqual(playwrightPeer, { name: 'playwright-core', range: '^1.56.0', optional: true, hostExternal: true, clientExternal: false, appAsarVersion: null });

  for (const asset of assets) fs.writeFileSync(path.join(temp, asset.name), asset.contents);
  const manifestPath = path.join(temp, 'release-provenance.json');
  writeReleaseProvenance(manifestPath, manifest);
  verifyReleaseProvenance(manifestPath);
  const linkedDirectory = path.join(temp, 'linked-evidence');
  fs.symlinkSync(temp, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.throws(() => verifyReleaseProvenance(path.join(linkedDirectory, 'release-provenance.json')), /linked evidence input/);
  } finally {
    fs.rmdirSync(linkedDirectory);
  }
  fs.appendFileSync(manifestPath, ' ');
  assert.throws(() => verifyReleaseProvenance(manifestPath), /manifest checksum does not match/);
  writeReleaseProvenance(manifestPath, manifest);
  fs.appendFileSync(path.join(temp, 'index.mjs'), '!');
  assert.throws(() => verifyReleaseProvenance(manifestPath), /asset integrity check failed/);
  fs.writeFileSync(path.join(temp, 'index.mjs'), assets[0].contents);

  const missingAssetManifest = structuredClone(manifest);
  missingAssetManifest.assets = missingAssetManifest.assets.filter(({ path: assetPath }) => assetPath !== 'native-archive-metadata.py');
  const missingAssetPath = path.join(temp, 'missing-asset-release-provenance.json');
  writeReleaseProvenance(missingAssetPath, missingAssetManifest);
  assert.throws(() => verifyReleaseProvenance(missingAssetPath), /missing required package assets: native-archive-metadata.py/);
  const emptyAssetManifest = structuredClone(manifest);
  emptyAssetManifest.assets = [];
  const emptyAssetPath = path.join(temp, 'empty-asset-release-provenance.json');
  writeReleaseProvenance(emptyAssetPath, emptyAssetManifest);
  assert.throws(() => verifyReleaseProvenance(emptyAssetPath), /missing required package assets/);
  const duplicateAssetManifest = structuredClone(manifest);
  duplicateAssetManifest.assets.push(duplicateAssetManifest.assets[0]);
  const duplicateAssetPath = path.join(temp, 'duplicate-asset-release-provenance.json');
  writeReleaseProvenance(duplicateAssetPath, duplicateAssetManifest);
  assert.throws(() => verifyReleaseProvenance(duplicateAssetPath), /duplicate output asset paths/);
  assert.throws(() => createReleaseProvenance({ ...manifestArgs, assets: [] }), /missing required package assets/);
  assert.throws(() => createReleaseProvenance({ ...manifestArgs, assets: [...assets, assets[0]] }), /duplicate output asset paths/);
  assert.throws(() => createReleaseProvenance({ ...manifestArgs, assets: [...assets, { name: 'C:outside', contents: Buffer.from('x') }] }), /unsupported package assets/);
  const unsafeAssetManifest = structuredClone(manifest);
  unsafeAssetManifest.assets[0].path = 'C:outside';
  const unsafeAssetPath = path.join(temp, 'unsafe-asset-release-provenance.json');
  writeReleaseProvenance(unsafeAssetPath, unsafeAssetManifest);
  assert.throws(() => verifyReleaseProvenance(unsafeAssetPath), /unsupported package assets/);

  assert.throws(() => createReleaseProvenance({ ...manifestArgs, metafiles: { ...metafiles, client: clientUnknown.metafile } }), /Cannot verify bundled dependency fixture-unlisted/);
  const unknownExternal = structuredClone(metafiles);
  Object.values(unknownExternal.host.outputs)[0].imports.push({ path: 'unlisted-package', external: true });
  assert.throws(() => createReleaseProvenance({ ...manifestArgs, metafiles: unknownExternal }), /Unknown host external dependency/);

  const zipBundle = path.join(temp, 'zip-reader-host.mjs');
  await esbuild.build({
    stdin: { contents: "export const readZip = () => import('yauzl');", resolveDir: process.cwd(), sourcefile: 'zip-reader-fixture.mjs' },
    outfile: zipBundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', ...zipReaderBuildOptions(),
  });
  const { readZip } = await import(pathToFileURL(zipBundle));
  assert.equal(typeof (await readZip()).fromBuffer, 'function');
  const builtZipReader = fs.readFileSync(zipBundle, 'utf8');
  for (const dependency of ['yauzl', 'buffer-crc32', 'fd-slicer', 'pend']) {
    assert.ok(builtZipReader.includes(`\n${dependency}\n`), `${dependency} license is carried by the Host bundle`);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
process.stdout.write('release provenance synthetic esbuild fixtures passed (tree shaking, bundled/external dependencies, asset integrity and completeness)\n');
