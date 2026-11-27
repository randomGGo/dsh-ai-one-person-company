import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash, INSTALL_ASSETS, requireDirectory, requireFile, samePath } from '../../scripts/safe-start-layout.mjs';
import { verifyReleaseProvenanceBytes } from '../../scripts/release-provenance.mjs';

const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const versionText = (value) => typeof value === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(value) ? value : null;
const dependencyName = (value) => typeof value === 'string' && value.length <= 160 && /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(value);
const rangeText = (value) => typeof value === 'string' && value.length <= 80 && /^[\w. ~^*=<>|+-]+$/.test(value) ? value : null;

function readFile(file, maximum) {
  requireFile(file, maximum);
  return fs.readFileSync(file);
}

function readInstalledFile(file, maximum = 48 * 1024 * 1024) {
  // pnpm may hard-link files when installing a local package. This reader only reports verified evidence.
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum
    || !samePath(fs.realpathSync(file), file)) throw new Error('installed-release-file-layout-invalid');
  const bytes = fs.readFileSync(file);
  if (bytes.length !== stat.size) throw new Error('installed-release-file-changed');
  return bytes;
}

function readBuild(directory, expectedVersion, read = readFile) {
  requireDirectory(directory);
  const files = new Map(INSTALL_ASSETS.map((name) => [name, read(path.join(directory, name),
    name === 'release-provenance.json' ? 2 * 1024 * 1024 : name.endsWith('.sha256') ? 1024 : undefined)]));
  const bytes = files.get('release-provenance.json');
  const provenance = verifyReleaseProvenanceBytes(bytes, files.get('release-provenance.json.sha256'), (name) => files.get(name));
  if (provenance.package?.name !== '@local/dsh-workbench' || provenance.package.version !== expectedVersion) throw new Error('update-provenance-mismatch');
  const buildTime = provenance.build?.startedAt ?? provenance.build?.completedAt;
  const time = typeof buildTime === 'string' ? Date.parse(buildTime) : NaN;
  return {
    version: expectedVersion,
    commit: typeof provenance.source?.commit === 'string' && /^[a-f0-9]{40}$/.test(provenance.source.commit) ? provenance.source.commit : null,
    buildTime: Number.isFinite(time) ? new Date(time).toISOString() : null,
    dirty: typeof provenance.source?.dirty === 'boolean' ? provenance.source.dirty : null,
    declaredLicense: rangeText(provenance.package.declaredLicense),
    provenanceSha256: hash(bytes),
    assets: provenance.assets.map(({ path: name, sha256, bytes }) => ({ name, bytes, sha256 })),
    bundled: (Array.isArray(provenance.dependencies?.bundled) ? provenance.dependencies.bundled : []).slice(0, 150)
      .filter((item) => dependencyName(item?.name) && rangeText(item.version))
      .map((item) => ({ name: item.name, version: item.version,
        source: item.source === 'dsh-app-asar-package-metadata' ? 'dsh-app-asar'
          : item.source === 'package-lock-and-esbuild-metafile' ? 'lockfile' : null })),
    hostPeers: (Array.isArray(provenance.dependencies?.hostPeerContracts) ? provenance.dependencies.hostPeerContracts : []).slice(0, 150)
      .filter((item) => dependencyName(item?.name) && rangeText(item.range))
      .map((item) => ({ name: item.name, range: item.range, bundledVersion: rangeText(item.appAsarVersion), optional: item.optional === true })),
  };
}

export function readInstalledReleaseEvidence({ hostUrl, currentVersion, runningBuildTime }) {
  if (!hostUrl || !runningBuildTime) return { status: 'unavailable' };
  try {
    const host = fs.realpathSync(fileURLToPath(hostUrl));
    const directory = path.dirname(host);
    if (path.basename(host) !== 'index.mjs' || path.basename(directory) !== 'dist') return { status: 'unavailable' };
    const build = readBuild(directory, currentVersion, readInstalledFile);
    if (build.buildTime !== runningBuildTime) return { status: 'different-build' };
    return { status: 'verified-on-disk', build };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'unavailable' : 'verification-failed' };
  }
}

