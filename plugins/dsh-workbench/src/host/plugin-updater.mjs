import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { verifyReleaseProvenance, verifyReleaseProvenanceBytes } from '../../scripts/release-provenance.mjs';
import { readInstalledReleaseEvidence, readReleasePackageEvidence } from './release-package-evidence.mjs';
import { RELEASE_OWNER as OWNER, RELEASE_REPO as REPO, RELEASE_REPOSITORY, UPDATE_BASELINE_LABEL_PREFIX } from '../shared/release-source.mjs';

const FORMAT = 'dsh-workbench-update';
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 48 * 1024 * 1024;
const UPDATE_ASSET = 'ai-workbench-update.zip';
const COLD_UPDATE_BASELINE_LABEL_PREFIX = 'workbench-cold-from:';
const AUTHENTICATED_ARCHIVE = 'release-source.zip';
const OFFLINE_ARCHIVE = 'offline-source.zip';
const ALLOWED_FILES = new Set([
  'update-manifest.json', 'release-provenance.json', 'release-provenance.json.sha256',
  'index.mjs', 'client.bundle.js', 'native-archive-metadata.py',
]);
const ENTRY_LIMITS = {
  'update-manifest.json': 256 * 1024,
  'release-provenance.json': 2 * 1024 * 1024,
  'release-provenance.json.sha256': 1024,
};
const STATE_FILE = 'update-state.json';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STABLE_NOTICE_INTERVAL_MS = 60 * 1000;
const NOTICE_ONLY = Symbol('notice-only');
const CHECKING_MESSAGE = '正在检查所选渠道的更新。';
const RELEASE_PAGE_SIZE = 10;
const MAX_COMPATIBILITY_PAGES = 5;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stageFolderName = (version, channel, digest) => `${version}-${channel}${digest ? `-release-${digest.slice(7, 23)}` : ''}`;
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
const releaseApi = (pathPart) => `https://api.github.com/repos/${OWNER}/${REPO}/releases${pathPart}`;
const firstReleasePage = `?per_page=${RELEASE_PAGE_SIZE}`;
const STABLE_VERSION_NOTICE = `https://raw.githubusercontent.com/${RELEASE_REPOSITORY}/main/updates/stable.json`;

function nextPatchTag(version) {
  const patch = /^(\d+\.\d+\.)(\d+)$/.exec(version);
  return patch && `v${patch[1]}${BigInt(patch[2]) + 1n}`;
}

function transportError(error, signal) {
  const reason = signal.aborted ? signal.reason : error;
  return new Error(reason?.name === 'TimeoutError' ? 'update-network-timeout' : 'update-network-unavailable', { cause: error });
}

async function requestRelease(fetchImpl, url, options) {
  try {
    return await fetchImpl(url, options);
  } catch (error) {
    throw transportError(error, options.signal);
  }
}

function safeJson(bytes) {
  try { return JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new Error('update-invalid-json'); }
}

function validVersion(value) {
  return typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value)
    && !value.slice(value.indexOf('-') + 1).split('.').some((id) => /^0\d+$/.test(id));
}

function compareVersions(left, right) {
  const parse = (value) => {
    const dash = value.indexOf('-');
    return { core: (dash < 0 ? value : value.slice(0, dash)).split('.').map(BigInt),
      prerelease: dash < 0 ? null : value.slice(dash + 1).split('.') };
  };
  const a = parse(left); const b = parse(right);
  const cmp = (x, y) => x === y ? 0 : x > y ? 1 : -1;
  for (let i = 0; i < 3; i += 1) if (a.core[i] !== b.core[i]) return cmp(a.core[i], b.core[i]);
  if (!a.prerelease || !b.prerelease) return a.prerelease === b.prerelease ? 0 : a.prerelease ? -1 : 1;
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i += 1) {
    const x = a.prerelease[i]; const y = b.prerelease[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x); const yn = /^\d+$/.test(y);
    return xn && yn ? cmp(BigInt(x), BigInt(y)) : xn !== yn ? (xn ? -1 : 1) : cmp(x, y);
  }
  return cmp(a.prerelease.length, b.prerelease.length);
}

function freshCheck() {
  return { lastCheckAt: null, lastCheckAtBasis: null, lastCheckOutcome: null, latest: null, latestPublished: null };
}

function freshState() {
  return { schemaVersion: 1, channel: 'stable', ...freshCheck(), releaseRetryAt: null,
    channelChecks: {}, staged: null, lastRejection: null, knownReleaseAssets: [], message: '尚未检查发行源。' };
}

function readCheck(value, channel, now) {
  const lastCheckAt = typeof value?.lastCheckAt === 'string' && Number.isFinite(Date.parse(value.lastCheckAt))
    && Date.parse(value.lastCheckAt) <= now ? value.lastCheckAt : null;
  const outcome = value?.lastCheckOutcome;
  const lastCheckOutcome = outcome === 'checking' ? 'interrupted'
    : ['checked', 'failed', 'cancelled', 'interrupted'].includes(outcome) ? outcome : null;
  const latest = value?.latest;
  const knownLatest = latest?.channel === channel && validVersion(latest.version)
    && typeof latest.tag === 'string' && latest.tag.replace(/^v/, '') === latest.version
    && ['up-to-date', 'available', 'downloaded-and-verified'].includes(latest.status);
  const published = value?.latestPublished;
  const knownPublished = published?.channel === channel && validVersion(published.version);
  return { lastCheckAt, lastCheckAtBasis: lastCheckAt ? value.lastCheckAtBasis === 'attempt-start' ? 'attempt-start' : 'legacy-recorded-time' : null,
    lastCheckOutcome, latest: knownLatest ? latest : null,
    latestPublished: knownPublished ? { version: published.version, channel,
      ...(channel === 'stable' && published.source === 'notice' && !published.version.includes('-') ? { source: 'notice' } : {}) } : null };
}

function validatePublishedRelease(release, channel) {
  if (!release || release.draft === true || typeof release.tag_name !== 'string'
    || !validVersion(release.tag_name.replace(/^v/, ''))) throw new Error('update-release-invalid');
  if ((channel === 'stable' && release.prerelease === true) || (channel === 'test' && release.prerelease !== true)) throw new Error('update-channel-mismatch');
  const tag = release.tag_name;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,100}$/.test(tag)) throw new Error('update-release-invalid');
  if (release.html_url !== `https://github.com/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(tag)}`) throw new Error('update-release-origin-mismatch');
  return { tag, version: tag.replace(/^v/, ''), releaseUrl: release.html_url };
}

function validateReleaseMetadata(release, channel, assetName = UPDATE_ASSET) {
  const published = validatePublishedRelease(release, channel);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const matches = assets.filter((item) => item?.name === assetName && item.state === 'uploaded');
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0].size) || matches[0].size < 1 || matches[0].size > MAX_ARCHIVE_BYTES
    || !Number.isSafeInteger(matches[0].id)) throw new Error('update-release-asset-missing');
  const digest = matches[0].digest;
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('update-release-digest-missing');
  const asset = matches[0];
  let baseline = null;
  const coldOnly = typeof asset.label === 'string' && asset.label.startsWith(COLD_UPDATE_BASELINE_LABEL_PREFIX);
  const baselinePrefix = coldOnly ? COLD_UPDATE_BASELINE_LABEL_PREFIX : UPDATE_BASELINE_LABEL_PREFIX;
  if (typeof asset.label === 'string' && (coldOnly || asset.label.startsWith(UPDATE_BASELINE_LABEL_PREFIX))) {
    const [version, commit, dshCompatibility, ...extra] = asset.label.slice(baselinePrefix.length).split('/');
    if (extra.length || !validVersion(version) || !/^[a-f0-9]{40}$/.test(commit ?? '') || !validVersion(dshCompatibility)
      || compareVersions(version, published.version) >= 0) throw new Error('update-release-baseline-invalid');
    baseline = { version, commit, dshCompatibility, ...(coldOnly ? { coldOnly: true } : {}) };
  }
  return { ...published, asset, baseline };
}

