import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyReleaseProvenance } from './release-provenance.mjs';
import { hashPluginRootContract } from './safe-start-layout.mjs';
import { coldSchemaEffect } from '../src/shared/update-schema.mjs';
import { RELEASE_OWNER as OWNER, RELEASE_REPO as REPO, updateBaselineLabel } from '../src/shared/release-source.mjs';
import { developmentDistPath, mainRepositoryRoot, pluginRoot, releaseArtifactDir, releaseOutputPath } from './artifact-paths.mjs';

const PLUGIN_PREFIX = 'plugins/dsh-workbench/';
const PLUGIN_NAME = '@local/dsh-workbench';
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const FILES = ['index.mjs', 'client.bundle.js', 'native-archive-metadata.py', 'release-provenance.json', 'release-provenance.json.sha256'];
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  return crc >>> 0;
});
const crc32 = (bytes) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function encodeUpdateZip(files, { symlinkNames = [] } = {}) {
  const localRecords = [];
  const centralRecords = [];
  let offset = 0;
  for (const [name, contentsValue] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const contents = Buffer.from(contentsValue);
    const compressed = deflateRawSync(contents, { level: 9 });
    const checksum = crc32(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localRecords.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    const mode = symlinkNames.includes(name) ? 0o120777 : 0o100600;
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralRecords.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centralRecords.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  const bytes = Buffer.concat([...localRecords, ...centralRecords, end]);
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new Error('update-package-too-large');
  return bytes;
}

function readTaggedPlugin(repositoryPath, commit, includeLayout) {
  const relativePaths = ['package.json', 'src/release/current.json'];
  if (includeLayout) relativePaths.push('cordis.patch.yml', 'locale');
  const options = { cwd: repositoryPath, windowsHide: true, maxBuffer: 1024 * 1024 };
  const records = execFileSync('git', ['ls-tree', '-rz', '--full-tree', commit, '--',
    ...relativePaths.map(name => PLUGIN_PREFIX + name)], options).toString('utf8').split('\0').filter(Boolean);
  const files = new Map();
  for (const record of records) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t([^\r\n]+)$/u.exec(record);
    if (!match || !match[2].startsWith(PLUGIN_PREFIX)) throw new Error('update-package-tag-file-invalid');
    files.set(match[2].slice(PLUGIN_PREFIX.length), match[1]);
  }
  const locales = [...files.keys()].filter(name => name.startsWith('locale/')).map(name => name.slice('locale/'.length));
  if (includeLayout && (!locales.length || locales.some(name => name.includes('/')))) throw new Error('update-package-tag-file-invalid');
  const read = (name) => {
    const object = files.get(name);
    if (!object) throw new Error('update-package-tag-file-invalid');
    return execFileSync('git', ['cat-file', 'blob', object], options);
  };
  return { read, locales };
}

function safeInstallPolicy(evidence, provenance, dshCompatibility, rootContractHash) {
  const { previous, candidate, restored } = evidence;
  const effect = evidence.databaseSchemaEffect ?? 'none';
  const migration = coldSchemaEffect(effect);
  const checkpoints = [previous, candidate, restored];
  if (evidence.dshCompatibility !== dshCompatibility || evidence.fixtureOnly !== true
    || (effect !== 'none' && !migration)
    || checkpoints.some((entry) => !entry || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(entry.version ?? '')
      || !/^[a-f0-9]{40}$/.test(entry.commit ?? '') || !/^[a-f0-9]{64}$/.test(entry.schemaHash ?? '')
      || !/^[a-f0-9]{64}$/.test(entry.dataHash ?? '') || entry.integrity !== 'ok' || entry.foreignKeys !== 0
      || entry.rootContractHash !== rootContractHash)
    || candidate.version !== provenance.package.version || candidate.commit !== provenance.source.commit
    || restored.version !== previous.version || restored.commit !== previous.commit
    || candidate.version === previous.version || candidate.commit === previous.commit
    || (effect === 'none' && checkpoints.some((entry) => entry.schemaHash !== previous.schemaHash || entry.dataHash !== previous.dataHash))
    || (migration && (!/^[a-f0-9]{64}$/.test(evidence.migratedSchemaHash ?? '')
      || evidence.migratedSchemaHash === previous.schemaHash
      || !/^[a-f0-9]{64}$/.test(previous.liveUpdateDataHash ?? '')
      || previous[migration.reportPrefix + 'Tables'] !== 0
      || [candidate, restored].some(entry => entry[migration.reportPrefix + 'Tables'] !== migration.tables)
      || candidate.rowCount !== previous.rowCount || restored.rowCount !== previous.rowCount
      || candidate.schemaHash !== evidence.migratedSchemaHash || restored.schemaHash !== evidence.migratedSchemaHash
      || [candidate, restored].some((entry) => entry[migration.reportPrefix + 'BaselineSchemaHash'] !== previous.schemaHash
        || entry[migration.reportPrefix + 'BaselineLiveDataHash'] !== previous.liveUpdateDataHash)))) {
    throw new Error('update-safe-install-evidence-invalid');
  }
  return {
    formatVersion: 1,
    databaseSchemaEffect: effect,
    onFailure: 'asset-only-rollback-preserve-database',
    schemaHash: previous.schemaHash,
    ...(migration ? { migratedSchemaHash: evidence.migratedSchemaHash } : {}),
    previousVersion: previous.version,
    previousCommit: previous.commit,
    rootContractHash,
  };
}

export function buildUpdatePackage({ distPath, channel, tagName, repositoryPath = mainRepositoryRoot(), safeInstallEvidence = null }) {
  if (typeof distPath !== 'string' || !path.isAbsolute(distPath) || typeof repositoryPath !== 'string' || !path.isAbsolute(repositoryPath)
    || !['stable', 'test'].includes(channel)
    || typeof tagName !== 'string' || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(tagName)) {
    throw new Error('update-package-arguments-invalid');
  }
  const version = tagName.slice(1);
  const prerelease = version.includes('-');
  if ((channel === 'stable' && prerelease) || (channel === 'test' && !prerelease)) {
    throw new Error('update-package-channel-version-mismatch');
  }
  const root = fs.realpathSync(distPath);
  const rootStat = fs.lstatSync(distPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('update-package-dist-invalid');
  const formalDists = [path.join(pluginRoot, 'dist'), path.join(repositoryPath, 'plugins/dsh-workbench/dist')].map((value) => path.resolve(value));
  if (formalDists.some((formalDist) => path.resolve(root) === formalDist
    || (fs.existsSync(formalDist) && path.resolve(root) === fs.realpathSync(formalDist)))) {
    throw new Error('update-package-formal-dist-forbidden');
  }
  const provenancePath = path.join(root, 'release-provenance.json');
  const provenance = verifyReleaseProvenance(provenancePath);
  if (provenance.package?.name !== PLUGIN_NAME || provenance.package?.version !== version || provenance.source?.dirty !== false) {
    throw new Error('update-package-provenance-invalid');
  }
  const taggedCommit = execFileSync('git', ['rev-parse', '--verify', `${tagName}^{commit}`], { cwd: repositoryPath, encoding: 'utf8' }).trim();
  const taggedTree = execFileSync('git', ['rev-parse', '--verify', `${tagName}^{tree}`], { cwd: repositoryPath, encoding: 'utf8' }).trim();
  if (taggedCommit !== provenance.source.commit || taggedTree !== provenance.source.commitTree) throw new Error('update-package-tag-does-not-match-built-commit');
  const tagged = readTaggedPlugin(repositoryPath, taggedCommit, safeInstallEvidence != null);
  const taggedPackage = JSON.parse(tagged.read('package.json'));
  if (taggedPackage.name !== PLUGIN_NAME || taggedPackage.version !== version) throw new Error('update-package-channel-version-mismatch');
  const { dshCompatibility } = JSON.parse(tagged.read('src/release/current.json'));
  if (typeof dshCompatibility !== 'string' || !dshCompatibility.trim()) throw new Error('update-package-tag-file-invalid');
  const installPolicy = safeInstallEvidence == null ? null : safeInstallPolicy(safeInstallEvidence, provenance, dshCompatibility,
    hashPluginRootContract(tagged.read, tagged.locales));
  const files = Object.create(null);
  for (const name of FILES) {
    const filePath = path.join(root, name);
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || !fs.realpathSync(filePath).startsWith(`${root}${path.sep}`)) throw new Error('update-package-file-invalid');
    files[name] = fs.readFileSync(filePath);
  }
  const manifest = {
    format: 'dsh-workbench-update',
    formatVersion: 1,
    package: { name: PLUGIN_NAME, version },
    channel,
    dshCompatibility,
    ...(installPolicy ? { installPolicy } : {}),
    source: {
      provider: 'github-releases', owner: OWNER, repo: REPO, tagName,
      releaseUrl: `https://github.com/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(tagName)}`,
    },
    assets: ['index.mjs', 'client.bundle.js', 'native-archive-metadata.py'].map((name) => ({
      path: name, bytes: files[name].byteLength, sha256: sha256(files[name]),
    })),
  };
  files['update-manifest.json'] = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const archive = encodeUpdateZip(files);
  const fileName = coldSchemaEffect(installPolicy?.databaseSchemaEffect)
    ? `ai-workbench-update-from-${installPolicy.previousVersion}.zip` : 'ai-workbench-update.zip';
  return { archive, manifest, sha256: sha256(archive), fileName };
}

export function writeUpdatePackage({ distPath, channel, tagName, outputPath, repositoryPath, safeInstallEvidence }) {
  if (typeof outputPath !== 'string' || !path.isAbsolute(outputPath) || fs.existsSync(outputPath)) throw new Error('update-package-output-must-not-exist');
  const parent = fs.realpathSync(path.dirname(outputPath));
  if (path.resolve(parent, path.basename(outputPath)) !== path.resolve(outputPath)) throw new Error('update-package-output-invalid');
  const formalDists = [path.join(pluginRoot, 'dist'), path.join(repositoryPath ?? mainRepositoryRoot(), 'plugins/dsh-workbench/dist')]
    .map((value) => path.resolve(value));
  if (formalDists.some((formalDist) => parent === formalDist || parent.startsWith(`${formalDist}${path.sep}`))) {
    throw new Error('update-package-formal-dist-forbidden');
  }
  const result = buildUpdatePackage({ distPath, channel, tagName, repositoryPath, safeInstallEvidence });
  if (coldSchemaEffect(result.manifest.installPolicy?.databaseSchemaEffect) && path.basename(outputPath) !== result.fileName) {
    throw new Error('update-package-output-name-invalid');
  }
  fs.writeFileSync(outputPath, result.archive, { flag: 'wx', mode: 0o600 });
  return { ...result, outputPath };
}

function parseArgs(args) {
  const required = ['--channel', '--tag'];
  const values = Object.create(null);
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (!['--dist', '--channel', '--tag', '--output', '--safe-install-evidence'].includes(key) || !args[index + 1] || Object.hasOwn(values, key)) throw new Error('update-package-arguments-invalid');
    values[key] = args[index + 1];
  }
  if (!required.every((key) => Object.hasOwn(values, key))) throw new Error('usage: node scripts/package-update.mjs --channel stable|test --tag vX.Y.Z[-pre] [--dist <absolute-verified-dist>] [--output <absolute-new-zip-path>] [--safe-install-evidence <absolute-json-path>]');
  return values;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const evidencePath = args['--safe-install-evidence'];
    if (evidencePath && (!path.isAbsolute(evidencePath) || fs.statSync(evidencePath).size > 32 * 1024)) throw new Error('update-safe-install-evidence-path-invalid');
    const repositoryPath = mainRepositoryRoot();
    const commit = execFileSync('git', ['rev-parse', '--verify', `${args['--tag']}^{commit}`], { cwd: repositoryPath, encoding: 'utf8', windowsHide: true }).trim();
    const version = args['--tag'].slice(1);
    const safeInstallEvidence = evidencePath ? JSON.parse(fs.readFileSync(evidencePath, 'utf8')) : null;
    const defaultFileName = coldSchemaEffect(safeInstallEvidence?.databaseSchemaEffect)
      ? `ai-workbench-update-from-${safeInstallEvidence.previous?.version}.zip` : 'ai-workbench-update.zip';
    const directory = releaseArtifactDir(version, commit, repositoryPath);
    const outputPath = releaseOutputPath(directory, args['--output'] ?? path.join(directory, defaultFileName));
    const distPath = args['--dist'] ?? developmentDistPath(repositoryPath);
    const result = writeUpdatePackage({ distPath, channel: args['--channel'], tagName: args['--tag'], outputPath, repositoryPath, safeInstallEvidence });
    process.stdout.write(`${result.fileName} ${result.archive.byteLength} bytes sha256:${result.sha256}\n`);
    if (result.manifest.installPolicy) {
      const policy = result.manifest.installPolicy;
      const coldOnly = Boolean(coldSchemaEffect(policy.databaseSchemaEffect));
      const label = coldOnly
        ? `workbench-cold-from:${policy.previousVersion}/${policy.previousCommit}/${result.manifest.dshCompatibility}`
        : updateBaselineLabel(policy, result.manifest.dshCompatibility);
      process.stdout.write(`release-asset-label=${label}\n`);
      if (coldOnly) process.stdout.write('live-update-eligible=false\n');
    }
  } catch (error) {
    process.stderr.write(`${error?.message ?? 'update-package-failed'}\n`);
    process.exitCode = 1;
  }
}
