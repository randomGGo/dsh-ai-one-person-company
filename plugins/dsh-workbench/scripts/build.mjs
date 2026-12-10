import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readAsarEntry } from './asar-reader.mjs';
import { LIVE_UPDATE_PROTOCOL, LIVE_UPDATE_QUEUE_PROTOCOL, LIVE_UPDATE_ROTATION_PROTOCOL } from '../src/shared/live-update-hold.mjs';
import { createReleaseProvenance, writeReleaseProvenance } from './release-provenance.mjs';
import { zipReaderBuildOptions } from './zip-reader-build.mjs';
import { developmentDistPath, mainRepositoryRoot, pluginRoot, stagePackageMetadata } from './artifact-paths.mjs';

const root = pluginRoot;
const repo = mainRepositoryRoot(root);
const outDir = developmentDistPath(repo, root);
fsSync.mkdirSync(outDir, { recursive: true });
const workbenchBuiltAt = new Date().toISOString();
const require = createRequire(path.join(repo, 'package.json'));
const esbuild = require('esbuild');
const esbuildVersion = require('esbuild/package.json').version;
const { peerDependencies } = require(path.join(root, 'package.json'));
const asarPath = process.env.DSH_APP_ASAR;
if (!asarPath || !path.isAbsolute(asarPath) || !fsSync.existsSync(asarPath)) {
  throw new Error('Set DSH_APP_ASAR to the absolute path of the supported DSH app.asar before building the client bundle.');
}

const desktopPackage = JSON.parse(readAsarEntry(asarPath, 'package.json'));
const protocolPackage = JSON.parse(readAsarEntry(asarPath, 'dsh/node_modules/@deepseek-ai/dsh-typert-protocol/package.json'));
const homePathsPackage = JSON.parse(readAsarEntry(asarPath, 'dsh/node_modules/@deepseek-ai/dsh-home-paths/package.json'));
const zodPackage = JSON.parse(readAsarEntry(asarPath, 'dsh/node_modules/zod/package.json'));
const dshVersion = peerDependencies['@deepseek-ai/dsh-home-paths'];
if (desktopPackage.name !== '@deepseek-ai/dsh-desktop' || desktopPackage.version !== dshVersion
  || [protocolPackage, homePathsPackage, zodPackage].some(({ name, version }) => peerDependencies[name] !== version)) {
  throw new Error(`The selected app.asar must contain DSH Desktop ${dshVersion} and the matching Host packages and Zod.`);
}
const normalizeNotice = (text) => text.replaceAll('\r\n', '\n').trim();
const license = normalizeNotice(await fs.readFile(path.join(root, 'LICENSE'), 'utf8'));
const notices = normalizeNotice(await fs.readFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8'));
const yamlDirectory = path.dirname(require.resolve('yaml/package.json'));
const browserLicenses = [
  ['zod', readAsarEntry(asarPath, 'dsh/node_modules/zod/LICENSE')],
  ['@deepseek-ai/dsh-typert-protocol', readAsarEntry(asarPath, 'dsh/node_modules/@deepseek-ai/dsh-typert-protocol/LICENSE')],
  ['yaml', await fs.readFile(path.join(yamlDirectory, 'LICENSE'), 'utf8')],
];
for (const [name, text] of browserLicenses) {
  if (!notices.includes(normalizeNotice(text))) {
    throw new Error(`Missing original license in THIRD_PARTY_NOTICES.md: ${name}`);
  }
}
const noticeFooter = `/*!\n${[license, notices].join('\n\n').replaceAll('*/', '* /')}\n*/`;
const zipReaderOptions = zipReaderBuildOptions(repo);

const remoteInfoSource = readAsarEntry(asarPath, 'dsh/node_modules/@deepseek-ai/dsh-typert-protocol/lib/types/remote-info.js');
const zodPrefix = 'dsh/node_modules/zod/';
const zodPlugin = {
  name: 'dsh-rc5-zod',
  setup(build) {
    build.onResolve({ filter: /^zod$/ }, () => ({ path: `${zodPrefix}index.js`, namespace: 'dsh-zod' }));
    build.onResolve({ filter: /^\./, namespace: 'dsh-zod' }, (args) => ({
      path: path.posix.normalize(path.posix.join(path.posix.dirname(args.importer), args.path)),
      namespace: 'dsh-zod',
    }));
    build.onLoad({ filter: /.*/, namespace: 'dsh-zod' }, (args) => ({ contents: readAsarEntry(asarPath, args.path), loader: 'js' }));
  },
};
const remoteInfoPlugin = {
  name: 'dsh-rc5-public-remote-info-factory',
  setup(build) {
    build.onResolve({ filter: /^@deepseek-ai\/dsh-typert-protocol\/remote-info$/ }, () => ({ path: 'remote-info.js', namespace: 'dsh-rc5' }));
    build.onLoad({ filter: /.*/, namespace: 'dsh-rc5' }, () => ({ contents: remoteInfoSource, loader: 'js' }));
  },
};
const stylePlugin = {
  name: 'workbench-css-as-module',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, (args) => ({
      contents: `export default ${JSON.stringify(fsSync.readFileSync(args.path, 'utf8'))};`,
      loader: 'js',
    }));
  },
};

