import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire, isBuiltin } from 'node:module';
import { encodeUpdateZip } from './package-update.mjs';
import { mainRepositoryRoot, pluginRoot, releaseArtifactDir, releaseOutputPath } from './artifact-paths.mjs';

const plugin = pluginRoot;
const repository = mainRepositoryRoot(plugin);
const require = createRequire(path.join(repository, 'package.json'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: path.resolve(plugin, '../..'), encoding: 'utf8', windowsHide: true }).trim();

async function packageSafeStart(output) {
  if (!output || !path.isAbsolute(output) || path.extname(output).toLowerCase() !== '.zip' || fs.existsSync(output)) {
    throw new Error('safe-start-package-requires-new-absolute-zip-path');
  }
  if (git('status', '--porcelain', '--untracked-files=all')) throw new Error('safe-start-package-source-must-be-clean');
  const source = { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
  const { build, version } = require('esbuild');
  const result = await build({
    absWorkingDir: repository,
    entryPoints: [path.join(plugin, 'scripts/safe-start-launcher.mjs')],
    outfile: 'safe-start-launcher.mjs', bundle: true, platform: 'node', format: 'esm', target: 'node24',
    write: false, metafile: true, preserveSymlinks: true,
    banner: { js: 'import { createRequire as createNodeRequire } from "node:module"; const require = createNodeRequire(import.meta.url);' },
  });
  const files = {
    'safe-start-launcher.mjs': result.outputFiles[0].contents,
    'safe-start-sqlite.py': fs.readFileSync(path.join(plugin, 'scripts/safe-start-sqlite.py')),
    'safe-start.bat': fs.readFileSync(path.join(plugin, 'scripts/AI一人公司（安全启动）.bat')),
    'prepare-update.bat': fs.readFileSync(path.join(plugin, 'scripts/prepare-update.bat')),
    'safe-start.example.json': Buffer.from(`${JSON.stringify({
      dshExecutable: 'C:/Apps/DeepSeek Harness/DeepSeek Harness.exe',
      pluginRoot: 'D:/projects/ai-workbench/plugins/dsh-workbench',
    }, null, 2)}\n`),
    'README.md': fs.readFileSync(path.join(plugin, 'docs/safe-start-kit.md')),
    LICENSE: fs.readFileSync(path.join(plugin, 'LICENSE')),
  };

  const [{ imports, inputs }] = Object.values(result.metafile.outputs);
  if (imports.some(({ external, path: name }) => external && !isBuiltin(name))) {
    throw new Error('safe-start-package-unbundled-runtime-dependency');
  }
  const includedPackages = new Set();
  for (const [input, { bytesInOutput }] of Object.entries(inputs)) {
    const normalized = input.replaceAll('\\', '/');
    if (bytesInOutput === 0 || !normalized.includes('node_modules/')) continue;
    const marker = normalized.lastIndexOf('node_modules/');
    const pack = normalized.slice(marker).match(/^(node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (!pack) throw new Error(`safe-start-package-unrecognized-dependency: ${normalized}`);
    includedPackages.add(`${normalized.slice(0, marker)}${pack[1]}`);
  }
  const lock = JSON.parse(fs.readFileSync(path.join(plugin, '../../package-lock.json'), 'utf8'));
  const dependencies = [...includedPackages].sort().map((location) => {
    const dependency = path.join(repository, location);
    const metadata = JSON.parse(fs.readFileSync(path.join(dependency, 'package.json'), 'utf8'));
    const name = location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (metadata.name !== name || !lock.packages[location]?.version || metadata.version !== lock.packages[location].version) {
      throw new Error(`safe-start-package-dependency-not-locked: ${location}`);
    }
    const licenseFile = `licenses/${name}/${metadata.version}/LICENSE`;
    files[licenseFile] = fs.readFileSync(path.join(dependency, 'LICENSE'));
    return { name: metadata.name, version: metadata.version, license: metadata.license, licenseFile };
  });
  const manifest = {
    format: 'dsh-workbench-safe-start-kit', formatVersion: 1, source, bundleTool: `esbuild ${version}`, dependencies,
    assets: Object.entries(files).map(([name, bytes]) => ({ path: name, bytes: bytes.byteLength, sha256: sha256(bytes) })),
  };
  files['safe-start-kit.json'] = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const archive = encodeUpdateZip(files);
  if (git('rev-parse', 'HEAD') !== source.commit || git('status', '--porcelain', '--untracked-files=all')) {
    throw new Error('safe-start-package-source-changed-during-build');
  }
  fs.writeFileSync(output, archive, { flag: 'wx', mode: 0o600 });
  process.stdout.write(`${output}\n${archive.byteLength} bytes sha256:${sha256(archive)}\n`);
}

if (process.argv.length !== 2 && (process.argv.length !== 4 || process.argv[2] !== '--output')) {
  process.stderr.write('Usage: node scripts/package-safe-start.mjs [--output <absolute-new-zip-path>]\n');
  process.exitCode = 1;
} else {
  try {
    const version = require(path.join(plugin, 'package.json')).version;
    const commit = git('rev-parse', 'HEAD');
    const directory = releaseArtifactDir(version, commit, repository);
    const output = releaseOutputPath(directory, process.argv[3] ?? path.join(directory, 'dsh-workbench-safe-start-kit.zip'));
    await packageSafeStart(output);
  }
  catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