function releaseResponseError(response) {
  const status = response?.status;
  const retryAfter = response?.headers?.get?.('retry-after');
  const exhausted = response?.headers?.get?.('x-ratelimit-remaining') === '0';
  if (status === 429 || (status === 403 && (exhausted || /^\d+$/u.test(retryAfter ?? '')))) {
    return Object.assign(new Error('update-release-rate-limited'), {
      retrySeconds: /^\d+$/u.test(retryAfter ?? '') ? Number(retryAfter) : 0,
      resetSeconds: exhausted ? Number(response.headers.get('x-ratelimit-reset')) : 0,
    });
  }
  return new Error(`update-http-${status ?? 'failed'}`);
}

function nextReleaseRetryAt(error, currentTime) {
  const retryTimes = [currentTime + error.retrySeconds * 1000, error.resetSeconds * 1000]
    .filter(time => time > currentTime && time <= 8.64e15);
  return new Date(retryTimes.length ? Math.max(...retryTimes) : currentTime + 60_000).toISOString();
}

async function readResponseBytes(response, maxBytes, signal, onProgress = null) {
  if (signal.aborted) throw transportError(signal.reason, signal);
  if (!response?.ok) throw releaseResponseError(response);
  const length = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(length) && length > maxBytes) throw new Error('update-download-too-large');
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    let cancellation;
    const cancel = () => { cancellation ??= reader.cancel(signal.reason).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      while (true) {
        const { done, value } = await reader.read().catch(error => { throw transportError(error, signal); });
        if (signal.aborted) throw transportError(signal.reason, signal);
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error('update-download-too-large');
        }
        chunks.push(Buffer.from(value));
        onProgress?.(size);
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      await cancellation;
      reader.releaseLock();
    }
    return Buffer.concat(chunks, size);
  }
  const bytes = Buffer.from(await response.arrayBuffer().catch(error => { throw transportError(error, signal); }));
  if (signal.aborted) throw transportError(signal.reason, signal);
  if (bytes.byteLength > maxBytes) throw new Error('update-download-too-large');
  return bytes;
}

function zipEntryBytes(yauzl, archiveBytes, signal) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(archiveBytes, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(new Error('update-zip-invalid'));
      const files = new Map();
      let total = 0;
      let settled = false;
      const fail = (reason) => {
        if (settled) return;
        settled = true;
        zip.close();
        reject(new Error(reason));
      };
      zip.on('error', () => fail('update-zip-invalid'));
      zip.on('entry', (entry) => {
        if (signal.aborted) return fail('update-operation-cancelled');
        const name = entry.fileName;
        const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
        if (name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')
          || name.endsWith('/') || !ALLOWED_FILES.has(name) || files.has(name)) return fail('update-zip-file-not-allowed');
        const entryType = unixMode & 0xf000;
        if ((entryType && entryType !== 0x8000) || (entry.generalPurposeBitFlag & 1)) return fail('update-zip-special-file');
        const entryLimit = ENTRY_LIMITS[name] ?? MAX_ENTRY_BYTES;
        if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 || entry.uncompressedSize > entryLimit
          || !Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 0 || entry.compressedSize > MAX_ARCHIVE_BYTES) return fail('update-zip-entry-too-large');
        if (![0, 8].includes(entry.compressionMethod)) return fail('update-zip-invalid');
        total += entry.uncompressedSize;
        if (total > MAX_EXTRACTED_BYTES) return fail('update-zip-total-too-large');
        const readRaw = (streamError, stream) => {
          if (streamError) return fail('update-zip-invalid');
          const chunks = [];
          let size = 0;
          stream.on('data', (chunk) => {
            size += chunk.length;
            if (size > entry.compressedSize || size > MAX_ARCHIVE_BYTES) {
              stream.destroy();
              fail('update-zip-entry-too-large');
              return;
            }
            if (!signal.aborted) chunks.push(chunk);
          });
          stream.on('error', () => fail('update-zip-invalid'));
          stream.on('end', () => {
            if (settled) return;
            if (signal.aborted) return fail('update-operation-cancelled');
            if (size !== entry.compressedSize) return fail('update-zip-size-mismatch');
            let contents = Buffer.concat(chunks, size);
            if (entry.compressionMethod === 8) {
              try { contents = inflateRawSync(contents, { maxOutputLength: Math.max(1, Math.min(entry.uncompressedSize, entryLimit)) }); }
              catch (error) { return fail(error?.code === 'ERR_BUFFER_TOO_LARGE' ? 'update-zip-entry-too-large' : 'update-zip-invalid'); }
            }
            if (contents.byteLength !== entry.uncompressedSize) return fail('update-zip-size-mismatch');
            if (crc32(contents) !== entry.crc32) return fail('update-zip-crc-mismatch');
            files.set(name, contents);
            zip.readEntry();
          });
        };
        // Read bounded raw bytes: yauzl 2.x's internal inflater destroy is not a completion signal.
        if (entry.compressionMethod === 8) zip.openReadStream(entry, { decompress: false }, readRaw);
        else zip.openReadStream(entry, readRaw);
      });
      zip.on('end', () => {
        if (settled) return;
        if (signal.aborted) return fail('update-operation-cancelled');
        settled = true;
        zip.close();
        resolve(files);
      });
      if (signal.aborted) fail('update-operation-cancelled');
      else zip.readEntry();
    });
  });
}

