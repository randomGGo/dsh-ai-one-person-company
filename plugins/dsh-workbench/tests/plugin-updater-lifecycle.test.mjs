import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeUpdateZip } from '../scripts/package-update.mjs';
import { createPluginUpdater } from '../src/host/plugin-updater.mjs';

const stateDirs = new Set();
const dshCompatibility = '0.2.1-rc.5';
const START = Date.parse('2026-11-16T00:00:00.000Z');
const OWNER = 'randomGGo';
const REPO = 'dsh-ai-one-person-company';
const require = createRequire(path.join(process.cwd(), 'package.json'));
const yauzl = require('yauzl');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function makeStateDir() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-updater-lifecycle-'));
  stateDirs.add(stateDir);
  return stateDir;
}

function makeUpdater(stateDir, options = {}) {
  return createPluginUpdater({ stateDir, currentVersion: '0.0.9', dshCompatibility, now: () => START, ...options });
}

function releaseFiles(version, channel = 'stable') {
  const tagName = `v${version}`;
  const assets = {
    'index.mjs': Buffer.from('export const host = true;\n'),
    'client.bundle.js': Buffer.from('window.__ModuleLoader__ = {};\n'),
    'native-archive-metadata.py': Buffer.from('def main(): return 0\n'),
  };
  const provenance = Buffer.from(JSON.stringify({
    format: 'dsh-workbench-release-provenance', formatVersion: 1, sbomStandard: null,
    package: { name: '@local/dsh-workbench', version, declaredLicense: 'Apache-2.0' },
    assets: Object.entries(assets).map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: sha256(bytes) })),
  }));
  const sidecar = Buffer.from(`${sha256(provenance)}  release-provenance.json\n`);
  const manifest = Buffer.from(JSON.stringify({
    format: 'dsh-workbench-update', formatVersion: 1,
    package: { name: '@local/dsh-workbench', version }, channel, dshCompatibility,
    source: { provider: 'github-releases', owner: OWNER, repo: REPO, tagName,
      releaseUrl: `https://github.com/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(tagName)}` },
    assets: Object.entries(assets).map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: sha256(bytes) })),
  }));
  return { ...assets, 'release-provenance.json': provenance, 'release-provenance.json.sha256': sidecar, 'update-manifest.json': manifest };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeDeflatedUpdateZip(files) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [name, value] of Object.entries(files)) {
    const fileName = Buffer.from(name);
    const contents = Buffer.from(value);
    const compressed = deflateRawSync(contents);
    const checksum = crc32(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    localParts.push(local, fileName, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(fileName.length, 28); central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, fileName);
    localOffset += local.length + fileName.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralDirectory.length, 12); end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

function corruptCentralCrc(archive, targetName) {
  const corrupted = Buffer.from(archive);
  let offset = corrupted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  while (offset >= 0) {
    const nameLength = corrupted.readUInt16LE(offset + 28);
    const name = corrupted.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name === targetName) {
      corrupted.writeUInt32LE((corrupted.readUInt32LE(offset + 16) ^ 1) >>> 0, offset + 16);
      return corrupted;
    }
    offset = corrupted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset + 4);
  }
  throw new Error(`fixture-entry-not-found:${targetName}`);
}

function makeGatedZipReader() {
  let blockNext = false;
  let startedResolve;
  let blockedStream = null;
  let blockedEntry = null;
  let blockedSource = null;
  let readEntryCount = 0;
  let zipClosed = false;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const reader = {
    blockNext() { blockNext = true; },
    get started() { return started; },
    get blockedStream() { return blockedStream; },
    get blockedEntry() { return blockedEntry; },
    get readEntryCount() { return readEntryCount; },
    get zipClosed() { return zipClosed; },
    releaseBlockedStream() {
      if (blockedSource && blockedStream && !blockedStream.destroyed) blockedSource.pipe(blockedStream);
    },
    closeForCleanup() {
      if (blockedSource && blockedStream && !blockedStream.destroyed) blockedSource.pipe(blockedStream);
    },
    fromBuffer(archiveBytes, options, callback) {
      return yauzl.fromBuffer(archiveBytes, options, (error, zip) => {
        if (error) return callback(error);
        const originalReadEntry = zip.readEntry.bind(zip);
        const originalOpenReadStream = zip.openReadStream.bind(zip);
        const originalClose = zip.close.bind(zip);
        zip.readEntry = (...args) => { readEntryCount += 1; return originalReadEntry(...args); };
        zip.close = (...args) => { zipClosed = true; return originalClose(...args); };
        zip.openReadStream = (entry, optionsOrCallback, maybeCallback) => {
          const openOptions = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
          const streamCallback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
          if (!blockNext) {
            return openOptions
              ? originalOpenReadStream(entry, openOptions, streamCallback)
              : originalOpenReadStream(entry, streamCallback);
          }
          blockNext = false;
          blockedEntry = entry;
          const proxy = new PassThrough();
          blockedStream = proxy;
          const sourceCallback = (error, source) => {
            if (error) return streamCallback(error);
            blockedSource = source;
            startedResolve();
            streamCallback(null, proxy);
          };
          if (entry.compressionMethod === 8) originalOpenReadStream(entry, { decompress: false }, sourceCallback);
          else originalOpenReadStream(entry, sourceCallback);
          return undefined;
        };
        callback(null, zip);
      });
    },
  };
  return reader;
}

