import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';

const requiredAssets = ['client.bundle.js', 'index.mjs', 'native-archive-metadata.py'];

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readEvidenceFile(filePath) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || !samePath(fs.realpathSync(filePath), path.resolve(filePath))) {
    throw new Error(`Release provenance linked evidence input is not allowed: ${filePath}`);
  }
  return fs.readFileSync(filePath);
}

function packageLocationFromPath(input) {
  const normalized = input.replaceAll('\\', '/');
  const firstMarker = normalized.indexOf('node_modules/');
  const marker = normalized.lastIndexOf('node_modules/');
  if (firstMarker < 0) return null;
  const parts = normalized.slice(marker + 'node_modules/'.length).split('/');
  const packagePartCount = parts[0]?.startsWith('@') ? 2 : 1;
  const name = packagePartCount === 2 ? `${parts[0]}/${parts[1]}` : parts[0];
  const end = marker + 'node_modules/'.length + parts.slice(0, packagePartCount).join('/').length;
  return { name, lockKey: normalized.slice(firstMarker, end) };
}

function packageNameFromImport(specifier) {
  if (specifier.startsWith('.') || specifier.startsWith('/') || isBuiltin(specifier)) return null;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
}

function collectExternalImports(metafile) {
  const names = new Set();
  for (const output of Object.values(metafile.outputs ?? {})) {
    for (const item of output.imports ?? []) {
      if (!item.external) continue;
      const name = packageNameFromImport(item.path);
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

function collectBundledPackages(metafiles, lockPackages, runtimePackages, injectedPackages) {
  const packages = new Map();
  for (const metafile of Object.values(metafiles)) {
    for (const output of Object.values(metafile.outputs ?? {})) {
      for (const [input, details] of Object.entries(output.inputs ?? {})) {
        if (!(details.bytesInOutput > 0)) continue;
        const location = packageLocationFromPath(input);
        if (!location) continue;
        packages.set(location.lockKey, { ...location, fromAppAsar: input.startsWith('dsh-zod:') || input.startsWith('dsh-rc5:') });
      }
    }
  }
  for (const name of injectedPackages) packages.set(`dsh-app-asar:${name}`, { name, fromAppAsar: true });

  const result = [];
  for (const item of [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || String(a.lockKey ?? '').localeCompare(String(b.lockKey ?? '')))) {
    const { name, lockKey, fromAppAsar } = item;
    const runtime = fromAppAsar ? runtimePackages[name] : null;
    const lockEntry = lockKey ? lockPackages[lockKey] : null;
    if (!runtime && !lockEntry?.version) throw new Error(`Cannot verify bundled dependency ${name}: no package-lock or app.asar package metadata entry.`);
    const version = runtime?.version ?? lockEntry.version;
    if (runtime && lockEntry?.version && runtime.version !== lockEntry.version) {
      throw new Error(`Bundled dependency ${name} version ${runtime.version} from app.asar does not match package-lock ${lockEntry.version}.`);
    }
    result.push({ name, version, source: fromAppAsar ? 'dsh-app-asar-package-metadata' : 'package-lock-and-esbuild-metafile' });
  }
  return result;
}

export function createReleaseProvenance({ packageJson, packageLock, source, build, metafiles, runtimePackages, injectedPackages = [], assets }) {
  assertRequiredAssets(assets.map(({ name }) => name));
  const peerDependencies = packageJson.peerDependencies ?? {};
  const externals = Object.fromEntries(Object.entries(metafiles).map(([target, metafile]) => [target, collectExternalImports(metafile)]));
  for (const [target, names] of Object.entries(externals)) {
    const unknown = names.filter((name) => !(name in peerDependencies));
    if (unknown.length) throw new Error(`Unknown ${target} external dependency (not declared as a peer): ${unknown.join(', ')}`);
  }

  const peers = Object.entries(peerDependencies).sort(([a], [b]) => a.localeCompare(b)).map(([name, range]) => ({
    name,
    range,
    optional: packageJson.peerDependenciesMeta?.[name]?.optional === true,
    hostExternal: externals.host.includes(name),
    clientExternal: externals.client.includes(name),
    appAsarVersion: runtimePackages[name]?.version ?? null,
  }));

  const bundled = collectBundledPackages(metafiles, packageLock.packages ?? {}, runtimePackages, injectedPackages);
  const assetRecords = assets.map(({ name, contents }) => ({
    path: name.replaceAll('\\', '/'),
    bytes: contents.byteLength,
    sha256: sha256(contents),
  }));
  return {
    format: 'dsh-workbench-release-provenance',
    formatVersion: 1,
    sbomStandard: null,
    sbomNote: 'Project-specific build provenance; this is not an SPDX or CycloneDX SBOM.',
    package: { name: packageJson.name, version: packageJson.version, declaredLicense: packageJson.license ?? null },
    source: {
      commit: source.commit,
      commitTree: source.commitTree,
      dirty: source.dirty,
      changedFiles: [...source.changedFiles].sort(),
    },
    build: {
      startedAt: build.startedAt,
      completedAt: build.completedAt,
      node: build.node,
      esbuild: build.esbuild,
      ...(build.liveUpdateProtocol ? { liveUpdateProtocol: build.liveUpdateProtocol } : {}),
      ...(build.liveUpdateQueueProtocol ? { liveUpdateQueueProtocol: build.liveUpdateQueueProtocol } : {}),
      ...(build.liveUpdateRotationProtocol ? { liveUpdateRotationProtocol: build.liveUpdateRotationProtocol } : {}),
      targets: build.targets,
      lockfileVersion: packageLock.lockfileVersion,
    },
    dependencies: { bundled, hostPeerContracts: peers, externals },
    assets: assetRecords,
  };
}

function assertRequiredAssets(assets) {
  const unknown = assets.filter((name) => !requiredAssets.includes(name));
  if (unknown.length) throw new Error(`Release provenance contains unsupported package assets: ${unknown.join(', ')}`);
  if (new Set(assets).size !== assets.length) throw new Error('Release provenance contains duplicate output asset paths.');
  const missing = requiredAssets.filter((name) => !assets.includes(name));
  if (missing.length) throw new Error(`Release provenance is missing required package assets: ${missing.join(', ')}`);
}

export function writeReleaseProvenance(filePath, manifest) {
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(filePath, bytes);
  fs.writeFileSync(`${filePath}.sha256`, `${sha256(bytes)}  ${path.basename(filePath)}\n`, 'utf8');
}

export function verifyReleaseProvenance(filePath) {
  const directory = path.dirname(filePath);
  return verifyReleaseProvenanceBytes(
    readEvidenceFile(filePath),
    readEvidenceFile(`${filePath}.sha256`),
    (asset) => readEvidenceFile(path.resolve(directory, asset)),
  );
}

export function verifyReleaseProvenanceBytes(bytes, sidecar, readAsset) {
  const expected = sidecar.toString('utf8').trim().split(/\s+/)[0];
  if (sha256(bytes) !== expected) throw new Error('Release provenance manifest checksum does not match.');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.format !== 'dsh-workbench-release-provenance' || manifest.formatVersion !== 1 || manifest.sbomStandard !== null) {
    throw new Error('Unsupported or mislabeled release provenance format.');
  }
  if (!Array.isArray(manifest.assets)) throw new Error('Release provenance has no asset list.');
  if (manifest.assets.some((asset) => !asset || typeof asset.path !== 'string')) throw new Error('Release provenance contains an invalid asset record.');
  assertRequiredAssets(manifest.assets.map(({ path: assetPath }) => assetPath));
  for (const asset of manifest.assets) {
    if (!asset.path || path.isAbsolute(asset.path) || asset.path.split(/[\\/]/).includes('..')) throw new Error(`Unsafe asset path in release provenance: ${asset.path}`);
    const contents = readAsset(asset.path);
    if (contents.byteLength !== asset.bytes || sha256(contents) !== asset.sha256) throw new Error(`Release asset integrity check failed: ${asset.path}`);
  }
  return manifest;
}