function validateManifest(files, { currentVersion, dshCompatibility, channel, expectedSource, expectedDigest, allowColdOnly = false }) {
  if ([...files.keys()].length !== ALLOWED_FILES.size) throw new Error('update-package-files-incomplete');
  const manifest = safeJson(files.get('update-manifest.json'));
  if (manifest.format !== FORMAT || manifest.formatVersion !== 1 || manifest.package?.name !== '@local/dsh-workbench'
    || !validVersion(manifest.package?.version) || !['stable', 'test'].includes(manifest.channel) || !validVersion(manifest.dshCompatibility)) {
    throw new Error('update-manifest-invalid');
  }
  if (manifest.channel !== channel || manifest.dshCompatibility !== dshCompatibility) {
    throw Object.assign(new Error('update-manifest-invalid'), { rejection: {
      reason: manifest.channel !== channel ? 'channel-mismatch' : 'dsh-compatibility-mismatch',
      packageVersion: manifest.package.version, packageDshCompatibility: manifest.dshCompatibility, packageChannel: manifest.channel,
    } });
  }
  if (compareVersions(manifest.package.version, currentVersion) <= 0) throw new Error('update-not-newer');
  const source = manifest.source;
  if (source?.provider !== 'github-releases' || source.owner !== OWNER || source.repo !== REPO
    || typeof source.tagName !== 'string' || source.tagName.replace(/^v/, '') !== manifest.package.version
    || source.releaseUrl !== `https://github.com/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(source.tagName)}`) {
    throw new Error('update-release-origin-mismatch');
  }
  const claimed = new Map();
  if (!Array.isArray(manifest.assets)) throw new Error('update-manifest-invalid');
  for (const asset of manifest.assets) {
    if (!ALLOWED_FILES.has(asset?.path) || !Number.isSafeInteger(asset.bytes) || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)
      || claimed.has(asset.path)) throw new Error('update-manifest-invalid');
    claimed.set(asset.path, asset);
  }
  const required = ['index.mjs', 'client.bundle.js', 'native-archive-metadata.py'];
  if (required.some((name) => !claimed.has(name)) || claimed.size !== required.length) throw new Error('update-manifest-invalid');
  for (const [name, asset] of claimed) {
    const bytes = files.get(name);
    if (!bytes || bytes.byteLength !== asset.bytes || sha256(bytes) !== asset.sha256) throw new Error(`update-asset-integrity-failed:${name}`);
  }
  const actualOuterHash = expectedDigest ? expectedDigest.replace(/^sha256:/, '') : null;
  if (expectedSource && (expectedSource.tag !== source.tagName || expectedSource.version !== manifest.package.version)) throw new Error('update-release-metadata-mismatch');
  const baseline = expectedSource?.baseline;
  const policy = manifest.installPolicy;
  if (policy?.databaseSchemaEffect === 'ceo-storage-additive' && (!allowColdOnly || baseline?.coldOnly !== true)) {
    throw new Error('update-cold-only-route-required');
  }
  if (baseline?.coldOnly && !allowColdOnly) throw new Error('update-cold-only-route-required');
  if (baseline && (manifest.dshCompatibility !== baseline.dshCompatibility || policy?.formatVersion !== 1
    || !['none', 'ceo-storage-additive'].includes(policy.databaseSchemaEffect)
    || (policy.databaseSchemaEffect === 'ceo-storage-additive' && (!allowColdOnly
      || !/^[a-f0-9]{64}$/.test(policy.schemaHash ?? '') || !/^[a-f0-9]{64}$/.test(policy.migratedSchemaHash ?? '')
      || policy.migratedSchemaHash === policy.schemaHash))
    || (Boolean(baseline.coldOnly) !== (policy.databaseSchemaEffect === 'ceo-storage-additive'))
    || policy.onFailure !== 'asset-only-rollback-preserve-database'
    || policy.previousVersion !== baseline.version || policy.previousCommit !== baseline.commit)) {
    throw new Error('update-release-baseline-mismatch');
  }
  const provenance = files.get('release-provenance.json');
  const provenanceSidecar = files.get('release-provenance.json.sha256');
  if (!provenance || !provenanceSidecar) throw new Error('update-provenance-missing');
  if (expectedDigest && actualOuterHash !== sha256(files.__outerArchive)) throw new Error('update-release-digest-mismatch');
  return { manifest, provenance, provenanceSidecar };
}

async function importZip(archiveBytes, options, injectedZipReader, signal) {
  signal.throwIfAborted();
  if (!Buffer.isBuffer(archiveBytes) || archiveBytes.byteLength < 1 || archiveBytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error('update-download-too-large');
  let yauzl = injectedZipReader;
  try { if (!yauzl) yauzl = await import('yauzl'); } catch { throw new Error('update-zip-reader-unavailable'); }
  yauzl = yauzl.default ?? yauzl;
  signal.throwIfAborted();
  const files = await zipEntryBytes(yauzl, archiveBytes, signal);
  signal.throwIfAborted();
  files.__outerArchive = archiveBytes;
  const validated = validateManifest(files, { ...options, expectedDigest: options.expectedDigest });
  return { files, ...validated };
}

async function readPinnedFile(file, expected) {
  const handle = await fsp.open(file, 'r');
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.ino !== expected.ino || current.dev !== expected.dev
      || current.size !== expected.size || current.mtimeMs !== expected.mtimeMs) throw new Error('update-stage-file-changed');
    const bytes = Buffer.alloc(expected.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('update-stage-file-changed');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== expected.size || after.mtimeMs !== expected.mtimeMs || after.nlink !== 1) throw new Error('update-stage-file-changed');
    return bytes;
  } finally { await handle.close(); }
}

async function inspectStageArchive(stateDir, stageDir, archiveName = AUTHENTICATED_ARCHIVE) {
  let stageStat;
  try { stageStat = await fsp.lstat(stageDir); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) throw new Error('update-stage-path-invalid');
  const realStage = await fsp.realpath(stageDir);
  const expectedStage = path.join(await fsp.realpath(stateDir), 'update-staging', path.basename(stageDir));
  if (process.platform === 'win32' ? realStage.toLowerCase() !== expectedStage.toLowerCase() : realStage !== expectedStage) {
    throw new Error('update-stage-path-invalid');
  }
  const archivePath = path.join(stageDir, archiveName);
  let archiveStat;
  try { archiveStat = await fsp.lstat(archivePath); } catch (error) {
    if (error.code === 'ENOENT') return { stageStat, archivePath, archiveStat: null };
    throw error;
  }
  if (!archiveStat.isFile() || archiveStat.nlink !== 1) throw new Error('update-stage-path-invalid');
  return { stageStat, archivePath, archiveStat };
}

async function readMatchingStageArchive(inspected, digest, size) {
  if (inspected?.archiveStat?.size !== size) return null;
  const bytes = await readPinnedFile(inspected.archivePath, inspected.archiveStat);
  return `sha256:${sha256(bytes)}` === digest ? bytes : null;
}

export async function readGitHubReleaseByTag(tag, { fetchImpl, signal, responses }) {
  const response = await requestRelease(fetchImpl, releaseApi(`/tags/${encodeURIComponent(tag)}`), {
    signal, redirect: 'error', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
  });
  responses?.add(response);
  if (response.url && new URL(response.url).hostname !== 'api.github.com') throw new Error('update-release-origin-mismatch');
  return safeJson(await readResponseBytes(response, 1024 * 1024, signal));
}

async function readTaggedRelease(fetchImpl, tag, channel, signal, responses, assetName) {
  const release = validateReleaseMetadata(await readGitHubReleaseByTag(tag, { fetchImpl, signal, responses }), channel, assetName);
  if (release.tag !== tag) throw new Error('update-release-metadata-mismatch');
  return release;
}