function readStaged({ stageRoot, staged, expectedDirectory }) {
  if (!staged) return null;
  if (!expectedDirectory) return { status: 'verification-failed' };
  try {
    const directory = fs.realpathSync(expectedDirectory);
    const expected = path.join(fs.realpathSync(stageRoot), path.basename(expectedDirectory));
    if (!samePath(directory, expected) || typeof staged.path !== 'string' || !samePath(staged.path, expectedDirectory)) {
      return { status: 'verification-failed' };
    }
    requireDirectory(stageRoot);
    const build = readBuild(directory, staged.version);
    const bytes = readFile(path.join(directory, 'update-manifest.json'), 256 * 1024);
    const recorded = staged.receipt;
    if (!recorded) return { status: 'legacy-record', build };
    const { manifestSha256, provenanceSha256, zipSha256, zipBytes, tag, dshCompatibility, reviewedRecovery } = recorded;
    if (!isHash(zipSha256) || !Number.isSafeInteger(zipBytes) || zipBytes < 1 || zipBytes > 32 * 1024 * 1024
      || manifestSha256 !== hash(bytes) || provenanceSha256 !== build.provenanceSha256) return { status: 'verification-failed' };
    const manifest = JSON.parse(bytes);
    if (manifest.source?.tagName !== tag || !/^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(tag ?? '')
      || !versionText(dshCompatibility) || manifest.dshCompatibility !== dshCompatibility || manifest.channel !== staged.channel
      || manifest.package?.version !== staged.version) return { status: 'verification-failed' };
    if (!Array.isArray(manifest.assets) || manifest.assets.length !== build.assets.length || build.assets.some((asset) =>
      !manifest.assets.some((entry) => entry?.path === asset.name && entry.sha256 === asset.sha256 && entry.bytes === asset.bytes))) {
      return { status: 'verification-failed' };
    }
    let retainedArchive = false;
    if (staged.archiveDigest) {
      const original = readFile(path.join(directory, 'release-source.zip'), 32 * 1024 * 1024);
      if (staged.archiveDigest !== `sha256:${zipSha256}` || original.length !== zipBytes || hash(original) !== zipSha256) return { status: 'verification-failed' };
      retainedArchive = true;
    }
    return { status: 'matches-staging-receipt', build, tag, dshCompatibility, zipSha256, zipBytes,
      retainedArchive, reviewedRecovery: reviewedRecovery === true && manifest.installPolicy?.formatVersion === 1 };
  } catch {
    return { status: 'verification-failed' };
  }
}

function readLastSafeStart(stateDir, stagedDigest) {
  try {
    const file = path.join(stateDir, 'safe-start', 'active.json');
    const record = JSON.parse(readFile(file, 32 * 1024));
    if (record.formatVersion !== 1 || !['prepared', 'verifying', 'awaiting-shutdown', 'accepted', 'rolled-back'].includes(record.phase)) return null;
    const recoveryBlock = record.phase === 'awaiting-shutdown'
      && ['schema-changed', 'database-check-failed', 'boot-configuration-changed', 'plugin-layout-changed',
        'host-installation-changed', 'assets-unverified'].includes(record.recoveryBlock) ? record.recoveryBlock : null;
    const rolledBackStage = record.phase === 'rolled-back' && record.archiveDigest === stagedDigest
      && /^sha256:[a-f0-9]{64}$/.test(stagedDigest ?? '');
    return { phase: record.phase, previousVersion: versionText(record.previousVersion), nextVersion: versionText(record.nextVersion),
      ...(rolledBackStage ? { rolledBackStageArchiveDigest: stagedDigest } : {}),
      ...(recoveryBlock ? { recoveryBlock } : {}) };
  } catch { return null; }
}

export function readReleasePackageEvidence(options) {
  const staged = readStaged(options);
  return {
    installed: readInstalledReleaseEvidence(options),
    staged: staged ? { ...staged, version: versionText(options.staged.version), channel: options.staged.channel,
      receivedAt: options.staged.receivedAt ?? null,
      receiptIdentity: options.staged.receipt ? {
        manifestSha256: isHash(options.staged.receipt.manifestSha256) ? options.staged.receipt.manifestSha256 : null,
        zipSha256: isHash(options.staged.receipt.zipSha256) ? options.staged.receipt.zipSha256 : null,
      } : null } : null,
    lastSafeStart: readLastSafeStart(options.stateDir, options.staged?.archiveDigest),
  };
}