// DSH's Host RPC registration uses parameter names from the function source.
const host = await esbuild.build({
  absWorkingDir: repo, preserveSymlinks: true,
  entryPoints: [path.join(root, 'src/host/index.mjs')], bundle: true, platform: 'node', format: 'esm', target: 'node24',
  packages: 'external', write: false, metafile: true, legalComments: 'none', treeShaking: true, minifyWhitespace: true,
  ...zipReaderOptions,
  footer: { js: `${zipReaderOptions.footer.js}\n${noticeFooter}` },
  define: { __WORKBENCH_BUILT_AT__: JSON.stringify(workbenchBuiltAt) },
});
const client = await esbuild.build({
  absWorkingDir: repo, preserveSymlinks: true, nodePaths: [path.join(repo, 'node_modules')],
  entryPoints: [path.join(root, 'src/client/dsh-client.mjs')], bundle: true, platform: 'browser', format: 'cjs', target: 'es2022',
  external: ['react'], plugins: [remoteInfoPlugin, stylePlugin, zodPlugin], define: {
    __WORKBENCH_BUILT_AT__: JSON.stringify(workbenchBuiltAt),
  }, write: false, metafile: true, legalComments: 'none', treeShaking: true,
  minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: true, keepNames: true,
});
if (Object.keys(client.metafile.inputs).some((file) => file.startsWith('plugins/dsh-workbench/src/preview/'))) {
  throw new Error('The installed DSH client must not depend on preview modules.');
}
const body = client.outputFiles[0].text;
// Preserve the generated body because indentation would change multiline string literals.
const module = `window.__ModuleLoader__.load({\n  id: '@local/dsh-workbench',\n  factory: (require) => {\n    var module = { exports: {} };\n    var exports = module.exports;\n${body}\n    return module.exports;\n  }\n});\n`;
const clientBundle = `${module}${noticeFooter}\n`;
await fs.writeFile(path.join(outDir, 'index.mjs'), host.outputFiles[0].contents);
await fs.writeFile(path.join(outDir, 'client.bundle.js'), clientBundle, 'utf8');
await fs.copyFile(path.join(root, 'src/host/native-archive-metadata.py'), path.join(outDir, 'native-archive-metadata.py'));

const git = (args) => execFileSync('git', args, { cwd: path.resolve(root, '../..'), encoding: 'utf8' }).trim();
const status = git(['status', '--porcelain=v1', '--untracked-files=all']);
const changedFiles = status.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3).replaceAll('\\', '/'));
const packageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const packageLock = JSON.parse(await fs.readFile(path.join(root, '../../package-lock.json'), 'utf8'));
const manifest = createReleaseProvenance({
  packageJson,
  packageLock,
  source: { commit: git(['rev-parse', 'HEAD']), commitTree: git(['rev-parse', 'HEAD^{tree}']), dirty: changedFiles.length > 0, changedFiles },
  build: {
    startedAt: workbenchBuiltAt,
    completedAt: new Date().toISOString(),
    node: process.versions.node,
    esbuild: esbuildVersion,
    liveUpdateProtocol: LIVE_UPDATE_PROTOCOL,
    liveUpdateQueueProtocol: LIVE_UPDATE_QUEUE_PROTOCOL,
    liveUpdateRotationProtocol: LIVE_UPDATE_ROTATION_PROTOCOL,
    targets: {
      host: { platform: 'node', format: 'esm', target: 'node24', packages: 'external' },
      client: { platform: 'browser', format: 'cjs', target: 'es2022', external: ['react'] },
    },
  },
  metafiles: { host: host.metafile, client: client.metafile },
  runtimePackages: {
    '@deepseek-ai/dsh-typert-protocol': { version: protocolPackage.version },
    '@deepseek-ai/dsh-home-paths': { version: homePathsPackage.version },
    zod: { version: zodPackage.version },
  },
  injectedPackages: ['@deepseek-ai/dsh-typert-protocol'],
  assets: [
    { name: 'index.mjs', contents: host.outputFiles[0].contents },
    { name: 'client.bundle.js', contents: Buffer.from(clientBundle) },
    { name: 'native-archive-metadata.py', contents: await fs.readFile(path.join(outDir, 'native-archive-metadata.py')) },
  ],
});
writeReleaseProvenance(path.join(outDir, 'release-provenance.json'), manifest);

execFileSync(process.execPath, ['--check', path.join(outDir, 'index.mjs')]);
execFileSync(process.execPath, ['--check', path.join(outDir, 'client.bundle.js')]);
stagePackageMetadata(root, outDir);
process.stdout.write(`built index.mjs (${host.outputFiles[0].contents.byteLength} bytes), client.bundle.js (${Buffer.byteLength(clientBundle)} bytes), and release provenance\n`);