async function downloadReleaseArchive(fetchImpl, release, signal, responses, onProgress = null) {
  const url = releaseApi(`/assets/${release.asset.id}`);
  const options = { headers: { accept: 'application/octet-stream', 'user-agent': 'ai-workbench-update-checker', 'x-github-api-version': '2022-11-28' }, signal };
  let response = await requestRelease(fetchImpl, url, options);
  responses.add(response);
  if (response.ok && /^(application\/json|application\/vnd\.github\+json)\b/i.test(response.headers?.get('content-type') ?? '')) {
    const download = `https://github.com/${RELEASE_REPOSITORY}/releases/download/${encodeURIComponent(release.tag)}/${release.asset.name}`;
    response = await requestRelease(fetchImpl, download, options);
    responses.add(response);
  }
  const finalUrl = new URL(response.url || url);
  if (finalUrl.protocol !== 'https:'
    || !['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(finalUrl.hostname)) {
    throw new Error('update-download-origin-mismatch');
  }
  const rawSize = response.headers?.get?.('content-length');
  const encoding = response.headers?.get?.('content-encoding');
  const totalBytes = (!encoding || encoding === 'identity') && (rawSize == null || Number(rawSize) === release.asset.size)
    ? release.asset.size : null;
  const bytes = await readResponseBytes(response, MAX_ARCHIVE_BYTES, signal,
    onProgress ? (receivedBytes) => onProgress({ receivedBytes, totalBytes }) : null);
  if (bytes.byteLength !== release.asset.size || `sha256:${sha256(bytes)}` !== release.asset.digest) throw new Error('update-release-digest-mismatch');
  return bytes;
}

async function authenticatedCandidate(archive, release, { currentVersion, dshCompatibility, channel }, signal, { allowColdOnly = false } = {}) {
  const verified = await importZip(archive, { currentVersion, dshCompatibility, channel,
    expectedSource: release, expectedDigest: release.asset.digest, allowColdOnly }, null, signal);
  const provenance = verifyReleaseProvenanceBytes(verified.provenance, verified.provenanceSidecar, (name) => verified.files.get(name));
  if (provenance.package?.name !== '@local/dsh-workbench' || provenance.package.version !== release.version || provenance.source?.dirty !== false
    || !/^[a-f0-9]{40}$/.test(provenance.source?.commit ?? '')) throw new Error('update-provenance-mismatch');
  const files = new Map([...verified.files].filter(([name]) => name !== 'update-manifest.json'));
  return { manifest: verified.manifest, provenance, files, archiveDigest: release.asset.digest };
}

export async function readDirectPublishedUpdate({ tag, currentVersion, currentCommit, dshCompatibility, rolledBackDigest, fetchImpl = globalThis.fetch }) {
  if (!validVersion(currentVersion) || !/^[a-f0-9]{40}$/.test(currentCommit ?? '') || !validVersion(dshCompatibility)
    || !/^v\d+\.\d+\.\d+$/.test(tag ?? '') || !validVersion(tag.slice(1)) || compareVersions(tag.slice(1), currentVersion) <= 0) {
    throw new Error('update-direct-target-invalid');
  }
  const responses = new Set();
  try {
    const assetName = `ai-workbench-update-from-${currentVersion}.zip`;
    const release = await readTaggedRelease(fetchImpl, tag, 'stable', AbortSignal.timeout(10_000), responses, assetName);
    const { baseline } = release;
    if (baseline?.version !== currentVersion || baseline.commit !== currentCommit || baseline.dshCompatibility !== dshCompatibility) {
      throw new Error('update-release-baseline-mismatch');
    }
    if (release.asset.digest === rolledBackDigest) return null;
    const signal = AbortSignal.timeout(60_000);
    const bytes = await downloadReleaseArchive(fetchImpl, release, signal, responses);
    const candidate = await authenticatedCandidate(bytes, release, { currentVersion, dshCompatibility, channel: 'stable' }, signal, { allowColdOnly: true });
    return { ...candidate, releaseAssetName: release.asset.name };
  } catch (error) {
    if (error?.message === 'update-release-rate-limited') error.releaseRetryAt = nextReleaseRetryAt(error, Date.now());
    throw error;
  } finally {
    await Promise.allSettled([...responses].map(async (response) => {
      if (response.body && !response.body.locked) await response.body.cancel();
    }));
  }
}

// The launcher may only use bytes unpacked from the archive re-authenticated in this call.
export async function readAuthenticatedStagedUpdate({ stateDir, currentVersion, dshCompatibility, rolledBackDigest, fetchImpl = globalThis.fetch }) {
  if (!path.isAbsolute(stateDir) || !validVersion(currentVersion) || typeof dshCompatibility !== 'string') throw new Error('update-config-invalid');
  const statePath = path.join(stateDir, STATE_FILE);
  let stateStat;
  try { stateStat = await fsp.lstat(statePath); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stateStat.isFile() || stateStat.nlink !== 1 || stateStat.size > 512 * 1024) throw new Error('update-state-path-invalid');
  const state = safeJson(await readPinnedFile(statePath, stateStat));
  const staged = state?.staged;
  if (!staged) return null;
  if (state.schemaVersion !== 1 || !['stable', 'test'].includes(state.channel) || state.channel !== staged.channel
    || !validVersion(staged.version) || staged.status !== 'pending-safe-install' || staged.sourceVerification !== 'github-release-metadata-and-asset-digest'
    || !/^sha256:[a-f0-9]{64}$/.test(staged.archiveDigest ?? '')) {
    throw new Error('update-stage-source-unverified');
  }
  if (staged.archiveDigest === rolledBackDigest || compareVersions(staged.version, currentVersion) <= 0) return null;
  const stageDir = path.join(stateDir, 'update-staging', stageFolderName(staged.version, staged.channel, staged.archiveDigest));
  if (typeof staged.path !== 'string' || (process.platform === 'win32' ? staged.path.toLowerCase() !== stageDir.toLowerCase() : staged.path !== stageDir)) {
    throw new Error('update-stage-path-invalid');
  }
  const inspected = await inspectStageArchive(stateDir, stageDir);
  if (!inspected?.archiveStat) throw new Error('update-stage-original-archive-missing');
  const { archivePath, archiveStat } = inspected;
  if (archiveStat.size < 1 || archiveStat.size > MAX_ARCHIVE_BYTES) throw new Error('update-stage-path-invalid');
  const tag = `v${staged.version}`;
  const signal = AbortSignal.timeout(10_000);
  const release = await readTaggedRelease(fetchImpl, tag, staged.channel, signal);
  if (release.asset.digest !== staged.archiveDigest || release.asset.size !== archiveStat.size) throw new Error('update-release-digest-mismatch');
  const archive = await readPinnedFile(archivePath, archiveStat);
  if (archive.byteLength !== release.asset.size || `sha256:${sha256(archive)}` !== release.asset.digest) throw new Error('update-release-digest-mismatch');
  return authenticatedCandidate(archive, release, { currentVersion, dshCompatibility, channel: staged.channel }, signal);
}

export function createPluginUpdater({ stateDir, currentVersion, dshCompatibility, runningBuildTime = null, hostUrl = null, fetchImpl = globalThis.fetch, now = () => Date.now(), zipReader = null }) {
  if (!path.isAbsolute(stateDir) || !validVersion(currentVersion) || typeof dshCompatibility !== 'string' || typeof fetchImpl !== 'function') {
    throw new Error('update-config-invalid');
  }
  const root = path.join(stateDir, 'update-staging');
  const statePath = path.join(stateDir, STATE_FILE);
  let activeOperation = null;
  let downloadProgress = null;
  let closing = false;
  let closed = false;
  let closePromise = null;
  let stableNoticeCheckedAt = null;
  let lastNoticeCheckedAt = null;
  let fullCheckGeneration = 0;
  let state = freshState();
  try {
    const loaded = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (loaded?.schemaVersion === 1 && ['stable', 'test'].includes(loaded.channel)) {
      const loadedAt = now();
      const check = readCheck(loaded, loaded.channel, loadedAt);
      const otherChannel = loaded.channel === 'stable' ? 'test' : 'stable';
      const channelChecks = { [otherChannel]: readCheck(loaded.channelChecks?.[otherChannel], otherChannel, loadedAt) };
      const knownReleaseAssets = Array.isArray(loaded.knownReleaseAssets) ? loaded.knownReleaseAssets.filter((item) =>
        ['stable', 'test'].includes(item?.channel) && validVersion(item?.version)
        && typeof item?.tag === 'string' && item.tag.replace(/^v/, '') === item.version
        && typeof item?.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(item.digest)
        && item.releaseUrl === `https://github.com/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(item.tag)}`) : [];
      const staged = loaded.staged?.sourceVerification === 'previous-github-api-release-digest-match'
        ? { ...loaded.staged, status: 'pending-safe-install-source-unverified', sourceVerification: 'local-cached-release-digest-match-not-reauthenticated' }
        : loaded.staged ?? null;
      const message = staged?.sourceVerification === 'local-cached-release-digest-match-not-reauthenticated'
        ? '离线包摘要与本地缓存的 Release 摘要匹配，包内完整性和兼容性检查通过；缓存记录未重新认证，来源仍未经认证，禁止自动安装。'
        : loaded.message ?? freshState().message;
      const interrupted = loaded.lastCheckOutcome === 'checking';
      const releaseRetryAt = typeof loaded.releaseRetryAt === 'string' && Date.parse(loaded.releaseRetryAt) > loadedAt
        ? loaded.releaseRetryAt : null;
      state = { ...freshState(), ...loaded, ...check, staged, channelChecks, releaseRetryAt,
        message: interrupted ? `上次检查未完成；自动检查仍按上次尝试开始时间计算。${message === CHECKING_MESSAGE ? '' : ` 先前记录：${message}`}` : message,
        knownReleaseAssets: knownReleaseAssets.slice(-10) };
    }
  } catch {}

  async function saveState() {
    await fsp.mkdir(stateDir, { recursive: true });
    const temp = `${statePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(temp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
      await fsp.rename(temp, statePath);
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  function activeReleaseRetryAt() {
    return Date.parse(state.releaseRetryAt) > now() ? state.releaseRetryAt : null;
  }

  const stableNoticeDue = () => stableNoticeCheckedAt === null || now() - stableNoticeCheckedAt >= STABLE_NOTICE_INTERVAL_MS;

  async function refreshStableVersionNotice(signal, responses) {
    if (!stableNoticeDue()) return null;
    stableNoticeCheckedAt = now();
    const noticeSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
    const response = await requestRelease(fetchImpl, STABLE_VERSION_NOTICE, {
      redirect: 'error', headers: { accept: 'application/json' }, signal: noticeSignal,
    });
    responses.add(response);
    if (response.url && response.url !== STABLE_VERSION_NOTICE) return null;
    const { version } = safeJson(await readResponseBytes(response, 1024, noticeSignal)) ?? {};
    if (!validVersion(version) || version.includes('-')) return null;
    const checkedAt = new Date(now()).toISOString();
    if (compareVersions(version, currentVersion) <= 0) return { needsValidation: false, checkedAt };
    const known = state.latestPublished;
    const comparison = known ? compareVersions(version, known.version) : 1;
    const needsValidation = !known || comparison > 0 || (comparison === 0 && known.source === 'notice');
    if (known && comparison <= 0) return { needsValidation, checkedAt };
    // The notice is for display. It never supplies an asset, digest, or a compatible update.
    state.latestPublished = { version, channel: 'stable', source: 'notice' };
    return { needsValidation, checkedAt };
  }

  function getState() {
    const versionOrder = validVersion(state.staged?.version) ? compareVersions(state.staged.version, currentVersion) : NaN;
    const stagedVersionRelation = versionOrder < 0 ? 'older' : versionOrder > 0 ? 'newer' : versionOrder === 0 ? 'same' : null;
    const { channelChecks: _, ...publicState } = state;
    const releaseRetryAt = activeReleaseRetryAt();
    const updateAvailable = !releaseRetryAt && state.lastCheckOutcome === 'checked' && state.latest?.channel === state.channel
      && ['available', 'downloaded-and-verified'].includes(state.latest.status)
      && compareVersions(state.latest.version, currentVersion) > 0;
    const publishedDiscovered = releaseRetryAt ? state.latestPublished?.source === 'notice' : state.lastCheckOutcome === 'checked';
    const newerReleasePublished = publishedDiscovered && state.latestPublished?.channel === state.channel
      && compareVersions(state.latestPublished.version, currentVersion) > 0;
    return { ...publicState, currentVersion, runningBuildTime, dshCompatibility, releaseRepository: RELEASE_REPOSITORY, autoInstall: false,
      downloadProgress: !closing && activeOperation?.phase === 'downloading' ? downloadProgress : null,
      releaseRetryAt, updateAvailable, newerReleasePublished, stagedVersionRelation, importedPackageVerificationAvailable: true,
      lastNoticeCheckedAt: state.channel === 'stable' ? lastNoticeCheckedAt : null,
      operationStatus: closed ? 'closed' : closing ? 'closing' : activeOperation?.kind ?? 'idle',
      operationPhase: !closing && !closed ? activeOperation?.phase ?? null : null,
      lastCheckDue: !releaseRetryAt && (!state.lastCheckAt || now() - Date.parse(state.lastCheckAt) >= CHECK_INTERVAL_MS) };
  }

  function getPackageEvidence() {
    const staged = state.staged;
    const validStage = staged && validVersion(staged.version) && ['stable', 'test'].includes(staged.channel)
      && (!staged.archiveDigest || /^sha256:[a-f0-9]{64}$/.test(staged.archiveDigest));
    const expectedDirectory = validStage ? path.join(root, stageFolderName(staged.version, staged.channel, staged.archiveDigest)) : null;
    return readReleasePackageEvidence({ hostUrl, currentVersion, runningBuildTime, stateDir, stageRoot: root, staged, expectedDirectory });
  }

  function assertOpen() {
    if (closing || closed) throw new Error('update-updater-closed');
  }

  function runOperation(kind, operation, { metadataOnly = false, noticeProbeOnly = false, persistFailure = true } = {}) {
    assertOpen();
    if (!metadataOnly && activeOperation?.noticeProbeOnly) {
      return activeOperation.promise.catch(() => {}).then(() => runOperation(kind, operation, { persistFailure }));
    }
    if (activeOperation) throw new Error('update-operation-in-progress');
    const checksRelease = kind === 'checking' || kind === 'checking-source';
    if (checksRelease && activeReleaseRetryAt()) throw new Error('update-release-rate-limited');
    if (!metadataOnly) state.lastRejection = null;
    const entry = { kind, metadataOnly, noticeProbeOnly, controller: new AbortController(), promise: null, responses: new Set() };
    downloadProgress = null;
    activeOperation = entry;
    entry.promise = (async () => {
      try {
        const outcome = await operation(entry.controller.signal, entry.responses, (phase) => { entry.phase = phase; });
        if (outcome !== NOTICE_ONLY) {
          if (kind === 'checking') state.lastCheckOutcome = 'checked';
          if (checksRelease) state.releaseRetryAt = null;
          await saveState();
        }
      } catch (error) {
        const failure = entry.controller.signal.aborted ? new Error('update-operation-cancelled')
          : /^[a-z0-9-]+(?::[a-z0-9._]+)?$/i.test(error?.message ?? '') && error.message.startsWith('update-') ? error
            : new Error('update-operation-failed', { cause: error });
        state.message = failure.message;
        if (failure.message === 'update-release-rate-limited') {
          state.releaseRetryAt = nextReleaseRetryAt(failure, now());
          if (kind === 'checking' && state.channel === 'stable') {
            await refreshStableVersionNotice(entry.controller.signal, entry.responses).catch(() => {});
          }
        }
        if (!metadataOnly) state.lastRejection = failure?.rejection ?? null;
        if (kind === 'checking') state.lastCheckOutcome = entry.controller.signal.aborted ? 'cancelled' : 'failed';
        if (persistFailure) await saveState().catch(() => {});
        throw failure;
      } finally {
        downloadProgress = null;
        entry.controller.abort(new Error('update-operation-finished'));
        await Promise.allSettled([...entry.responses].map(async (response) => {
          if (response.body && !response.body.locked) await response.body.cancel();
        }));
        activeOperation = null;
      }
      return getState();
    })();
    return entry.promise;
  }

  async function ensureStageRoot() {
    await fsp.mkdir(root, { recursive: true });
    const stat = await fsp.lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('update-stage-path-invalid');
    const realRoot = await fsp.realpath(root);
    const realState = await fsp.realpath(stateDir);
    if (!realRoot.startsWith(`${realState}${path.sep}`)) throw new Error('update-stage-path-invalid');
  }

  async function stage(archiveBytes, source, signal, { reusedStageDir, replacedStageStat, beforePublish } = {}) {
    let tempDir;
    try {
      const isOnline = source?.kind === 'github';
      const isCachedDigestMatch = source?.kind === 'offline-cached-digest-match';
      const imported = await importZip(archiveBytes, { currentVersion, dshCompatibility, channel: state.channel,
        expectedSource: isOnline || isCachedDigestMatch ? source.release : null,
        expectedDigest: isOnline || isCachedDigestMatch ? source.digest : null }, zipReader, signal);
      signal.throwIfAborted();
      const archiveDigest = isOnline ? source.digest : null;
      const finalDir = path.join(root, stageFolderName(imported.manifest.package.version, state.channel, archiveDigest));
      let verified;
      if (reusedStageDir) {
        if (!isOnline || reusedStageDir !== finalDir) throw new Error('update-stage-path-invalid');
        verified = verifyReleaseProvenanceBytes(imported.provenance, imported.provenanceSidecar, (name) => imported.files.get(name));
      } else {
        await ensureStageRoot();
        signal.throwIfAborted();
        tempDir = path.join(root, `.stage-${process.pid}-${randomBytes(8).toString('hex')}`);
        await fsp.mkdir(tempDir, { mode: 0o700 });
        signal.throwIfAborted();
        for (const [name, bytes] of imported.files) {
          if (!ALLOWED_FILES.has(name)) continue;
          await fsp.writeFile(path.join(tempDir, name), bytes, { flag: 'wx', mode: 0o600 });
          signal.throwIfAborted();
        }
        await fsp.writeFile(path.join(tempDir, isOnline ? AUTHENTICATED_ARCHIVE : OFFLINE_ARCHIVE), archiveBytes, { flag: 'wx', mode: 0o600 });
        verified = verifyReleaseProvenance(path.join(tempDir, 'release-provenance.json'));
      }
      if (verified.package?.version !== imported.manifest.package.version || verified.package?.name !== '@local/dsh-workbench') throw new Error('update-provenance-mismatch');
      if (beforePublish) await beforePublish();
      signal.throwIfAborted();
      if (tempDir) {
        if (replacedStageStat) {
          const current = (await inspectStageArchive(stateDir, finalDir))?.stageStat;
          if (!current || current.ino !== replacedStageStat.ino || current.dev !== replacedStageStat.dev
            || current.mtimeMs !== replacedStageStat.mtimeMs) throw new Error('update-stage-file-changed');
          const damagedDir = path.join(root, `.damaged-${path.basename(finalDir)}-${randomBytes(8).toString('hex')}`);
          signal.throwIfAborted();
          // Once the old cache moves, finish publication or restore it before closing.
          let retained = false;
          try {
            await fsp.rename(finalDir, damagedDir);
            retained = true;
            await fsp.rename(tempDir, finalDir);
          }
          catch (error) {
            if (retained) {
              try { await fsp.rename(damagedDir, finalDir); }
              catch (rollbackError) { throw new Error('update-stage-repair-rollback-failed', { cause: rollbackError }); }
            }
            throw new Error('update-stage-repair-failed', { cause: error });
          }
        } else {
          if (fs.existsSync(finalDir)) throw new Error('update-version-already-staged');
          await fsp.rename(tempDir, finalDir);
        }
        tempDir = null;
      }
      state.staged = {
        version: imported.manifest.package.version,
        channel: state.channel,
        path: finalDir,
        status: isOnline ? 'pending-safe-install' : 'pending-safe-install-source-unverified',
        sourceVerification: isOnline ? 'github-release-metadata-and-asset-digest'
          : isCachedDigestMatch ? 'local-cached-release-digest-match-not-reauthenticated' : 'unsigned-source-claim-only',
        ...(archiveDigest ? { archiveDigest } : {}),
        installCapability: 'unavailable-requires-controlled-host-installer',
        receivedAt: new Date(now()).toISOString(),
        receipt: {
          tag: imported.manifest.source.tagName,
          dshCompatibility: imported.manifest.dshCompatibility,
          zipSha256: sha256(archiveBytes),
          zipBytes: archiveBytes.byteLength,
          manifestSha256: sha256(imported.files.get('update-manifest.json')),
          provenanceSha256: sha256(imported.provenance),
          reviewedRecovery: imported.manifest.installPolicy?.formatVersion === 1
            && imported.manifest.installPolicy?.databaseSchemaEffect === 'none',
        },
      };
      state.message = reusedStageDir
        ? '已重新核对暂存更新包的 Release 来源、包内完整性和兼容性。'
        : replacedStageStat ? '暂存包不可用，已用通过 Release 校验的归档恢复。' : isOnline
        ? '更新包已暂存，通过 Release 来源、包内完整性和兼容性检查。'
        : isCachedDigestMatch
          ? '离线包摘要与本地缓存的 Release 摘要匹配，包内完整性和兼容性检查通过；缓存记录未重新认证，来源仍未经认证，禁止自动安装。'
          : '离线包完整性和兼容性检查通过；包未签名，来源声明未经认证，禁止自动安装。';
    } catch (error) {
      if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async function fetchReleaseMetadata(pathPart, signal, responses) {
    signal.throwIfAborted();
    const response = await requestRelease(fetchImpl, releaseApi(pathPart), {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'ai-workbench-update-checker', 'x-github-api-version': '2022-11-28' }, signal,
    });
    responses.add(response);
    if (response.url && new URL(response.url).hostname !== 'api.github.com') throw new Error('update-release-origin-mismatch');
    return response;
  }

  function readVerifiedInstalledBuild() {
    const installed = readInstalledReleaseEvidence({ hostUrl, currentVersion, runningBuildTime });
    return installed.status === 'verified-on-disk' && installed.build.commit && installed.build.dirty === false
      ? installed.build : null;
  }

  function matchesInstalledBaseline(release, installedBuild) {
    return release.baseline?.version === currentVersion && release.baseline.commit === installedBuild.commit
      && release.baseline.dshCompatibility === dshCompatibility;
  }

  async function findCompatibleRelease(installedBuild, signal, responses, { stable = true, firstReleases } = {}) {
    const channel = stable ? 'stable' : 'test';
    for (let page = 1; page <= MAX_COMPATIBILITY_PAGES; page += 1) {
      const query = page === 1 ? firstReleasePage : `${firstReleasePage}&page=${page}`;
      const releases = page === 1 && firstReleases ? firstReleases : safeJson(await readResponseBytes(
        await fetchReleaseMetadata(query, signal, responses), 1024 * 1024, signal));
      if (!Array.isArray(releases)) throw new Error('update-release-invalid');
      let compatible = null;
      for (const candidate of releases.slice(0, RELEASE_PAGE_SIZE)) {
        let checked;
        try { checked = validateReleaseMetadata(candidate, channel); }
        catch { continue; }
        if (!checked.baseline?.coldOnly && matchesInstalledBaseline(checked, installedBuild) && compareVersions(checked.version, currentVersion) > 0
          && (!compatible || compareVersions(checked.version, compatible.version) > 0)) compatible = checked;
      }
      if (compatible) return { release: compatible, complete: false };
      if (!stable || releases.length < RELEASE_PAGE_SIZE) return { release: null, complete: true };
    }
    return { release: null, complete: false };
  }

  async function findNextPublishedUpdate(installedBuild, signal, responses) {
    // This old stable build has a published bridge across a gap in public versions.
    const expectedTag = currentVersion === '0.1.6' ? 'v0.1.23' : nextPatchTag(currentVersion);
    if (expectedTag) {
      const adjacent = await readTaggedRelease(fetchImpl, expectedTag, 'stable', signal, responses).catch((error) => {
        if (error.message === 'update-http-404' || error.message === 'update-release-asset-missing') return null;
        throw error;
      });
      if (adjacent && !adjacent.baseline?.coldOnly && matchesInstalledBaseline(adjacent, installedBuild)) return adjacent;
    }
    const { release } = await findCompatibleRelease(installedBuild, signal, responses);
    if (!release) throw new Error('update-no-compatible-baseline');
    return readTaggedRelease(fetchImpl, release.tag, 'stable', signal, responses);
  }

  function rememberReleaseAsset(release) {
    state.knownReleaseAssets = [...(state.knownReleaseAssets ?? []).filter((item) => item.tag !== release.tag), {
      channel: state.channel, tag: release.tag, version: release.version, digest: release.asset.digest, releaseUrl: release.releaseUrl,
    }].slice(-10);
  }

  async function findNewRelease(signal, responses) {
      state.lastCheckAt = new Date(now()).toISOString();
      state.lastCheckAtBasis = 'attempt-start';
      state.lastCheckOutcome = 'checking';
      state.message = CHECKING_MESSAGE;
      // Reserve the attempt durably before any request; an interrupted check still counts today.
      await saveState();
      const releaseSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const stable = state.channel === 'stable';
      const response = await fetchReleaseMetadata(stable ? '/latest' : firstReleasePage, releaseSignal, responses);
      if (response.status === 404) {
        if (!stable) throw new Error('update-release-source-unavailable');
        const list = await fetchReleaseMetadata('?per_page=1', releaseSignal, responses);
        if (list.status === 404) throw new Error('update-release-source-unavailable');
        if (!Array.isArray(safeJson(await readResponseBytes(list, 1024 * 1024, releaseSignal)))) throw new Error('update-release-invalid');
        state.latest = null;
        state.latestPublished = null;
        state.message = 'update-no-stable-release';
        return;
      }
      const body = await readResponseBytes(response, 1024 * 1024, releaseSignal);
      const releases = safeJson(body);
      if (!stable && Array.isArray(releases) && releases.every((release) => release?.prerelease === false || release?.draft === true)) {
        state.latest = null;
        state.latestPublished = null;
        state.message = 'update-no-test-release';
        return;
      }
      const candidates = Array.isArray(releases) ? releases : [releases];
      let found = null;
      let candidateError = null;
      for (const candidate of candidates) {
        try { found = validateReleaseMetadata(candidate, state.channel); break; }
        catch (error) {
          if (stable || candidate?.prerelease === true && candidate.draft !== true) candidateError ??= error;
        }
      }
      if (!found) throw candidateError ?? new Error('update-no-compatible-release-asset');
      const firstReleases = stable ? safeJson(await readResponseBytes(
        await fetchReleaseMetadata(firstReleasePage, releaseSignal, responses), 1024 * 1024, releaseSignal)) : candidates;
      if (!Array.isArray(firstReleases)) throw new Error('update-release-invalid');
      let latestPublishedVersion = found.version;
      for (const release of firstReleases) {
        try {
          const { version } = validatePublishedRelease(release, state.channel);
          if (compareVersions(version, latestPublishedVersion) > 0) latestPublishedVersion = version;
        } catch { /* Other channels and invalid public records do not supply the displayed version. */ }
      }
      state.latestPublished = { version: latestPublishedVersion, channel: state.channel };
      const upToDate = compareVersions(found.version, currentVersion) <= 0;
      if ((!upToDate && found.baseline) || (stable && upToDate)) {
        const installedBuild = readVerifiedInstalledBuild();
        if (!installedBuild && !upToDate) {
          throw new Error('update-current-build-unverified');
        }
        const applies = candidate => matchesInstalledBaseline(candidate, installedBuild);
        if (installedBuild && !applies(found)) {
          const { release, complete } = await findCompatibleRelease(installedBuild, releaseSignal, responses, { stable, firstReleases });
          if (release) return release;
          // A long release history can push the adjacent stable upgrade beyond the list window.
          const tag = !complete && nextPatchTag(currentVersion);
          if (tag) {
            const adjacent = await readTaggedRelease(fetchImpl, tag, 'stable', releaseSignal, responses).catch((error) => {
              if (error.message === 'update-http-404') return null;
              throw error;
            });
            if (adjacent && applies(adjacent)) return adjacent;
          }
          if (!upToDate || !complete) {
            state.latest = null;
            state.message = 'update-no-compatible-baseline';
            return;
          }
        }
      }
      if (upToDate) {
        if (compareVersions(latestPublishedVersion, currentVersion) > 0) {
          state.latest = null;
          state.message = 'update-no-compatible-baseline';
          return;
        }
        state.latest = { version: found.version, tag: found.tag, channel: state.channel, status: 'up-to-date' };
        state.message = '当前版本暂无可用更新。';
        return;
      }
      return found;
  }

  async function checkMetadata(signal, responses) {
    fullCheckGeneration += 1;
    const found = await findNewRelease(signal, responses);
    if (!found) return;
    signal.throwIfAborted();
    // This is discovery only: no staging, cached source proof, package download, or install.
    state.latest = { version: found.version, tag: found.tag, channel: state.channel, status: 'available' };
    state.message = '发现新版本。可在「版本与更新」中手动下载。';
  }

  async function readReleaseArchive(found, signal, responses, setPhase) {
      const stageDir = path.join(root, stageFolderName(found.version, state.channel, found.asset.digest));
      const cached = await inspectStageArchive(stateDir, stageDir);
      let bytes = await readMatchingStageArchive(cached, found.asset.digest, found.asset.size);
      const reusedStageDir = bytes ? stageDir : null;
      if (!bytes) {
        const offlineDir = path.join(root, stageFolderName(found.version, state.channel));
        // The local import is only a source of bytes after the current Release names the exact digest.
        const offline = await inspectStageArchive(stateDir, offlineDir, OFFLINE_ARCHIVE).catch(() => null);
        bytes = await readMatchingStageArchive(offline, found.asset.digest, found.asset.size).catch(() => null);
      }
      if (!bytes) {
        signal.throwIfAborted();
        setPhase('downloading');
        const assetSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        bytes = await downloadReleaseArchive(fetchImpl, found, assetSignal, responses, (progress) => {
          if (activeOperation?.phase === 'downloading' && !assetSignal.aborted) {
            downloadProgress = progress.receivedBytes <= found.asset.size ? progress : null;
          }
        });
      }
      setPhase('verifying');
      signal.throwIfAborted();
      return { bytes, reusedStageDir, replacedStageStat: reusedStageDir ? null : cached?.stageStat };
  }

  async function checkAndDownload(signal, responses, setPhase) {
      const found = await findNewRelease(signal, responses);
      if (!found) return;
      const { bytes, ...stageOptions } = await readReleaseArchive(found, signal, responses, setPhase);
      rememberReleaseAsset(found);
      await saveState();
      signal.throwIfAborted();
      await stage(bytes, { kind: 'github', release: found, digest: found.asset.digest }, signal, stageOptions);
      state.latest = { version: found.version, tag: found.tag, channel: state.channel, status: 'downloaded-and-verified' };
  }

  async function runMetadataCheck(onlyIfDue) {
    assertOpen();
    if (activeOperation?.metadataOnly) {
      if (!onlyIfDue && activeOperation.noticeProbeOnly) {
        const checkGeneration = fullCheckGeneration;
        await activeOperation.promise;
        if (fullCheckGeneration !== checkGeneration) return getState();
        return runMetadataCheck(false);
      }
      return activeOperation.promise;
    }
    if (activeOperation) throw new Error('update-operation-in-progress');
    if (onlyIfDue && !getState().lastCheckDue) {
      if (state.channel !== 'stable' || activeReleaseRetryAt() || !stableNoticeDue()) return getState();
      let noticeCheckedAt = null;
      await runOperation('checking', async (signal, responses) => {
        let notice = null;
        try { notice = await refreshStableVersionNotice(signal, responses); } catch { /* A notice failure does not invalidate a recent API result. */ }
        noticeCheckedAt = notice?.checkedAt ?? null;
        if (!notice?.needsValidation) return NOTICE_ONLY;
        await checkMetadata(signal, responses);
      }, { metadataOnly: true, noticeProbeOnly: true });
      if (noticeCheckedAt && !closing && !closed) lastNoticeCheckedAt = noticeCheckedAt;
      return getState();
    }
    return runOperation('checking', checkMetadata, { metadataOnly: true });
  }

  return {
    getState,
    getPackageEvidence,
    async setChannel(channel) {
      if (!['stable', 'test'].includes(channel)) throw new Error('update-channel-invalid');
      return runOperation('changing-channel', async (signal) => {
        signal.throwIfAborted();
        if (state.channel !== channel) {
          state.channelChecks[state.channel] = readCheck(state, state.channel, now());
          Object.assign(state, readCheck(state.channelChecks[channel], channel, now()), { channel });
        }
        state.message = channel === 'stable' ? '已切换到稳定版渠道。' : '已主动切换到测试版渠道。';
      });
    },
    async checkNow() { return runOperation('checking', checkAndDownload); },
    checkIfDue: () => runMetadataCheck(true),
    refreshMetadata: () => runMetadataCheck(false),
    async preparePublishedUpdate(tag, beforePublish) {
      if (state.channel !== 'stable') throw new Error('update-prepare-stable-channel-required');
      if (tag !== null && (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag) || !validVersion(tag.slice(1))
        || compareVersions(tag.slice(1), currentVersion) <= 0)) throw new Error('update-release-invalid');
      return runOperation('checking-source', async (signal, responses, setPhase) => {
        const attemptAt = new Date(now()).toISOString();
        const installedBuild = readVerifiedInstalledBuild();
        if (!installedBuild) throw new Error('update-current-build-unverified');
        const releaseSignal = AbortSignal.any([signal, AbortSignal.timeout(tag === null ? 30_000 : 10_000)]);
        const release = tag === null ? await findNextPublishedUpdate(installedBuild, releaseSignal, responses)
          : await readTaggedRelease(fetchImpl, tag, 'stable', releaseSignal, responses);
        if (!matchesInstalledBaseline(release, installedBuild)) throw new Error('update-release-baseline-mismatch');
        const { bytes, ...stageOptions } = await readReleaseArchive(release, signal, responses, setPhase);
        await stage(bytes, { kind: 'github', release, digest: release.asset.digest }, signal, { ...stageOptions, beforePublish });
        rememberReleaseAsset(release);
        state.latest = { version: release.version, tag: release.tag, channel: state.channel, status: 'downloaded-and-verified' };
        state.lastCheckAt = attemptAt;
        state.lastCheckAtBasis = 'attempt-start';
        state.lastCheckOutcome = 'checked';
      }, { persistFailure: false });
    },
    async verifyImportedPackage(expectedArchiveDigest) {
      return runOperation('checking-source', async (signal, responses) => {
        const { staged, channel } = state;
        if (!/^sha256:[a-f0-9]{64}$/.test(expectedArchiveDigest ?? '') || staged?.status !== 'pending-safe-install-source-unverified'
          || staged.archiveDigest || !validVersion(staged.version) || compareVersions(staged.version, currentVersion) <= 0
          || staged.channel !== channel || staged.receipt?.dshCompatibility !== dshCompatibility
          || expectedArchiveDigest !== `sha256:${staged.receipt.zipSha256}`) throw new Error('update-offline-stage-changed');
        const importedDir = path.join(root, stageFolderName(staged.version, channel));
        if (staged.path !== importedDir) throw new Error('update-stage-path-invalid');
        const installedBuild = readVerifiedInstalledBuild();
        if (!installedBuild) throw new Error('update-current-build-unverified');
        const sourceSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
        const release = await readTaggedRelease(fetchImpl, `v${staged.version}`, channel, sourceSignal, responses);
        if (release.asset.digest !== expectedArchiveDigest || release.asset.size !== staged.receipt.zipBytes) {
          throw new Error('update-offline-source-mismatch');
        }
        if (!matchesInstalledBaseline(release, installedBuild)) throw new Error('update-offline-baseline-mismatch');
        const inspected = await inspectStageArchive(stateDir, importedDir, OFFLINE_ARCHIVE);
        const bytes = await readMatchingStageArchive(inspected, expectedArchiveDigest, release.asset.size);
        if (!bytes) throw new Error('update-offline-source-mismatch');
        const verifiedDir = path.join(root, stageFolderName(staged.version, channel, expectedArchiveDigest));
        const cache = await inspectStageArchive(stateDir, verifiedDir);
        const reuse = await readMatchingStageArchive(cache, expectedArchiveDigest, release.asset.size);
        await stage(bytes, { kind: 'github', release, digest: expectedArchiveDigest }, signal,
          reuse ? { reusedStageDir: verifiedDir } : { replacedStageStat: cache?.stageStat });
        rememberReleaseAsset(release);
        state.message = '已核对更新包来源。';
      });
    },
    async importOfflinePackage(input) {
      return runOperation('importing', async (signal) => {
        signal.throwIfAborted();
        const bytes = Buffer.from(input?.bytesBase64 ?? '', 'base64');
        if (!bytes.length || bytes.length > MAX_ARCHIVE_BYTES || bytes.toString('base64') !== input?.bytesBase64) throw new Error('update-offline-file-invalid');
        const digest = `sha256:${sha256(bytes)}`;
        const cachedAsset = (state.knownReleaseAssets ?? []).find((item) => item.channel === state.channel && item.digest === digest);
        const current = state.staged;
        if (cachedAsset && current?.status === 'pending-safe-install'
          && current.sourceVerification === 'github-release-metadata-and-asset-digest' && current.archiveDigest === digest
          && current.version === cachedAsset.version && current.channel === state.channel) {
          const stageDir = path.join(root, stageFolderName(current.version, current.channel, digest));
          if (current.path === stageDir && await readMatchingStageArchive(await inspectStageArchive(stateDir, stageDir), digest, bytes.byteLength)) {
            signal.throwIfAborted();
            state.message = '导入文件与已核对发行来源的暂存包一致。已保留该包；应用时仍会重新核对发行来源。';
            return;
          }
        }
        await stage(bytes, cachedAsset
          ? { kind: 'offline-cached-digest-match', release: cachedAsset, digest: cachedAsset.digest }
          : { kind: 'offline' }, signal);
      });
    },
    isClosing: () => closing || closed,
    close() {
      if (closePromise) return closePromise;
      closing = true;
      const pending = activeOperation;
      pending?.controller.abort(new Error('update-operation-cancelled'));
      closePromise = (async () => {
        await pending?.promise.catch(() => {});
        closed = true;
        closing = false;
      })();
      return closePromise;
    },
  };
}