function releaseMetadata(archive, version = '0.1.0') {
  const tag = `v${version}`;
  return { draft: false, prerelease: version.includes('-'), tag_name: tag,
    html_url: `https://github.com/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(tag)}`,
    assets: [{ id: 42, name: 'ai-workbench-update.zip', state: 'uploaded', size: archive.length, digest: `sha256:${sha256(archive)}` }] };
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

afterEach(async () => {
  for (const stateDir of stateDirs) await fs.rm(stateDir, { recursive: true, force: true });
  stateDirs.clear();
});

describe('plugin updater operation lifecycle', () => {
  it('validates a new stable notice during the daily cache window and suppresses duplicate probes', async () => {
    const stateDir = await makeStateDir();
    let time = START;
    let announcedVersion = '0.1.68';
    let officialVersion = '0.1.68';
    const archive = Buffer.from('synthetic metadata only');
    const calls = [];
    await fs.writeFile(path.join(stateDir, 'update-state.json'), JSON.stringify({
      schemaVersion: 1, channel: 'stable', latest: { version: '0.1.68', tag: 'v0.1.68', channel: 'stable', status: 'up-to-date' },
      latestPublished: { version: '0.1.68', channel: 'stable' },
      lastCheckAt: new Date(START - 5_000).toISOString(), lastCheckAtBasis: 'attempt-start', lastCheckOutcome: 'checked',
    }));
    const updater = makeUpdater(stateDir, { currentVersion: '0.1.68', now: () => time, fetchImpl: async (url) => {
      calls.push(url);
      if (url === `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/updates/stable.json`) {
        return jsonResponse({ version: announcedVersion });
      }
      if (url.endsWith('/releases/latest')) return jsonResponse(releaseMetadata(archive, officialVersion));
      if (url.endsWith('/releases?per_page=10')) return jsonResponse([releaseMetadata(archive, officialVersion)]);
      throw new Error(`fixture: unexpected URL ${url}`);
    } });
    try {
      await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: false, lastCheckDue: false,
        latestPublished: { version: '0.1.68', channel: 'stable' }, lastNoticeCheckedAt: new Date(START).toISOString() });
      await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: false });
      expect(calls).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(path.join(stateDir, 'update-state.json'), 'utf8'))).toMatchObject({
        lastCheckAt: new Date(START - 5_000).toISOString(), lastCheckOutcome: 'checked',
      });
      expect(JSON.parse(await fs.readFile(path.join(stateDir, 'update-state.json'), 'utf8'))).not.toHaveProperty('lastNoticeCheckedAt');

      time += 60_000;
      announcedVersion = '0.1.69';
      await expect(updater.checkIfDue()).resolves.toMatchObject({
        updateAvailable: false, lastCheckDue: false, latest: { version: '0.1.68', status: 'up-to-date' },
        latestPublished: { version: '0.1.68', channel: 'stable' },
      });
      expect(calls).toHaveLength(4);

      time += 60_000;
      officialVersion = '0.1.69';
      await expect(updater.checkIfDue()).resolves.toMatchObject({
        updateAvailable: true, lastCheckDue: false, latest: { version: '0.1.69', status: 'available' },
        latestPublished: { version: '0.1.69', channel: 'stable' }, lastNoticeCheckedAt: new Date(time).toISOString(),
        staged: null, knownReleaseAssets: [],
      });
      await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: true });
      expect(calls).toEqual([
        `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/updates/stable.json`,
        `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/updates/stable.json`,
        `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`,
        `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=10`,
        `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/updates/stable.json`,
        `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`,
        `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=10`,
      ]);
      expect(await fs.readdir(stateDir)).toEqual(['update-state.json']);

      time += 60_000;
      const discovery = updater.checkIfDue();
      const switchChannel = updater.setChannel('test');
      await expect(discovery).resolves.toMatchObject({ channel: 'stable', updateAvailable: true });
      await expect(switchChannel).resolves.toMatchObject({ channel: 'test', lastNoticeCheckedAt: null });
    } finally {
      await updater.close();
    }
  });

  it('joins duplicate automatic checks, persists the 24-hour cooldown and never downloads or stages', async () => {
    const stateDir = await makeStateDir();
    const archive = encodeUpdateZip(releaseFiles('0.1.0'));
    let resolveResponse;
    let onFetch;
    const started = new Promise((resolve) => { onFetch = resolve; });
    const pending = new Promise((resolve) => { resolveResponse = resolve; });
    const calls = [];
    const updater = makeUpdater(stateDir, { fetchImpl: async (url, options) => {
      calls.push(url);
      if (url.endsWith('?per_page=10')) return jsonResponse([releaseMetadata(archive)]);
      expect(url.endsWith('/releases/latest')).toBe(true);
      expect(new Headers(options.headers).get('accept')).toBe('application/vnd.github+json');
      onFetch();
      return pending;
    } });
    const startup = updater.checkIfDue();
    await started;
    const opening = updater.checkIfDue();
    await expect(updater.checkNow()).rejects.toThrow('update-operation-in-progress');
    resolveResponse(jsonResponse(releaseMetadata(archive)));
    for (const check of [startup, opening, updater.checkIfDue()]) {
      await expect(check).resolves.toMatchObject({
        updateAvailable: true, latest: { version: '0.1.0', channel: 'stable', status: 'available' },
        lastCheckOutcome: 'checked', staged: null, knownReleaseAssets: [],
      });
    }
    expect(calls).toHaveLength(2);
    expect(await fs.readdir(stateDir)).toEqual(['update-state.json']);
    await updater.close();
    const reopened = makeUpdater(stateDir, { fetchImpl: async () => { throw new Error('fixture: must not call release again'); } });
    await expect(reopened.checkIfDue()).resolves.toMatchObject({ updateAvailable: true, lastCheckDue: false,
      latestPublished: { version: '0.1.0', channel: 'stable' }, newerReleasePublished: true });
    await reopened.close();
  });

  it('allows a deliberate refresh inside the cooldown without downloading or starting a duplicate', async () => {
    const stateDir = await makeStateDir();
    const attachment = Buffer.from('metadata fixture');
    const staged = { version: '0.1.0', channel: 'stable', status: 'pending-safe-install' };
    const lastRejection = { code: 'existing-rejection' };
    await fs.writeFile(path.join(stateDir, 'update-state.json'), JSON.stringify({
      schemaVersion: 1, channel: 'stable', lastCheckAt: new Date(START - 1000).toISOString(),
      lastCheckOutcome: 'checked', staged, lastRejection,
    }));
    const calls = [];
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const updater = makeUpdater(stateDir, { fetchImpl: async (url, options) => {
      calls.push(url);
      if (url.endsWith('?per_page=10')) return jsonResponse([releaseMetadata(attachment, '0.1.1')]);
      expect(new URL(url).pathname.endsWith('/releases/latest')).toBe(true);
      expect(new Headers(options.headers).get('accept')).toBe('application/vnd.github+json');
      started.resolve();
      return response.promise;
    } });
    await expect(updater.checkIfDue()).resolves.toMatchObject({ lastCheckDue: false });
    expect(calls).toEqual([`https://raw.githubusercontent.com/${OWNER}/${REPO}/main/updates/stable.json`]);
    const refresh = updater.refreshMetadata();
    await started.promise;
    const duplicate = updater.refreshMetadata();
    const opening = updater.checkIfDue();
    await expect(updater.setChannel('test')).rejects.toThrow('update-operation-in-progress');
    await expect(updater.checkNow()).rejects.toThrow('update-operation-in-progress');
    response.resolve(jsonResponse(releaseMetadata(attachment, '0.1.1')));
    for (const check of [refresh, duplicate, opening, updater.checkIfDue()]) {
      await expect(check).resolves.toMatchObject({ updateAvailable: true, latest: { version: '0.1.1', status: 'available' },
        lastCheckDue: false, lastCheckOutcome: 'checked', staged, lastRejection, knownReleaseAssets: [] });
    }
    expect(calls).toHaveLength(3);
    expect(await fs.readdir(stateDir)).toEqual(['update-state.json']);
    await updater.close();
  });

  it('compares the selected channel against the running version and keeps independent channel cooldowns', async () => {
    const stateDir = await makeStateDir();
    const archive = Buffer.from('metadata-only synthetic attachment');
    const calls = [];
    const fixtureFetch = async (url) => {
      calls.push(new URL(url).search);
      if (url.startsWith('https://raw.githubusercontent.com/')) return jsonResponse({ version: '0.1.0' });
      if (url.endsWith('/latest')) return jsonResponse(releaseMetadata(archive, '0.1.0'));
      if (url.endsWith('?per_page=10')) return jsonResponse([releaseMetadata(archive, '0.1.0-rc.10'), releaseMetadata(archive, '0.1.0')]);
      throw new Error('fixture: unexpected package request');
    };
    let updater = makeUpdater(stateDir, { currentVersion: '0.1.0-rc.2', fetchImpl: fixtureFetch });
    await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: true, latest: { version: '0.1.0' } });
    await expect(updater.setChannel('test')).resolves.toMatchObject({ updateAvailable: false, latest: null, latestPublished: null, lastCheckDue: true });
    await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: true, latest: { version: '0.1.0-rc.10' },
      latestPublished: { version: '0.1.0-rc.10', channel: 'test' } });
    await updater.close();
    updater = makeUpdater(stateDir, { currentVersion: '0.1.0', fetchImpl: fixtureFetch });
    await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: false, lastCheckDue: false });
    await expect(updater.setChannel('stable')).resolves.toMatchObject({ updateAvailable: false, lastCheckDue: false,
      latestPublished: { version: '0.1.0', channel: 'stable' }, newerReleasePublished: false });
    await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: false });
    expect(calls).toEqual(['', '?per_page=10', '?per_page=10', '']);
    await updater.close();
  });

  it('never exposes a badge after a failed automatic check or changes a staged package', async () => {
    const stateDir = await makeStateDir();
    const currentAt = Date.parse('2026-11-15T00:00:00.000Z');
    const staged = { version: '0.1.0', channel: 'stable', status: 'pending-safe-install', sourceVerification: 'github-release-metadata-and-asset-digest' };
    const lastRejection = { code: 'preserve-existing-update-rejection' };
    await fs.writeFile(path.join(stateDir, 'update-state.json'), JSON.stringify({
      schemaVersion: 1, channel: 'stable', latest: { version: '0.1.0', tag: 'v0.1.0', status: 'available', channel: 'stable' },
      lastCheckAt: new Date(currentAt).toISOString(), lastCheckAtBasis: 'attempt-start', lastCheckOutcome: 'checked', staged, lastRejection,
    }));
    const calls = [];
    const updater = makeUpdater(stateDir, { fetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      throw new TypeError('fixture connection failure');
    } });
    await expect(updater.checkIfDue()).rejects.toThrow('update-network-unavailable');
    await expect(updater.checkIfDue()).resolves.toMatchObject({ updateAvailable: false, staged, lastRejection, lastCheckOutcome: 'failed' });
    expect(calls).toHaveLength(2);
    expect(await fs.readdir(stateDir)).toEqual(['update-state.json']);
    await updater.close();
  });

  it.each([
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(START / 1000 + 150) }, 150],
    [429, { 'retry-after': '90' }, 90],
    [429, {}, 60],
  ])('preserves the last published version and waits for the release source after HTTP %s', async (status, headers, seconds) => {
    const stateDir = await makeStateDir();
    const metadata = releaseMetadata(Buffer.from('fixture'));
    const latestPublished = { version: '0.1.0', channel: 'stable' };
    const releaseRetryAt = new Date(START + seconds * 1000).toISOString();
    let time = START;
    let limited = false;
    const calls = [];
    const options = { now: () => time, fetchImpl: async (url) => {
      calls.push(url);
      if (limited) return url.startsWith('https://raw.githubusercontent.com/')
        ? jsonResponse({ version: '0.0.9' }) : new Response('{}', { status, headers });
      return jsonResponse(url.endsWith('/latest') ? metadata : [metadata]);
    } };
    const updater = makeUpdater(stateDir, options);
    await expect(updater.refreshMetadata()).resolves.toMatchObject({ latestPublished, updateAvailable: true });
    limited = true;
    await expect(updater.refreshMetadata()).rejects.toThrow('update-release-rate-limited');
    expect(updater.getState()).toMatchObject({
      latestPublished, releaseRetryAt, updateAvailable: false, newerReleasePublished: false, lastCheckOutcome: 'failed',
    });
    await updater.close();

    const reopened = makeUpdater(stateDir, options);
    try {
      await expect(reopened.checkIfDue()).resolves.toMatchObject({ releaseRetryAt, latestPublished, updateAvailable: false });
      await expect(reopened.refreshMetadata()).rejects.toThrow('update-release-rate-limited');
      await expect(reopened.checkNow()).rejects.toThrow('update-release-rate-limited');
      await reopened.setChannel('test');
      await expect(reopened.refreshMetadata()).rejects.toThrow('update-release-rate-limited');
      expect(calls).toHaveLength(4);
      await reopened.setChannel('stable');
      time += seconds * 1000;
      limited = false;
      await expect(reopened.refreshMetadata()).resolves.toMatchObject({ latestPublished, updateAvailable: true, releaseRetryAt: null });
      expect(calls).toHaveLength(6);
    } finally {
      await reopened.close();
    }
  });

  it('shows a newer stable release notice during cooldown without authorizing a download', async () => {
    const stateDir = await makeStateDir();
    const releaseApi = `https://api.github.com/repos/${OWNER}/${REPO}/releases`;
    const noticeUrl = `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/updates/stable.json`;
    const calls = [];
    const options = { fetchImpl: async (url, request) => {
      calls.push(url);
      if (url === noticeUrl) {
        expect(request.redirect).toBe('error');
        return jsonResponse({ version: '0.1.1' });
      }
      expect(url).toBe(releaseApi + '/latest');
      return new Response('{}', { status: 429, headers: { 'retry-after': '60' } });
    } };
    const latestPublished = { version: '0.1.1', channel: 'stable', source: 'notice' };
    const updater = makeUpdater(stateDir, options);
    await expect(updater.refreshMetadata()).rejects.toThrow('update-release-rate-limited');
    expect(updater.getState()).toMatchObject({ latestPublished, newerReleasePublished: true,
      latest: null, updateAvailable: false, staged: null, knownReleaseAssets: [], lastCheckOutcome: 'failed' });
    expect(await fs.readdir(stateDir)).toEqual(['update-state.json']);
    await updater.close();
    const reopened = makeUpdater(stateDir, options);
    try {
      await expect(reopened.checkIfDue()).resolves.toMatchObject({ latestPublished, newerReleasePublished: true, updateAvailable: false });
      await expect(reopened.checkNow()).rejects.toThrow('update-release-rate-limited');
      await reopened.setChannel('test');
      expect(reopened.getState()).toMatchObject({ latestPublished: null, newerReleasePublished: false });
      await reopened.setChannel('stable');
      expect(reopened.getState()).toMatchObject({ latestPublished, newerReleasePublished: true });
      expect(calls).toEqual([releaseApi + '/latest', noticeUrl]);
    } finally {
      await reopened.close();
    }
  });

  it.each(['v0.1.1', '0.1.1-beta.1', '../0.1.1', '1'.repeat(1024)])('ignores an invalid stable release notice (%s)', async (version) => {
    const stateDir = await makeStateDir();
    const updater = makeUpdater(stateDir, { fetchImpl: async url => url.startsWith('https://raw.githubusercontent.com/')
      ? jsonResponse({ version }) : new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }) });
    try {
      await expect(updater.refreshMetadata()).rejects.toThrow('update-release-rate-limited');
      expect(updater.getState()).toMatchObject({ latestPublished: null, latest: null, updateAvailable: false });
    } finally {
      await updater.close();
    }
  });

  it.each([
    [() => { throw new TypeError('fixture connection failure'); }, 'update-network-unavailable'],
    [() => { throw new DOMException('fixture timeout', 'TimeoutError'); }, 'update-network-timeout'],
    [() => new Response('{}', { status: 403 }), 'update-http-403'],
    [() => jsonResponse({ ...releaseMetadata(Buffer.from('fixture')), assets: [] }), 'update-release-asset-missing'],
    [() => {
      const release = releaseMetadata(Buffer.from('fixture'));
      delete release.assets[0].digest;
      return jsonResponse(release);
    }, 'update-release-digest-missing'],
  ])('keeps actionable check errors distinct', async (fetchImpl, message) => {
    const updater = makeUpdater(await makeStateDir(), { fetchImpl });
    try {
      await expect(updater.checkNow()).rejects.toThrow(message);
      expect(updater.getState()).toMatchObject({ message, staged: null, lastCheckOutcome: 'failed' });
    } finally {
      await updater.close();
    }
  });

  it('downloads the authenticated public asset even when the API asset endpoint returns metadata', async () => {
    const archive = encodeUpdateZip(releaseFiles('0.1.0'));
    const metadata = releaseMetadata(archive);
    const urls = [];
    const updater = makeUpdater(await makeStateDir(), { fetchImpl: async (url) => {
      urls.push(url);
      if (url.endsWith('/latest')) return jsonResponse(metadata);
      if (url.endsWith('?per_page=10')) return jsonResponse([metadata]);
      if (url.endsWith('/assets/42')) return jsonResponse(metadata.assets[0]);
      return new Response(archive);
    } });
    try {
      await expect(updater.checkNow()).resolves.toMatchObject({
        staged: { version: '0.1.0', status: 'pending-safe-install', archiveDigest: metadata.assets[0].digest },
      });
      expect(urls).toEqual([
        `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`,
        `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=10`,
        `https://api.github.com/repos/${OWNER}/${REPO}/releases/assets/42`,
        `https://github.com/${OWNER}/${REPO}/releases/download/v0.1.0/ai-workbench-update.zip`,
      ]);
    } finally {
      await updater.close();
    }
  });

  it.each([[404, 'update-release-source-unavailable'], [200, 'update-no-stable-release']])(
    'classifies a missing latest stable response using the fixed release list status %i', async (listStatus, message) => {
      const stateDir = await makeStateDir();
      const calls = [];
      const updater = makeUpdater(stateDir, { fetchImpl: async (url, options) => {
        const { pathname, search } = new URL(url);
        calls.push(pathname + search);
        expect(new Headers(options.headers).has('authorization')).toBe(false);
        return calls.length === 1 || listStatus === 404 ? new Response('{}', { status: 404 }) : jsonResponse([]);
      } });
      if (listStatus === 404) await expect(updater.checkNow()).rejects.toThrow(message);
      else await expect(updater.checkNow()).resolves.toMatchObject({ message, lastCheckOutcome: 'checked' });
      expect(calls).toEqual([`/repos/${OWNER}/${REPO}/releases/latest`, `/repos/${OWNER}/${REPO}/releases?per_page=1`]);
      expect(updater.getState()).toMatchObject({ message, staged: null, lastCheckDue: false });
    });

  it('reports a readable release list without a test release using one request', async () => {
    const calls = [];
    const updater = makeUpdater(await makeStateDir(), { fetchImpl: async (url) => {
      calls.push(new URL(url).search);
      return jsonResponse([{ draft: false, prerelease: false }]);
    } });
    await updater.setChannel('test');
    await expect(updater.checkNow()).resolves.toMatchObject({ message: 'update-no-test-release', lastCheckOutcome: 'checked', staged: null });
    expect(calls).toEqual(['?per_page=10']);
  });

  it('publishes checking status while the first request is pending', async () => {
    const stateDir = await makeStateDir();
    let markStarted;
    let releaseFetch;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const pendingResponse = new Promise((resolve) => { releaseFetch = resolve; });
    const updater = makeUpdater(stateDir, { fetchImpl: async () => { markStarted(); return pendingResponse; } });
    const checking = updater.checkNow();
    await started;

    try {
      expect(updater.getState().operationStatus).toBe('checking');
    } finally {
      releaseFetch(new Response('{}', { status: 404 }));
      await expect(checking).rejects.toThrow('update-release-source-unavailable');
    }
  });

  it('persists the check attempt timestamp before starting the first request', async () => {
    const stateDir = await makeStateDir();
    let markStarted;
    let releaseFetch;
    let persistedAtFetch = null;
    let persistedBasisAtFetch = null;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const pendingResponse = new Promise((resolve) => { releaseFetch = resolve; });
    const updater = makeUpdater(stateDir, { fetchImpl: async () => {
      try {
        const saved = JSON.parse(await fs.readFile(path.join(stateDir, 'update-state.json'), 'utf8'));
        persistedAtFetch = saved.lastCheckAt;
        persistedBasisAtFetch = saved.lastCheckAtBasis;
      } catch {}
      markStarted();
      return pendingResponse;
    } });
    const checking = updater.checkNow();
    await started;

    try {
      expect(persistedAtFetch).toBe(new Date(START).toISOString());
      expect(persistedBasisAtFetch).toBe('attempt-start');
      expect(makeUpdater(stateDir).getState().lastCheckAtBasis).toBe('attempt-start');
    } finally {
      releaseFetch(new Response('{}', { status: 404 }));
      await expect(checking).rejects.toThrow('update-release-source-unavailable');
    }

    const legacyStateDir = await makeStateDir();
    const legacyTimestamp = new Date(START - 60 * 60 * 1000).toISOString();
    await fs.writeFile(path.join(legacyStateDir, 'update-state.json'), JSON.stringify({
      schemaVersion: 1,
      channel: 'stable',
      lastCheckAt: legacyTimestamp,
    }));
    let legacyFetchCount = 0;
    const legacyUpdater = makeUpdater(legacyStateDir, { fetchImpl: async () => {
      legacyFetchCount += 1;
      return new Response('{}', { status: 404 });
    } });
    expect(legacyUpdater.getState().lastCheckAt).toBe(legacyTimestamp);
    expect(legacyUpdater.getState().lastCheckAtBasis).toBe('legacy-recorded-time');
    expect((await legacyUpdater.checkIfDue()).lastCheckDue).toBe(false);
    expect(legacyFetchCount).toBe(1);
  });

  it('serializes channel persistence and closes the admission gate while changing channel', async () => {
    const stateDir = await makeStateDir();
    const updater = makeUpdater(stateDir, { fetchImpl: async () => new Response('{}', { status: 404 }) });
    let settled = false;
    const changing = updater.setChannel('test').finally(() => { settled = true; });

    expect(updater.getState().operationStatus).toBe('changing-channel');
    expect(settled).toBe(false);
    await expect(updater.checkNow()).rejects.toThrow();
    await expect(updater.importOfflinePackage({ fileName: 'synthetic.zip', bytesBase64: 'eA==' })).rejects.toThrow();
    await changing;
    expect(updater.getState()).toMatchObject({ channel: 'test', operationStatus: 'idle' });
  });

  it('aborts a pending fetch, rejects new operations, and waits for the active check to settle', async () => {
    const stateDir = await makeStateDir();
    let markStarted;
    let markAbort;
    let rejectFetch;
    let requestSignal;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const aborted = new Promise((resolve) => { markAbort = resolve; });
    const pendingResponse = new Promise((_resolve, reject) => { rejectFetch = reject; });
    const updater = makeUpdater(stateDir, { fetchImpl: async (_url, options) => {
      requestSignal = options.signal;
      options.signal.addEventListener('abort', markAbort, { once: true });
      markStarted();
      return pendingResponse;
    } });
    const checking = updater.checkNow();
    await started;
    expect(updater.getState().operationStatus).toBe('checking');
    await expect(updater.checkNow()).rejects.toThrow();
    await expect(updater.checkIfDue()).rejects.toThrow();
    await expect(updater.setChannel('test')).rejects.toThrow();
    await expect(updater.importOfflinePackage({ fileName: 'synthetic.zip', bytesBase64: 'eA==' })).rejects.toThrow();

    const closing = updater.close();
    expect(updater.getState().operationStatus).toBe('closing');
    await aborted;
    expect(requestSignal.aborted).toBe(true);
    let closeSettled = false;
    void closing.then(() => { closeSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closeSettled).toBe(false);

    rejectFetch(new Error('synthetic fetch cancelled'));
    await expect(checking).rejects.toThrow();
    await closing;
    expect(updater.getState().operationStatus).toBe('closed');
    await expect(updater.checkNow()).rejects.toThrow();
  });

  it('persists attempt start before fetch, skips automatic same-day retry in a new instance, and allows explicit checkNow', async () => {
    const stateDir = await makeStateDir();
    let now = START;
    let markStarted;
    let releaseFetch;
    let persistedAtFetch = null;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const pendingResponse = new Promise((resolve) => { releaseFetch = resolve; });
    const first = makeUpdater(stateDir, { now: () => now, fetchImpl: async () => {
      try { persistedAtFetch = JSON.parse(await fs.readFile(path.join(stateDir, 'update-state.json'), 'utf8')).lastCheckAt; } catch {}
      markStarted();
      return pendingResponse;
    } });
    const firstCheck = first.checkNow();
    await started;
    expect(persistedAtFetch).toBe(new Date(START).toISOString());
    const persistedStatePath = path.join(stateDir, 'update-state.json');
    const interruptedState = JSON.parse(await fs.readFile(persistedStatePath, 'utf8'));
    interruptedState.message = '离线包完整性和兼容性检查通过；包未签名，来源声明未经认证，禁止自动安装。';
    await fs.writeFile(persistedStatePath, JSON.stringify(interruptedState));
    const secondCalls = [];
    const second = makeUpdater(stateDir, { now: () => now, fetchImpl: async (url) => {
      secondCalls.push(url);
      return new Response('{}', { status: 404 });
    } });
    expect(second.getState().lastCheckDue).toBe(false);
    expect(second.getState().lastCheckOutcome).toBe('interrupted');
    expect(second.getState().message).toContain('上次检查未完成');
    expect(second.getState().message).toContain('来源声明未经认证');
    now += 60 * 60 * 1000;
    releaseFetch(new Response('{}', { status: 404 }));
    await expect(firstCheck).rejects.toThrow('update-release-source-unavailable');
    expect(JSON.parse(await fs.readFile(persistedStatePath, 'utf8')).lastCheckAt)
      .toBe(new Date(START).toISOString());
    expect((await second.checkIfDue()).lastCheckDue).toBe(false);
    expect(secondCalls).toEqual([`https://raw.githubusercontent.com/${OWNER}/${REPO}/main/updates/stable.json`]);
    await expect(second.checkNow()).rejects.toThrow('update-release-source-unavailable');
    expect(secondCalls.map((url) => new URL(url).search)).toEqual(['', '', '?per_page=1']);
  });

  it('waits for an unconsumed error response body cancellation before close settles', async () => {
    const stateDir = await makeStateDir();
    let markCancelStarted;
    let releaseCancel;
    let fetchResponse;
    let checkSettled = false;
    let closeSettled = false;
    const cancelStarted = new Promise((resolve) => { markCancelStarted = resolve; });
    const cancelPending = new Promise((resolve) => { releaseCancel = resolve; });
    const updater = makeUpdater(stateDir, { fetchImpl: async () => {
      fetchResponse = new Response(new ReadableStream({
        cancel() {
          markCancelStarted();
          return cancelPending;
        },
      }), { status: 404 });
      return fetchResponse;
    } });
    const checking = updater.checkNow().finally(() => { checkSettled = true; });
    await cancelStarted;
    const closing = updater.close().finally(() => { closeSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));

    expect(checkSettled).toBe(false);
    expect(closeSettled).toBe(false);
    expect(updater.getState().operationStatus).toBe('closing');
    releaseCancel();
    await expect(checking).rejects.toThrow('update-release-source-unavailable');
    await closing;

    expect(updater.getState().operationStatus).toBe('closed');
    expect(fetchResponse.body.locked).toBe(false);
    expect(updater.getState().staged).toBeNull();
  });

  it('cancels a pending response body and releases its reader lock on close', async () => {
    const stateDir = await makeStateDir();
    const archive = encodeUpdateZip(releaseFiles('0.1.0'));
    const release = releaseMetadata(archive);
    let fetchCount = 0;
    let bodyCancelCount = 0;
    let markBodyRead;
    let markBodyCancelled;
    const bodyRead = new Promise((resolve) => { markBodyRead = resolve; });
    const bodyCancelled = new Promise((resolve) => { markBodyCancelled = resolve; });
    let assetResponse;
    const updater = makeUpdater(stateDir, { fetchImpl: async (url) => {
      fetchCount += 1;
      if (url.endsWith('/releases/latest')) return jsonResponse(release);
      assetResponse = new Response(new ReadableStream({
        pull() { markBodyRead(); },
        cancel() { bodyCancelCount += 1; markBodyCancelled(); },
      }), { status: 200 });
      return assetResponse;
    } });
    const checking = updater.checkNow();
    await bodyRead;
    const closing = updater.close();
    await bodyCancelled;
    await expect(checking).rejects.toThrow();
    await closing;
    expect(fetchCount).toBe(2);
    expect(bodyCancelCount).toBe(1);
    expect(assetResponse.body.locked).toBe(false);
    expect(updater.getState().staged).toBeNull();
    expect(await fs.readdir(stateDir)).not.toContain('update-staging');
  });

  it('drains a controlled pending ZIP read before close and preserves an earlier validated stage', async () => {
    const stateDir = await makeStateDir();
    const reader = makeGatedZipReader();
    const updater = makeUpdater(stateDir, { zipReader: reader });
    const firstArchive = encodeUpdateZip(releaseFiles('0.1.0'));
    const first = await updater.importOfflinePackage({ fileName: 'first.zip', bytesBase64: firstArchive.toString('base64') });
    const stableStage = first.staged.path;
    const nextArchive = encodeUpdateZip(releaseFiles('0.1.1'));
    const readEntriesBeforeSecondImport = reader.readEntryCount;
    reader.blockNext();
    const importing = updater.importOfflinePackage({ fileName: 'next.zip', bytesBase64: nextArchive.toString('base64') });
    await reader.started;
    expect(updater.getState().operationStatus).toBe('importing');

    const closing = updater.close();
    expect(updater.getState().operationStatus).toBe('closing');
    let closeSettled = false;
    void closing.then(() => { closeSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closeSettled).toBe(false);
    reader.releaseBlockedStream();
    await expect(importing).rejects.toThrow();
    await closing;

    expect(reader.blockedEntry.fileName).toBeTruthy();
    expect(reader.readEntryCount).toBe(readEntriesBeforeSecondImport + 1);
    expect(reader.zipClosed).toBe(true);
    expect(updater.getState().staged.path).toBe(stableStage);
    expect(await fs.readdir(path.join(stateDir, 'update-staging'))).toEqual([path.basename(stableStage)]);
  });

  it('accepts valid deflated ZIP entries and rejects a bad entry CRC', async () => {
    const validState = await makeStateDir();
    const files = releaseFiles('0.1.0');
    const compressed = encodeDeflatedUpdateZip(files);
    const updater = makeUpdater(validState, { zipReader: yauzl });
    const staged = await updater.importOfflinePackage({ fileName: 'deflated.zip', bytesBase64: compressed.toString('base64') });
    expect(staged.staged.version).toBe('0.1.0');
    expect(await fs.readFile(path.join(staged.staged.path, 'client.bundle.js'), 'utf8')).toBe(files['client.bundle.js'].toString('utf8'));

    const corruptState = await makeStateDir();
    const corrupt = corruptCentralCrc(compressed, 'client.bundle.js');
    const corruptUpdater = makeUpdater(corruptState, { zipReader: yauzl });
    await expect(corruptUpdater.importOfflinePackage({ fileName: 'bad-crc.zip', bytesBase64: corrupt.toString('base64') }))
      .rejects.toThrow('update-zip-crc-mismatch');
    expect(await fs.readdir(corruptState)).not.toContain('update-staging');
  });
});
