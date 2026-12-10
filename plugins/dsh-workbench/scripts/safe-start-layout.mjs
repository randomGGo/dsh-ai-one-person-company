import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { verifyReleaseProvenance } from './release-provenance.mjs';

export const INSTALL_ASSETS = [
  'client.bundle.js', 'index.mjs', 'native-archive-metadata.py', 'release-provenance.json', 'release-provenance.json.sha256',
];
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const samePath = (left, right) => process.platform === 'win32'
  ? left.toLowerCase() === right.toLowerCase() : left === right;

export const UPDATE_ARTIFACT_LAYOUT_VERSION = 1;

export function installedPluginRoot(hostUrl) {
  const host = fs.realpathSync(fileURLToPath(hostUrl));
  const directory = path.dirname(host);
  return path.basename(host) === 'index.mjs' && path.basename(directory) === 'dist'
    ? path.dirname(directory) : null;
}

export function requireDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(fs.realpathSync(directory), directory)) {
    throw new Error('safe-start-directory-layout-invalid');
  }
}

export function requireFile(file, maximum = 48 * 1024 * 1024) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maximum
    || !samePath(fs.realpathSync(file), file)) throw new Error('safe-start-file-layout-invalid');
  return stat;
}

export function assetHashes(directory) {
  requireDirectory(directory);
  const found = fs.readdirSync(directory).sort();
  if (found.join('\n') !== INSTALL_ASSETS.join('\n')) throw new Error('safe-start-asset-set-changed');
  return Object.fromEntries(INSTALL_ASSETS.map((name) => {
    const file = path.join(directory, name);
    requireFile(file);
    return [name, hash(fs.readFileSync(file))];
  }));
}

export function hashPluginRootContract(read, locales) {
  const { version: _version, ...manifest } = JSON.parse(read('package.json'));
  if (manifest.name !== '@local/dsh-workbench' || manifest.exports?.['.'] !== './dist/index.mjs'
    || manifest.exports?.['./client'] !== './dist/client.bundle.js') throw new Error('safe-start-plugin-entry-invalid');
  return hash(JSON.stringify([manifest, hash(read('cordis.patch.yml')),
    [...locales].sort().map((name) => [name, hash(read(`locale/${name}`))])]));
}

export function pluginRootContract(pluginRoot) {
  requireDirectory(pluginRoot);
  requireDirectory(path.join(pluginRoot, 'locale'));
  const read = (name) => {
    const file = path.join(pluginRoot, name);
    requireFile(file, 1024 * 1024);
    return fs.readFileSync(file);
  };
  return hashPluginRootContract(read, fs.readdirSync(path.join(pluginRoot, 'locale')));
}

export function boundPluginRootContract(layout) {
  if (!samePath(fs.realpathSync(layout.profilePlugin), layout.pluginRoot)) throw new Error('safe-start-plugin-layout-changed');
  return pluginRootContract(layout.pluginRoot);
}

export function installedPluginAssets(pluginRoot) {
  const dist = path.join(pluginRoot, 'dist');
  const hashes = assetHashes(dist);
  const provenance = verifyReleaseProvenance(path.join(dist, 'release-provenance.json'));
  if (provenance.package?.name !== '@local/dsh-workbench' || typeof provenance.package.version !== 'string'
    || provenance.source?.dirty !== false || !/^[a-f0-9]{40}$/.test(provenance.source.commit ?? '')) {
    throw new Error('safe-start-installed-source-invalid');
  }
  const timestamp = Date.parse(provenance.build?.startedAt ?? provenance.build?.completedAt);
  return { hashes, version: provenance.package.version, commit: provenance.source.commit,
    buildTime: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null };
}
