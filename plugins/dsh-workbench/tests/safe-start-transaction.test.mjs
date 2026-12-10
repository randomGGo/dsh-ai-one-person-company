import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { hash, pluginRootContract } from '../scripts/safe-start-layout.mjs';
import { runSafeStart } from '../scripts/safe-start-transaction.mjs';
import { formatSafeStartMessage, PROCESS_SCAN, preflight, prepareReleaseUpdate, runDirectSafeStart } from '../scripts/safe-start-launcher.mjs';
import { encodeUpdateZip } from '../scripts/package-update.mjs';
import { readLiveUpdateStatus, runLiveUpdate, waitForLiveUpdateRuntime } from '../scripts/live-update-transaction.mjs';
import { verifyReleaseProvenance } from '../scripts/release-provenance.mjs';
import { liveUpdateHoldPath, readLiveUpdateHold, readLiveRotationHold } from '../src/shared/live-update-hold.mjs';
import { createUpdateMaintenance } from '../src/host/update-maintenance.mjs';
import { readReleasePackageEvidence } from '../src/host/release-package-evidence.mjs';
import { publishSafeStartHealth } from '../src/host/safe-start-health.mjs';

const directories = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function release(version, commit, startedAt, liveUpdateQueueProtocol, liveUpdateRotationProtocol) {
  const files = new Map([
    ['index.mjs', Buffer.from(`export const version = '${version}';`)],
    ['client.bundle.js', Buffer.from(`version=${version}`)],
    ['native-archive-metadata.py', Buffer.from('value = 1')],
  ]);
  const manifest = Buffer.from(JSON.stringify({
    format: 'dsh-workbench-release-provenance', formatVersion: 1, sbomStandard: null,
    package: { name: '@local/dsh-workbench', version },
    source: { commit, dirty: false },
    ...(startedAt ? { build: { startedAt, liveUpdateProtocol: 1, liveUpdateQueueProtocol, liveUpdateRotationProtocol } } : {}),
    assets: [...files].map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: hash(bytes) })),
  }));
  files.set('release-provenance.json', manifest);
  files.set('release-provenance.json.sha256', Buffer.from(`${hash(manifest)}  release-provenance.json\n`));
  return files;
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-start-')));
  directories.push(root);
  const pluginRoot = path.join(root, 'plugin');
  const stateDir = path.join(root, 'state');
  const dist = path.join(pluginRoot, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, 'locale'));
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(pluginRoot, 'package.json'), JSON.stringify({
    name: '@local/dsh-workbench', version: '1.0.0', exports: { '.': './dist/index.mjs', './client': './dist/client.bundle.js' },
  }));
  fs.writeFileSync(path.join(pluginRoot, 'cordis.patch.yml'), '[]');
  fs.writeFileSync(path.join(pluginRoot, 'locale', 'zh.json'), '{}');
  fs.writeFileSync(path.join(stateDir, 'update-state.json'), '{}');
  const previous = release('1.0.0', 'a'.repeat(40));
  for (const [name, bytes] of previous) fs.writeFileSync(path.join(dist, name), bytes);
  const layout = { pluginRoot, stateDir, profilePlugin: pluginRoot };
  const database = { integrity: 'ok', foreignKeys: 0, schemaHash: 'c'.repeat(64), dataHash: 'd'.repeat(64), blockers: [] };
  const stage = {
    archiveDigest: `sha256:${'f'.repeat(64)}`,
    files: release('2.0.0', 'b'.repeat(40)),
    manifest: { package: { version: '2.0.0' }, installPolicy: {
      formatVersion: 1, databaseSchemaEffect: 'none', onFailure: 'asset-only-rollback-preserve-database',
      previousVersion: '1.0.0', previousCommit: 'a'.repeat(40),
      rootContractHash: pluginRootContract(pluginRoot), schemaHash: database.schemaHash,
    } },
  };
  const system = {
    listProcesses: vi.fn(async () => []),
    checkUpdateEnvironment: vi.fn(async () => '1'.repeat(64)),
    readCandidate: vi.fn(async () => stage),
    inspectDatabase: vi.fn(async () => ({ ...database })),
    backupDatabase: vi.fn(async (destination) => { fs.writeFileSync(destination, 'fixture snapshot'); return { ...database, backupCreated: true }; }),
    startDsh: vi.fn(async () => 42),
    waitForHealth: vi.fn(async ({ version }) => ({ version, pid: 42 })),
  };
  return { system, layout, stage, database, dist, previous, run: () => runSafeStart({ layout, system }) };
}

it.runIf(process.platform === 'win32')('ignores only the launcher when Node runs from the DSH installation', () => {
  const processes = String.raw`
function Get-CimInstance {
  [PSCustomObject]@{ ProcessId = 101; Name = 'node.exe'; ExecutablePath = 'C:\Fixture\DSH\node.exe' }
  [PSCustomObject]@{ ProcessId = 102; Name = 'DeepSeek Harness.exe'; ExecutablePath = 'C:\Fixture\DSH\DeepSeek Harness.exe' }
  [PSCustomObject]@{ ProcessId = 103; Name = 'node.exe'; ExecutablePath = 'C:\Fixture\DSH\node.exe' }
  [PSCustomObject]@{ ProcessId = 104; Name = 'node.exe'; ExecutablePath = 'C:\Other\node.exe'; CommandLine = 'node C:\Fixture\DSH\resources\app.asar' }
  [PSCustomObject]@{ ProcessId = 105; Name = 'node.exe'; ExecutablePath = 'C:\Other\node.exe' }
}
`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', processes + PROCESS_SCAN], {
    windowsHide: true, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, WORKBENCH_SAFE_START_DSH_EXE: 'C:\\Fixture\\DSH\\DeepSeek Harness.exe', WORKBENCH_SAFE_START_LAUNCHER_PID: '101' },
  });
  expect(JSON.parse(output).pids).toEqual([102, 103, 104]);
});

it('preserves the running instance and blocks updates without a clear database and a matching release policy', async () => {
  const { run, system, stage, database } = fixture();
  system.listProcesses.mockResolvedValueOnce([42]);
  expect(await run()).toEqual({ status: 'already-running' });
  expect(system.readCandidate).not.toHaveBeenCalled();
  system.inspectDatabase.mockResolvedValueOnce({ ...database, blockers: ['workbench_goal_workflow_change_queue'] });
  expect(await run()).toMatchObject({ status: 'startup-gate-blocked' });
  expect(system.backupDatabase).not.toHaveBeenCalled();
  expect(system.startDsh).not.toHaveBeenCalled();
  stage.manifest.installPolicy.rootContractHash = '1'.repeat(64);
  expect(await run()).toMatchObject({ status: 'started-current', reason: 'safe-start-review-evidence-required' });
  expect(system.backupDatabase).not.toHaveBeenCalled();
});

it('reports a pending live update in the read-only preflight before inspecting the workbench database', async () => {
  const { run, system, layout } = fixture();
  expect(await preflight(layout, system)).toMatchObject({ status: 'preflight-ready' });
  system.inspectDatabase.mockClear();
  const hold = liveUpdateHoldPath(layout.stateDir);
  const receipt = JSON.stringify({ version: 1, operationId: randomUUID() });
  fs.writeFileSync(hold, receipt);
  const pending = { status: 'live-update-recovery-pending' };
  expect(await preflight(layout, system)).toEqual(pending);
  expect(await run()).toEqual(pending);
  expect(system.inspectDatabase).not.toHaveBeenCalled();
  expect(system.backupDatabase).not.toHaveBeenCalled();
  expect(system.startDsh).not.toHaveBeenCalled();
  expect(fs.readFileSync(hold, 'utf8')).toBe(receipt);
});

it.each(['explicit tag', 'automatic discovery'])('prepares a release by %s without installing or writing the working database', async (mode) => {
  const { layout, dist, stage, system, previous } = fixture();
  system.getUpdateCompatibility = () => '0.2.2-rc.5';
  for (const [name, bytes] of release('1.0.0', 'a'.repeat(40), '2026-11-28T00:00:00.000Z')) {
    fs.writeFileSync(path.join(dist, name), bytes);
    previous.set(name, bytes);
  }
  const tag = 'v2.0.0';
  const releaseUrl = 'https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/' + tag;
  const assets = [...stage.files].filter(([name]) => !name.startsWith('release-provenance.'));
  const manifest = {
    format: 'dsh-workbench-update', formatVersion: 1,
    package: { name: '@local/dsh-workbench', version: '2.0.0' },
    channel: 'stable', dshCompatibility: system.getUpdateCompatibility(),
    source: { provider: 'github-releases', owner: 'randomGGo', repo: 'dsh-ai-one-person-company', tagName: tag, releaseUrl },
    installPolicy: stage.manifest.installPolicy,
    assets: assets.map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: hash(bytes) })),
  };
  const archive = encodeUpdateZip({ ...Object.fromEntries(stage.files), 'update-manifest.json': Buffer.from(JSON.stringify(manifest)) });
  const archiveDigest = 'sha256:' + hash(archive);
  const label = 'workbench-from:1.0.0/' + 'a'.repeat(40) + '/0.2.2-rc.5';
  const published = { draft: false, prerelease: false, tag_name: tag, html_url: releaseUrl,
    assets: [{ id: 61, name: 'ai-workbench-update.zip', state: 'uploaded', size: archive.length, digest: archiveDigest, label }] };
  const wrong = { ...published, assets: [{ ...published.assets[0], label: label.replace('a'.repeat(40), 'd'.repeat(40)) }] };
  const endpoint = 'https://api.github.com/repos/randomGGo/dsh-ai-one-person-company/releases';
  const discovery = mode === 'automatic discovery' ? ['/tags/v1.0.1', '?per_page=10', '?per_page=10&page=2'] : [];
  const wrongBaselines = Array.from({ length: 10 }, (_, index) => {
    const tagName = 'v3.0.' + (9 - index);
    return { ...wrong, tag_name: tagName, html_url: releaseUrl.replace(tag, tagName) };
  });
  let metadata = published;
  let listed = [published];
  const request = vi.fn(async url => {
    if (url === endpoint + '/tags/v1.0.1') return new Response(null, { status: 404 });
    if (url === endpoint + '?per_page=10') return Response.json(wrongBaselines);
    if (url === endpoint + '?per_page=10&page=2') return Response.json(listed);
    if (url === endpoint + '/tags/' + tag) return Response.json(metadata);
    if (url === endpoint + '/assets/61') return new Response(archive);
    throw new Error('Unexpected update request');
  });
  const prepare = () => prepareReleaseUpdate({ layout, system, tag: discovery.length ? null : tag, fetchImpl: request });
  const state = path.join(layout.stateDir, 'update-state.json');
  system.listProcesses.mockResolvedValueOnce([42]);
  expect(await prepare()).toEqual({ status: 'already-running' });
  expect(request).not.toHaveBeenCalled();
  expect(fs.readFileSync(state, 'utf8')).toBe('{}');

  system.listProcesses.mockResolvedValueOnce([]).mockResolvedValueOnce([42]);
  await expect(prepare()).rejects.toThrow('update-prepare-dsh-or-recovery-active');
  expect(fs.readFileSync(state, 'utf8')).toBe('{}');
  expect(fs.existsSync(path.join(layout.stateDir, 'update-staging'))).toBe(false);
  expect(fs.readdirSync(path.join(layout.pluginRoot, 'update-staging'))).toEqual([]);

  request.mockClear();
  expect(await prepare()).toEqual({ status: 'release-prepared', currentVersion: '1.0.0', version: '2.0.0', archiveDigest });
  expect(request.mock.calls.map(([url]) => url)).toEqual([...discovery, '/tags/' + tag, '/assets/61'].map(part => endpoint + part));
  const saved = fs.readFileSync(state);
  const selected = JSON.parse(saved).staged;
  expect(selected).toMatchObject({ archiveDigest, status: 'pending-safe-install',
    sourceVerification: 'github-release-metadata-and-asset-digest' });
  expect(path.dirname(selected.path)).toBe(path.join(layout.pluginRoot, 'update-staging'));
  expect(fs.readFileSync(path.join(selected.path, 'release-source.zip'))).toEqual(archive);

  metadata = wrong;
  request.mockClear();
  await expect(prepare()).rejects.toThrow('update-release-baseline-mismatch');
  expect(request.mock.calls.map(([url]) => url)).toEqual([...discovery, '/tags/' + tag].map(part => endpoint + part));
  if (discovery.length) {
    listed = [wrong];
    request.mockClear();
    await expect(prepare()).rejects.toThrow('update-no-compatible-baseline');
    expect(request.mock.calls.map(([url]) => url)).toEqual(discovery.map(part => endpoint + part));
  }
  expect(fs.readFileSync(state)).toEqual(saved);
  for (const [name, bytes] of previous) expect(fs.readFileSync(path.join(dist, name))).toEqual(bytes);
  expect(system.startDsh).not.toHaveBeenCalled();
  expect(system.inspectDatabase).not.toHaveBeenCalled();
  expect(system.backupDatabase).not.toHaveBeenCalled();
});

it('preserves the retry deadline and leaves the local records alone when a direct upgrade is rate limited', async () => {
  const { layout, system, dist, previous } = fixture();
  system.getUpdateCompatibility = () => '0.2.2-rc.5';
  const currentTime = Date.parse('2026-11-29T01:00:00Z');
  const retryAt = '2026-11-29T01:05:00.000Z';
  vi.spyOn(Date, 'now').mockReturnValue(currentTime);
  const fetchImpl = vi.fn(async () => new Response('{}', { status: 403, headers: {
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Date.parse(retryAt) / 1000), 'retry-after': '90',
  } }));
  const result = await runDirectSafeStart({ layout, system, tag: 'v2.0.0', fetchImpl });
  expect(result).toEqual({ status: 'direct-update-unavailable', reason: 'update-release-rate-limited', releaseRetryAt: retryAt });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(formatSafeStartMessage(result)).toContain(`${new Date(retryAt).toLocaleString('zh-CN')} 后可重试。`);
  expect(formatSafeStartMessage(result)).toContain('可先从原入口打开 DSH，重试前再正常退出。');
  fetchImpl.mockResolvedValueOnce(new Response('{}', { status: 429 }));
  expect(await runDirectSafeStart({ layout, system, tag: 'v2.0.0', fetchImpl })).toMatchObject({
    reason: 'update-release-rate-limited', releaseRetryAt: new Date(currentTime + 60_000).toISOString(),
  });
  expect(system.backupDatabase).not.toHaveBeenCalled();
  expect(system.startDsh).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
});

it.each(['successful startup', 'failed startup'])('verifies only the matching direct release asset and handles %s without staging', async (boot) => {
  const { layout, system, stage, dist, previous } = fixture();
  const state = path.join(layout.stateDir, 'update-state.json');
  fs.unlinkSync(state);
  const dshCompatibility = '0.2.2-rc.5';
  system.getUpdateCompatibility = () => dshCompatibility;
  const tag = 'v2.0.0';
  const repository = 'randomGGo/dsh-ai-one-person-company';
  const releaseUrl = 'https://github.com/' + repository + '/releases/tag/' + tag;
  const manifest = { format: 'dsh-workbench-update', formatVersion: 1, package: { name: '@local/dsh-workbench', version: '2.0.0' },
    channel: 'stable', dshCompatibility, source: { provider: 'github-releases', owner: 'randomGGo', repo: 'dsh-ai-one-person-company', tagName: tag, releaseUrl },
    installPolicy: stage.manifest.installPolicy, assets: [...stage.files].slice(0, 3).map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: hash(bytes) })) };
  const zip = encodeUpdateZip({ ...Object.fromEntries(stage.files), 'update-manifest.json': Buffer.from(JSON.stringify(manifest)) });
  const name = 'ai-workbench-update-from-1.0.0.zip';
  const label = 'workbench-from:1.0.0/' + 'a'.repeat(40) + '/' + dshCompatibility;
  const direct = { id: 61, name, label, state: 'uploaded', size: zip.length, digest: 'sha256:' + hash(zip) };
  const adjacent = { ...direct, id: 60, name: 'ai-workbench-update.zip' };
  const endpoint = 'https://api.github.com/repos/' + repository + '/releases';
  const tagUrl = endpoint + '/tags/' + tag;
  const directAssetUrl = endpoint + '/assets/61';
  const downloadUrl = 'https://github.com/' + repository + '/releases/download/' + tag + '/' + name;
  let servedAssets = [adjacent];
  let delivered = zip;
  const fetchImpl = vi.fn(async (url) => {
    if (url === tagUrl) return Response.json({ draft: false, prerelease: false, tag_name: tag, html_url: releaseUrl, assets: servedAssets });
    if (url === directAssetUrl) return Response.json({ name });
    if (url === downloadUrl) return new Response(delivered);
    throw new Error('unexpected request');
  });
  const upgrade = () => runDirectSafeStart({ layout, system, tag, fetchImpl });
  expect(await upgrade()).toEqual({ status: 'direct-update-unavailable', reason: 'update-release-asset-missing' });
  servedAssets = [adjacent, { ...direct, label: label.replace('a'.repeat(40), 'c'.repeat(40)) }];
  expect(await upgrade()).toEqual({ status: 'direct-update-unavailable', reason: 'update-release-baseline-mismatch' });
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([tagUrl, tagUrl]);
  expect(system.startDsh).not.toHaveBeenCalled();
  servedAssets = [adjacent, direct];
  delivered = Buffer.from(zip);
  delivered[0] ^= 1;
  expect(await upgrade()).toEqual({ status: 'direct-update-unavailable', reason: 'update-release-digest-mismatch' });
  expect(system.backupDatabase).not.toHaveBeenCalled();
  delivered = zip;
  fetchImpl.mockClear();
  const installed = boot === 'successful startup';
  system.startDsh.mockImplementationOnce(async () => {
    if (!installed) throw new Error('synthetic-start-failure');
    system.listProcesses.mockResolvedValue([42]);
    return 42;
  });
  const result = await upgrade();
  expect(result.status).toBe(installed ? 'installed-readback-accepted' : 'assets-rolled-back');
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([tagUrl, directAssetUrl, downloadUrl]);
  expect(system.backupDatabase).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(state)).toBe(false);
  const selected = installed ? stage.files : previous;
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(selected.get('index.mjs'));
  const active = JSON.parse(fs.readFileSync(path.join(layout.stateDir, 'safe-start', 'active.json')));
  expect(active.directRelease).toEqual({ tag, assetName: name, previousCommit: 'a'.repeat(40), nextCommit: 'b'.repeat(40) });
  if (!installed) {
    fetchImpl.mockClear();
    expect(await upgrade()).toEqual({ status: 'direct-update-unavailable', reason: 'safe-start-candidate-previously-rolled-back' });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([tagUrl]);
  }
});

it('stops before native launch when the installed assets fail verification with an update staged', async () => {
  const { run, system, dist } = fixture();
  fs.appendFileSync(path.join(dist, 'index.mjs'), '\n// changed fixture asset');
  expect(await run()).toMatchObject({ status: 'installed-integrity-blocked' });
  expect(system.readCandidate).not.toHaveBeenCalled();
  expect(system.startDsh).not.toHaveBeenCalled();
});

it('verifies installed assets with hard links while keeping launch and staged checks strict', async () => {
  const { dist, layout, run, system } = fixture();
  const buildTime = '2026-11-27T00:00:00.000Z';
  const installed = release('1.0.0', 'a'.repeat(40), buildTime);
  const source = path.join(layout.stateDir, 'pnpm-store');
  fs.mkdirSync(source);
  for (const [name, bytes] of installed) {
    const original = path.join(dist, name);
    fs.writeFileSync(path.join(source, name), bytes);
    fs.unlinkSync(original);
    fs.linkSync(path.join(source, name), original);
  }
  const hostUrl = pathToFileURL(path.join(dist, 'index.mjs')).href;
  const installedEvidence = () => readReleasePackageEvidence({ hostUrl, currentVersion: '1.0.0', runningBuildTime: buildTime }).installed;
  expect(installedEvidence()).toMatchObject({ status: 'verified-on-disk', build: { version: '1.0.0', buildTime } });
  expect(await run()).toMatchObject({ status: 'installed-integrity-blocked' });
  expect(system.startDsh).not.toHaveBeenCalled();

  fs.appendFileSync(path.join(source, 'index.mjs'), '\n// damaged hard-linked asset');
  expect(installedEvidence()).toEqual({ status: 'verification-failed' });

  const staged = path.join(layout.stateDir, 'staged');
  fs.mkdirSync(staged);
  for (const [name, bytes] of release('2.0.0', 'b'.repeat(40), buildTime)) fs.writeFileSync(path.join(staged, name), bytes);
  fs.writeFileSync(path.join(staged, 'update-manifest.json'), '{}');
  const stagedEvidence = () => readReleasePackageEvidence({ stageRoot: layout.stateDir, expectedDirectory: staged,
    staged: { path: staged, version: '2.0.0', channel: 'stable' } }).staged;
  expect(stagedEvidence()).toMatchObject({ status: 'legacy-record' });
  fs.linkSync(path.join(staged, 'index.mjs'), path.join(layout.stateDir, 'staged-link'));
  expect(stagedEvidence()).toMatchObject({ status: 'verification-failed' });
});

it('rechecks installed assets before falling back after a candidate error', async () => {
  const { run, system, dist } = fixture();
  system.readCandidate.mockImplementationOnce(async () => {
    fs.appendFileSync(path.join(dist, 'index.mjs'), '\n// changed during candidate read');
    throw new Error('candidate-unavailable');
  });
  expect(await run()).toEqual({ status: 'installed-integrity-blocked', reason: 'safe-start-asset-readback-mismatch' });
  expect(system.startDsh).not.toHaveBeenCalled();
});

it('holds the launcher lock, switches complete assets and accepts only after boot and read-only database checks', async () => {
  const { run, stage, system, dist, layout } = fixture();
  let releaseCandidate, entered;
  const reached = new Promise((resolve) => { entered = resolve; });
  system.readCandidate.mockImplementationOnce(async () => {
    entered();
    return new Promise((resolve) => { releaseCandidate = resolve; });
  });
  const first = run();
  await reached;
  let concurrent;
  try {
    concurrent = await run();
  } finally {
    system.startDsh.mockImplementationOnce(async () => {
      system.listProcesses.mockResolvedValue([42]);
      return 42;
    });
    releaseCandidate(stage);
  }
  const result = await first;
  expect(concurrent).toEqual({ status: 'launcher-already-running' });
  expect(result).toMatchObject({ status: 'installed-readback-accepted', version: '2.0.0', pid: 42 });
  expect(system.startDsh).toHaveBeenCalledWith(result.runId);
  expect(system.waitForHealth).toHaveBeenCalledWith(expect.objectContaining({
    challenge: result.runId, hostHash: hash(stage.files.get('index.mjs')),
  }));
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
  const stateRun = path.join(layout.stateDir, 'safe-start', 'runs', result.runId);
  const artifacts = path.join(layout.pluginRoot, 'update-runs', 'safe-start-' + result.runId);
  expect(JSON.parse(fs.readFileSync(path.join(layout.stateDir, 'safe-start', 'active.json'), 'utf8')))
    .toMatchObject({ phase: 'accepted', artifactLayoutVersion: 1 });
  expect(fs.existsSync(path.join(artifacts, 'assets', 'index.mjs'))).toBe(true);
  expect(fs.existsSync(path.join(stateRun, 'assets'))).toBe(false);
  expect(system.backupDatabase).toHaveBeenCalledWith(path.join(stateRun, 'workbench-backup.sqlite3'));
});

function additiveMigrationFixture({ effect = 'ceo-storage-additive', prefix = 'ceoStorage', tables = 3 } = {}) {
  const scenario = fixture();
  const { database, stage, system, layout } = scenario;
  Object.assign(database, { [prefix + 'Tables']: 0, rowCount: 5 });
  Object.assign(stage.manifest.installPolicy, { databaseSchemaEffect: effect, migratedSchemaHash: 'e'.repeat(64) });
  stage.manifest.source = { tagName: 'v2.0.0' };
  stage.provenance = { source: { commit: 'b'.repeat(40) } };
  stage.releaseAssetName = 'ai-workbench-update-from-1.0.0.zip';
  const migrated = { ...database, schemaHash: 'e'.repeat(64), dataHash: 'a'.repeat(64), [prefix + 'Tables']: tables,
    [prefix + 'BaselineSchemaHash']: database.schemaHash, [prefix + 'BaselineDataHash']: database.dataHash };
  return { ...scenario, migrated, runDirect: () => runSafeStart({ layout, system, direct: true }) };
}

it.each([5, 6])('accepts the exact cold CEO migration at row count %s and rejects staged installation', async (rowCount) => {
  const { run, runDirect, system, migrated, stage, dist, previous } = additiveMigrationFixture();
  await expect(run()).resolves.toMatchObject({ status: 'started-current', reason: 'safe-start-review-evidence-required' });
  expect(system.backupDatabase).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  system.waitForHealth.mockImplementationOnce(async () => {
    system.listProcesses.mockResolvedValue([42]);
    system.inspectDatabase.mockResolvedValue({ ...migrated, rowCount });
    return { pid: 42, version: '2.0.0' };
  });
  await expect(runDirect()).resolves.toMatchObject({ status: 'installed-readback-accepted', version: '2.0.0' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
});

it('cold-updates operations storage only on the direct reviewed route and rolls back assets without replacing added records', async () => {
  const fixture = () => additiveMigrationFixture({ effect: 'operations-storage-additive', prefix: 'operationsStorage', tables: 17 });
  const accepted = fixture();
  expect(await accepted.run()).toMatchObject({ status: 'started-current', reason: 'safe-start-review-evidence-required' });
  accepted.system.waitForHealth.mockImplementationOnce(async () => {
    accepted.system.listProcesses.mockResolvedValue([42]);
    accepted.system.inspectDatabase.mockResolvedValue(accepted.migrated);
    return { pid: 42 };
  });
  expect(await accepted.runDirect()).toMatchObject({ status: 'installed-readback-accepted' });

  const failed = fixture();
  failed.system.waitForHealth.mockImplementationOnce(async () => {
    failed.system.listProcesses.mockResolvedValue([42]);
    failed.system.inspectDatabase.mockResolvedValue({ ...failed.migrated, dataHash: 'b'.repeat(64), rowCount: 6 });
    throw new Error('fixture-host-timeout');
  });
  expect(await failed.runDirect()).toMatchObject({ status: 'rollback-pending-dsh-running' });
  failed.system.listProcesses.mockResolvedValue([]);
  expect(await failed.run()).toMatchObject({ status: 'assets-rolled-back', observedDataChange: true });
  expect(failed.system.backupDatabase).toHaveBeenCalledOnce();
  expect(fs.readFileSync(path.join(failed.dist, 'index.mjs'))).toEqual(failed.previous.get('index.mjs'));
});

it('resumes a cold rollback after the new host stops, keeping records created after the backup', async () => {
  const { run, runDirect, system, migrated, layout, dist, previous } = additiveMigrationFixture();
  system.waitForHealth.mockImplementationOnce(async () => {
    system.listProcesses.mockResolvedValue([42]);
    system.inspectDatabase.mockResolvedValue({ ...migrated, rowCount: 6, dataHash: 'b'.repeat(64) });
    throw new Error('fixture-host-timeout');
  });
  await expect(runDirect()).resolves.toMatchObject({ status: 'rollback-pending-dsh-running' });
  system.listProcesses.mockResolvedValue([]);
  await expect(run()).resolves.toMatchObject({ status: 'assets-rolled-back', observedDataChange: true });
  const journal = JSON.parse(fs.readFileSync(path.join(layout.stateDir, 'safe-start', 'active.json'), 'utf8'));
  expect(journal).toMatchObject({ phase: 'rolled-back', databaseRestored: false });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  expect(system.backupDatabase).toHaveBeenCalledTimes(1);
});

it.each([{ ceoStorageTables: 2 }, { ceoStorageBaselineSchemaHash: 'b'.repeat(64) }])(
  'does not restore assets against an unrecognized migrated database %j', async (changed) => {
    const { runDirect, system, migrated, stage, dist } = additiveMigrationFixture();
    system.waitForHealth.mockImplementationOnce(async () => {
      system.inspectDatabase.mockResolvedValue({ ...migrated, ...changed });
      throw new Error('fixture-host-timeout');
    });
    await expect(runDirect()).resolves.toMatchObject({ status: 'rollback-blocked', reason: 'safe-start-database-needs-review' });
    expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
  },
);

it('retries with a different authenticated build on the already migrated database without tolerating missing records', async () => {
  const { runDirect, system, migrated, database, stage } = additiveMigrationFixture();
  Object.assign(database, { ...migrated, rowCount: 6, dataHash: 'b'.repeat(64) });
  system.waitForHealth.mockImplementationOnce(async () => {
    system.inspectDatabase.mockResolvedValue(migrated);
    return { pid: 42, version: '2.0.0' };
  });
  await expect(runDirect()).resolves.toMatchObject({ status: 'assets-rolled-back', observedDataChange: true });
  Object.assign(database, migrated);
  stage.archiveDigest = `sha256:${'8'.repeat(64)}`;
  system.waitForHealth.mockImplementationOnce(async () => {
    system.listProcesses.mockResolvedValue([42]);
    return { pid: 42, version: '2.0.0' };
  });
  await expect(runDirect()).resolves.toMatchObject({ status: 'installed-readback-accepted', version: '2.0.0' });
});

it('blocks the candidate switch when the startup configuration changes during the final database check', async () => {
  const { run, system, database, dist, previous } = fixture();
  system.inspectDatabase.mockResolvedValueOnce(database).mockImplementationOnce(async () => {
    system.checkUpdateEnvironment.mockResolvedValue('2'.repeat(64));
    return database;
  });

  await expect(run()).resolves.toMatchObject({ status: 'rollback-blocked', reason: 'safe-start-boot-configuration-changed' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  expect(system.startDsh).not.toHaveBeenCalled();
});

it('leaves the journal recoverable when the configuration changes after switching to candidate assets', async () => {
  const { run, system, stage, dist, layout, previous } = fixture();
  const originalRename = fs.renameSync;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    originalRename(from, to);
    if (to === dist && from.endsWith('.new')) system.checkUpdateEnvironment.mockResolvedValue('2'.repeat(64));
  });

  await expect(run()).resolves.toMatchObject({ status: 'rollback-blocked', reason: 'safe-start-boot-configuration-changed' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
  expect(readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart).toMatchObject({
    phase: 'awaiting-shutdown', recoveryBlock: 'boot-configuration-changed',
  });
  expect(system.startDsh).not.toHaveBeenCalled();

  rename.mockRestore();
  system.checkUpdateEnvironment.mockResolvedValue('1'.repeat(64));
  expect(await run()).toMatchObject({ status: 'assets-rolled-back' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  expect(system.startDsh).toHaveBeenCalledTimes(1);
});

it.each([false, true])('resumes an interrupted cold switch and preserves newer data (legacy path: %s)', async (legacy) => {
  const { run, system, database, dist, previous, layout } = fixture();
  const originalRename = fs.renameSync;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    originalRename(from, to);
    if (from === dist && to.endsWith('.old')) system.listProcesses.mockResolvedValue([73]);
  });
  const interrupted = await run();
  expect(interrupted.status).toBe('rollback-pending-dsh-running');
  expect(fs.existsSync(dist)).toBe(false);
  expect(system.startDsh).not.toHaveBeenCalled();
  rename.mockRestore();
  if (legacy) {
    const { runId } = interrupted;
    const control = path.join(layout.stateDir, 'safe-start');
    const artifacts = path.join(layout.pluginRoot, 'update-runs', 'safe-start-' + runId);
    fs.renameSync(path.join(artifacts, 'assets'), path.join(control, 'runs', runId, 'assets'));
    const swapped = `dist.safe-start-${runId}.old`;
    fs.renameSync(path.join(artifacts, swapped), path.join(layout.pluginRoot, swapped));
    const journal = path.join(control, 'active.json');
    const { artifactLayoutVersion, ...record } = JSON.parse(fs.readFileSync(journal, 'utf8'));
    expect(artifactLayoutVersion).toBe(1);
    fs.writeFileSync(journal, JSON.stringify(record));
  }
  system.listProcesses.mockResolvedValue([]);
  system.inspectDatabase.mockResolvedValue({ ...database, dataHash: 'e'.repeat(64) });
  const liveData = path.join(layout.stateDir, 'untouched-fixture-data');
  fs.writeFileSync(liveData, 'written after backup');
  const resumed = await run();
  expect(resumed).toMatchObject({ status: 'assets-rolled-back', runId: interrupted.runId, observedDataChange: true });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  expect(fs.readFileSync(liveData, 'utf8')).toBe('written after backup');
  expect(system.startDsh).toHaveBeenCalledWith();
});

it('checks the rolled-back digest locally before starting the restored version again', async () => {
  const { run, system, stage, layout, dist, previous } = fixture();
  system.waitForHealth.mockRejectedValueOnce(new Error('fixture-host-timeout'));
  expect(await run()).toMatchObject({ status: 'assets-rolled-back' });
  const journal = path.join(layout.stateDir, 'safe-start', 'active.json');
  const rollback = fs.readFileSync(journal);
  system.readCandidate.mockClear();
  system.readCandidate.mockResolvedValueOnce(null);

  expect(await run()).toEqual({ status: 'started-current', pid: 42 });
  expect(system.readCandidate).toHaveBeenCalledWith('1.0.0', stage.archiveDigest);
  expect(system.backupDatabase).toHaveBeenCalledTimes(1);
  expect(system.waitForHealth).toHaveBeenCalledTimes(1);
  expect(system.startDsh).toHaveBeenLastCalledWith();
  expect(fs.readFileSync(journal)).toEqual(rollback);
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
});

it('holds failed candidate assets for inspection if the database schema changed during its boot', async () => {
  const { run, system, stage, database, dist, layout, previous } = fixture();
  system.waitForHealth.mockImplementationOnce(async () => {
    system.inspectDatabase.mockResolvedValue({ ...database, schemaHash: 'e'.repeat(64) });
    throw new Error('fixture-host-timeout');
  });
  const blocked = await run();
  expect(blocked).toMatchObject({ status: 'rollback-blocked', reason: 'safe-start-database-needs-review' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
  expect(system.startDsh).toHaveBeenCalledTimes(1);
  const lastSafeStart = () => readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart;
  expect(lastSafeStart()).toEqual({ phase: 'awaiting-shutdown', previousVersion: '1.0.0', nextVersion: '2.0.0', recoveryBlock: 'schema-changed' });
  expect(await run()).toMatchObject({ status: 'rollback-blocked', runId: blocked.runId });
  expect(system.startDsh).toHaveBeenCalledTimes(1);
  system.inspectDatabase.mockResolvedValue({ ...database, dataHash: 'e'.repeat(64) });
  expect(await run()).toMatchObject({ status: 'assets-rolled-back', runId: blocked.runId, observedDataChange: true });
  expect(lastSafeStart()).toEqual({ phase: 'rolled-back', previousVersion: '1.0.0', nextVersion: '2.0.0' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
});

it('keeps the new assets in place when the database schema changes while rollback is prepared', async () => {
  const { run, system, stage, database, dist, layout } = fixture();
  system.waitForHealth.mockImplementationOnce(async () => {
    system.inspectDatabase.mockResolvedValueOnce(database);
    system.inspectDatabase.mockResolvedValue({ ...database, schemaHash: 'e'.repeat(64) });
    throw new Error('fixture-host-timeout');
  });

  expect(await run()).toMatchObject({ status: 'rollback-blocked' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
  expect(readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart).toMatchObject({
    phase: 'awaiting-shutdown', recoveryBlock: 'schema-changed',
  });
  expect(system.startDsh).toHaveBeenCalledTimes(1);
});

it.each(['before restoring assets', 'before restarting the restored Host'])(
  'keeps recovery pending when the startup configuration changes %s',
  async (point) => {
    const { run, system, stage, database, dist, layout, previous } = fixture();
    const beforeRestore = point === 'before restoring assets';
    system.waitForHealth.mockImplementationOnce(async () => {
      system.inspectDatabase.mockResolvedValueOnce(database);
      if (!beforeRestore) system.inspectDatabase.mockResolvedValueOnce(database);
      system.inspectDatabase.mockImplementationOnce(async () => {
        system.checkUpdateEnvironment.mockResolvedValue('2'.repeat(64));
        return database;
      });
      throw new Error('fixture-host-timeout');
    });

    await expect(run()).resolves.toMatchObject({ status: 'rollback-blocked', reason: 'safe-start-boot-configuration-changed' });
    const expected = beforeRestore ? stage.files : previous;
    expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(expected.get('index.mjs'));
    expect(readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart).toMatchObject({
      phase: 'awaiting-shutdown', recoveryBlock: 'boot-configuration-changed',
    });
    expect(system.startDsh).toHaveBeenCalledTimes(1);

    system.checkUpdateEnvironment.mockResolvedValue('1'.repeat(64));
    expect(await run()).toMatchObject({ status: 'assets-rolled-back' });
    expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
    expect(system.startDsh).toHaveBeenCalledTimes(2);
  },
);

it('records a backup asset verification block and clears it after the exact original assets are restored', async () => {
  const { run, system, stage, dist, layout, previous } = fixture();
  let changedAsset;
  system.waitForHealth.mockImplementationOnce(async ({ challenge }) => {
    changedAsset = path.join(layout.pluginRoot, 'update-runs', 'safe-start-' + challenge, 'assets', 'index.mjs');
    fs.appendFileSync(changedAsset, '\n// synthetic unexpected bytes');
    throw new Error('fixture-host-timeout');
  });

  const blocked = await run();
  expect(blocked).toMatchObject({ status: 'rollback-blocked', reason: 'safe-start-asset-readback-mismatch' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
  expect(system.startDsh).toHaveBeenCalledTimes(1);
  const lastSafeStart = () => readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart;
  expect(lastSafeStart()).toEqual({ phase: 'awaiting-shutdown', previousVersion: '1.0.0', nextVersion: '2.0.0',
    recoveryBlock: 'assets-unverified' });

  fs.writeFileSync(changedAsset, previous.get('index.mjs'));
  expect(await run()).toMatchObject({ status: 'assets-rolled-back', runId: blocked.runId });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  expect(lastSafeStart()).toEqual({ phase: 'rolled-back', previousVersion: '1.0.0', nextVersion: '2.0.0' });
});

it('does not mark recovery finished or start the old Host if the database cannot be inspected after switching assets', async () => {
  const { run, system, database, dist, layout, previous } = fixture();
  system.waitForHealth.mockRejectedValueOnce(new Error('fixture-host-timeout'));
  const originalRename = fs.renameSync;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    originalRename(from, to);
    if (to === dist && from.endsWith('.old')) system.inspectDatabase.mockRejectedValue(new Error('fixture-inspect-failed'));
  });

  const blocked = await run();
  expect(blocked).toMatchObject({ status: 'rollback-blocked' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  expect(readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart).toMatchObject({
    phase: 'awaiting-shutdown', recoveryBlock: 'database-check-failed',
  });
  expect(fs.existsSync(path.join(layout.stateDir, 'safe-start', 'runs', blocked.runId, 'result.json'))).toBe(false);
  expect(await run()).toMatchObject({ status: 'rollback-blocked', runId: blocked.runId });
  expect(system.startDsh).toHaveBeenCalledTimes(1);

  rename.mockRestore();
  system.inspectDatabase.mockResolvedValue({ ...database, dataHash: 'e'.repeat(64) });
  expect(await run()).toMatchObject({ status: 'assets-rolled-back', runId: blocked.runId, observedDataChange: true });
  expect(system.startDsh).toHaveBeenCalledTimes(2);
});

it('leaves recovery pending when a separate DSH process appears before the restart', async () => {
  const { run, system, dist, layout, previous } = fixture();
  system.waitForHealth.mockRejectedValueOnce(new Error('fixture-host-timeout'));
  const originalRename = fs.renameSync;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    originalRename(from, to);
    if (to === dist && from.endsWith('.old')) system.listProcesses.mockResolvedValue([73]);
  });

  const pending = await run();
  expect(pending).toMatchObject({ status: 'rollback-pending-dsh-running' });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  expect(readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart).toMatchObject({ phase: 'awaiting-shutdown' });
  expect(system.startDsh).toHaveBeenCalledTimes(1);

  rename.mockRestore();
  system.listProcesses.mockResolvedValue([]);
  expect(await run()).toMatchObject({ status: 'assets-rolled-back', runId: pending.runId });
  expect(system.startDsh).toHaveBeenCalledTimes(2);
});

it('records database inspection failures without exposing raw diagnostics in the version page', async () => {
  const { run, system, layout, stage, dist } = fixture();
  system.waitForHealth.mockImplementationOnce(async () => {
    system.inspectDatabase.mockRejectedValue(new Error('fixture-private-database-path'));
    throw new Error('fixture-host-timeout');
  });
  expect(await run()).toMatchObject({ status: 'rollback-blocked', reason: 'safe-start-database-needs-review' });
  expect(readReleasePackageEvidence({ stateDir: layout.stateDir }).lastSafeStart).toEqual({
    phase: 'awaiting-shutdown', previousVersion: '1.0.0', nextVersion: '2.0.0', recoveryBlock: 'database-check-failed',
  });
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(stage.files.get('index.mjs'));
  expect(system.startDsh).toHaveBeenCalledTimes(1);
});

it('writes a bounded local readiness receipt only for a valid launcher challenge', () => {
  const { layout, dist, previous } = fixture();
  const challenge = '00000000-0000-4000-8000-000000000001';
  const runDir = path.join(layout.stateDir, 'safe-start', 'runs', challenge);
  const hostUrl = pathToFileURL(path.join(dist, 'index.mjs')).href;
  fs.mkdirSync(runDir, { recursive: true });
  vi.stubEnv('WORKBENCH_SAFE_START_CHALLENGE', '../invalid');
  const state = { stateDir: layout.stateDir, version: '1.0.0', dshCompatibility: '0.2.1-rc.5', hostUrl };
  publishSafeStartHealth(state);
  expect(fs.readdirSync(runDir)).toEqual([]);
  vi.stubEnv('WORKBENCH_SAFE_START_CHALLENGE', challenge);
  publishSafeStartHealth(state);
  expect(JSON.parse(fs.readFileSync(path.join(runDir, 'host-ready.json'), 'utf8'))).toEqual({
    challenge, version: state.version, dshCompatibility: state.dshCompatibility, hostHash: hash(previous.get('index.mjs')), pid: process.pid,
  });
});

function liveFixture({ checkpoint = false, rotation = false } = {}) {
  const scenario = fixture();
  const { system, layout, stage, dist, database } = scenario;
  database.liveUpdateDataHash = database.dataHash;
  const oldTime = '2026-11-21T00:00:00.000Z';
  const newTime = '2026-11-22T00:00:00.000Z';
  for (const [name, bytes] of release('1.0.0', 'a'.repeat(40), oldTime, rotation ? 1 : undefined, rotation ? 1 : undefined)) fs.writeFileSync(path.join(dist, name), bytes);
  stage.files = release('2.0.0', 'b'.repeat(40), newTime, checkpoint ? 1 : undefined, rotation ? 1 : undefined);
  const dbFile = path.join(layout.stateDir, 'workbench.sqlite3');
  fs.writeFileSync(dbFile, 'baseline');
  let hostPid = 4242;
  let host;
  const start = () => {
    const runningBuildTime = verifyReleaseProvenance(path.join(dist, 'release-provenance.json')).build.startedAt;
    host = { hostInstanceId: randomUUID(), runningBuildTime, hold: createUpdateMaintenance({
      initialOperationId: readLiveUpdateHold(layout.stateDir), readPersistentOperation: () => readLiveUpdateHold(layout.stateDir),
    }) };
  };
  start();
  const previousInstanceId = host.hostInstanceId;
  let busy = false;
  let queued = false;
  let parkedRotation = false;
  let contextMatches = true;
  const read = () => {
    const maintenance = host.hold.status();
    if (maintenance.active) maintenance.execution = { watches: Number(busy), operations: 0, launching: 0, preparing: 0, activeCount: 0, hasQueuedHandoffs: queued,
      hasParkedRotations: parkedRotation };
    return { hostPid, hostInstanceId: host.hostInstanceId, runningBuildTime: host.runningBuildTime, liveUpdateProtocol: 1,
      ...(checkpoint ? { liveUpdateQueueProtocol: 1 } : {}), ...(rotation ? { liveUpdateRotationProtocol: 1 } : {}), maintenance };
  };
  Object.assign(system, {
    checkUpdateEnvironment: vi.fn(async () => ({ hash: (contextMatches ? '1' : '2').repeat(64), hostPid })),
    withReloadLock: vi.fn((operation) => operation()),
    readRuntime: vi.fn(async () => read()),
    beginMaintenance: vi.fn(async ({ operationId, hostInstanceId }) => {
      expect(hostInstanceId).toBe(host.hostInstanceId);
      return host.hold.begin(operationId);
    }),
    endMaintenance: vi.fn(async ({ operationId, hostInstanceId }) => {
      expect(hostInstanceId).toBe(host.hostInstanceId);
      return host.hold.end(operationId);
    }),
    reloadPlugin: vi.fn(async () => {
      expect(readLiveUpdateHold(layout.stateDir)).toBeTruthy();
      start();
      return { application: 'applied' };
    }),
    waitForRuntime: vi.fn(async () => read()),
  });
  return { ...scenario, dbFile, oldTime, newTime, getRuntime: read,
    setBusy: (value) => { busy = value; }, setQueued: (value) => { queued = value; }, setParkedRotation: (value) => { parkedRotation = value; }, setContextMatches: (value) => { contextMatches = value; },
    live: () => runLiveUpdate({ layout, system, expectedArchiveDigest: stage.archiveDigest }), previousInstanceId,
    restartHost: () => { hostPid++; start(); },
    makeLatestWork: () => {
      database.dataHash = database.liveUpdateDataHash = 'e'.repeat(64);
      fs.writeFileSync(dbFile, '最新真实数据保留');
    },
  };
}

it('holds maintenance across a same-process plugin reload and releases only after exact readback', async () => {
  const scenario = liveFixture();
  const { system, layout } = scenario;
  const apply = system.reloadPlugin.getMockImplementation();
  system.reloadPlugin.mockImplementationOnce(async () => {
    const old = scenario.getRuntime();
    expect(old.maintenance.active).toBe(true);
    await expect(system.endMaintenance({ hostInstanceId: old.hostInstanceId, operationId: old.maintenance.operationId }))
      .rejects.toThrow('workbench-live-update-held-by-coordinator');
    expect(await runSafeStart({ layout, system })).toEqual({ status: 'launcher-already-running' });
    await apply();
    const fresh = scenario.getRuntime();
    expect(fresh.hostInstanceId).not.toBe(scenario.previousInstanceId);
    expect(fresh.maintenance.operationId).toBe(old.maintenance.operationId);
    return { application: 'applied' };
  });
  expect(await scenario.live()).toMatchObject({ status: 'accepted', appliedBuildTime: scenario.newTime });
  expect(readLiveUpdateStatus({ layout, hostPid: scenario.getRuntime().hostPid }))
    .toMatchObject({ status: 'accepted', appliedBuildTime: scenario.newTime });
  expect(scenario.getRuntime()).toMatchObject({ runningBuildTime: scenario.newTime, maintenance: { active: false }, hostPid: 4242 });
  expect(readLiveUpdateHold(layout.stateDir)).toBe(null);
  expect(system.backupDatabase).toHaveBeenCalledOnce();
  expect(system.startDsh).not.toHaveBeenCalled();
  scenario.restartHost();
  expect(readLiveUpdateStatus({ layout, hostPid: scenario.getRuntime().hostPid }))
    .toEqual({ status: 'idle', recoveryRequired: false });
  expect(readLiveUpdateStatus({ layout, hostPid: 4242 })).toMatchObject({ status: 'accepted', appliedBuildTime: scenario.newTime });
});

it('durably binds a queue checkpoint before parking and resumes only after verified assets and maintenance release', async () => {
  const f = liveFixture({ checkpoint: true });
  const proof = { version: 1, count: 2, digest: 'd'.repeat(64) };
  const journal = () => JSON.parse(fs.readFileSync(path.join(f.layout.stateDir, 'safe-start', 'live-active.json'), 'utf8'));
  f.setQueued(true);
  const steps = [];
  f.system.updateQueueCheckpoint = vi.fn(async ({ state, operationId, hostInstanceId }) => {
    steps.push(state);
    expect(hostInstanceId).toBe(f.getRuntime().hostInstanceId);
    expect(operationId).toBe(journal().id);
    if (state === 'plan') {
      expect(readLiveUpdateHold(f.layout.stateDir)).toBe(operationId);
      expect(journal().queueCheckpoint).toBeUndefined();
      return proof;
    }
    expect(journal().queueCheckpoint).toEqual(proof);
    if (state === 'park') {
      expect(journal().phase).toBe('holding');
      expect(readLiveUpdateHold(f.layout.stateDir)).toBe(operationId);
      f.setQueued(false);
      return proof;
    }
    expect(f.getRuntime()).toMatchObject({ runningBuildTime: f.newTime, maintenance: { active: false } });
    expect(readLiveUpdateHold(f.layout.stateDir)).toBeNull();
    expect(journal()).toMatchObject({ phase: 'verified', outcome: 'accepted' });
    f.setQueued(true);
    return { status: 'settled', resumed: 2 };
  });
  expect(await f.live()).toMatchObject({ status: 'accepted' });
  expect(steps).toEqual(['plan', 'park', 'resume']);
  expect(f.system.backupDatabase).toHaveBeenCalledExactlyOnceWith(expect.any(String), journal().id);
  expect(await runLiveUpdate({ layout: f.layout, system: f.system, mode: 'recover' })).toEqual({ status: 'no-recovery-required' });
  expect(steps).toEqual(['plan', 'park', 'resume']);
});

it.each(['accepted', 'restored', 'cancelled'])('seals a started rotation and releases it from the verified %s build', async (outcome) => {
  const f = liveFixture({ checkpoint: true, rotation: true });
  const proof = { version: 1, count: 0, digest: 'a'.repeat(64), rotations: [{ handoffId: randomUUID(), digest: 'd'.repeat(64) }] };
  const journal = () => JSON.parse(fs.readFileSync(path.join(f.layout.stateDir, 'safe-start', 'live-active.json'), 'utf8'));
  f.setParkedRotation(true);
  if (outcome === 'cancelled') f.setBusy(true);
  if (outcome === 'restored') {
    const apply = f.system.reloadPlugin.getMockImplementation();
    f.system.reloadPlugin.mockImplementationOnce(async () => { await apply(); return { application: 'rejected' }; });
  }
  const steps = [];
  let launched = 0;
  f.system.updateQueueCheckpoint = vi.fn(async ({ state, operationId }) => {
    steps.push(state);
    expect(operationId).toBe(journal().id);
    if (state !== 'resume') {
      expect(readLiveRotationHold(f.layout.stateDir)).toBe(operationId);
      expect(journal()).toMatchObject({ phase: 'holding', rotationProtocol: 1 });
      if (state === 'park') expect(journal().queueCheckpoint).toEqual(proof);
      return proof;
    }
    expect(journal()).toMatchObject({ phase: 'verified', outcome, rotationProtocol: 1 });
    expect(journal().queueCheckpoint).toEqual(outcome === 'cancelled' ? undefined : proof);
    expect(readLiveUpdateHold(f.layout.stateDir)).toBeNull();
    expect(f.getRuntime()).toMatchObject({ runningBuildTime: outcome === 'accepted' ? f.newTime : f.oldTime, maintenance: { active: false } });
    launched += 1;
    return outcome === 'restored' ? { status: 'settled', resumed: 0, needsReview: 1 } : { status: 'settled', resumed: 1 };
  });
  const expected = { status: outcome, ...(outcome === 'restored' && { needsTaskReview: 1 }) };
  expect(await f.live()).toMatchObject(expected);
  expect(readLiveUpdateStatus({ layout: f.layout })).toMatchObject(expected);
  expect(steps).toEqual(outcome === 'cancelled' ? ['resume'] : ['plan', 'park', 'resume']);
  expect(f.system.backupDatabase).toHaveBeenCalledTimes(outcome === 'cancelled' ? 0 : 1);
  expect(await runLiveUpdate({ layout: f.layout, system: f.system, mode: 'recover' })).toEqual({ status: 'no-recovery-required' });
  expect(launched).toBe(1);
});

it('reconciles a lost resume receipt from the same verified journal without switching or rolling back again', async () => {
  const f = liveFixture({ checkpoint: true });
  f.setQueued(true);
  const proof = { version: 1, count: 1, digest: 'c'.repeat(64) };
  let markerPresent = false;
  let resumed = 0;
  const states = [];
  f.system.updateQueueCheckpoint = vi.fn(async ({ state }) => {
    states.push(state);
    if (state === 'plan') return proof;
    if (state === 'park') {
      markerPresent = true;
      f.setQueued(false);
      return proof;
    }
    if (markerPresent) {
      markerPresent = false;
      resumed++;
      throw new Error('synthetic-reply-lost');
    }
    return { status: 'settled', resumed: 0 };
  });
  expect(await f.live()).toMatchObject({ status: 'live-update-recovery-blocked', reason: 'synthetic-reply-lost' });
  expect(readLiveUpdateStatus({ layout: f.layout })).toMatchObject({ recoveryRequired: true });
  expect(await runSafeStart({ layout: f.layout, system: f.system })).toEqual({ status: 'live-update-recovery-pending' });
  f.restartHost();
  expect(await runLiveUpdate({ layout: f.layout, system: f.system, mode: 'recover' })).toMatchObject({ status: 'accepted' });
  expect(f.system.reloadPlugin).toHaveBeenCalledOnce();
  expect(states).toEqual(['plan', 'park', 'resume', 'resume']);
  expect(resumed).toBe(1);
});

it('rejects a staged archive digest mismatch before creating a hold or backing up data', async () => {
  const scenario = liveFixture();
  const { layout, system, dist, previous } = scenario;
  const result = await runLiveUpdate({ layout, system, expectedArchiveDigest: `sha256:${'0'.repeat(64)}` });
  expect(result).toEqual({ status: 'candidate-digest-mismatch', reason: 'candidate-digest-mismatch' });
  expect(readLiveUpdateHold(layout.stateDir)).toBe(null);
  expect(system.backupDatabase).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
});

it.each([{ previousCommit: 'c'.repeat(40) }, { databaseSchemaEffect: 'ceo-storage-additive', migratedSchemaHash: 'e'.repeat(64) }])(
  'does not use live reload for an incompatible or cold-only release %j', async (policy) => {
    const { layout, system, stage, dist, previous } = liveFixture();
    Object.assign(stage.manifest.installPolicy, policy);
    const result = await runLiveUpdate({ layout, system, expectedArchiveDigest: stage.archiveDigest });
    expect(result).toEqual({ status: 'candidate-review-required' });
    expect(readLiveUpdateHold(layout.stateDir)).toBe(null);
    expect(system.backupDatabase).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dist, 'index.mjs'))).toEqual(previous.get('index.mjs'));
  },
);

it('reports confirmed work still settling and leaves the assets in place', async () => {
  const scenario = liveFixture();
  scenario.setBusy(true);
  expect(await scenario.live()).toMatchObject({ status: 'cancelled', reason: 'live-update-settling-tasks' });
  expect(scenario.getRuntime()).toMatchObject({ hostInstanceId: scenario.previousInstanceId, maintenance: { active: false } });
  expect(scenario.system.reloadPlugin).not.toHaveBeenCalled();
  expect(scenario.system.backupDatabase).not.toHaveBeenCalled();
});

it('releases the hold on the first verified queued read and permits a later upgrade after the original work runs', async () => {
  const scenario = liveFixture();
  const { layout, system } = scenario;
  const read = vi.fn(async () => scenario.getRuntime());
  system.waitForRuntime.mockImplementation((expected) => waitForLiveUpdateRuntime(read, expected));
  scenario.setQueued(true);
  expect(await scenario.live()).toMatchObject({ status: 'cancelled', reason: 'live-update-queued-handoffs' });
  expect(read).toHaveBeenCalledOnce();
  expect(system.endMaintenance).toHaveBeenCalledOnce();
  expect(system.reloadPlugin).not.toHaveBeenCalled();
  expect(system.backupDatabase).not.toHaveBeenCalled();
  expect(scenario.getRuntime()).toMatchObject({ hostInstanceId: scenario.previousInstanceId, maintenance: { active: false } });
  expect(readLiveUpdateHold(layout.stateDir)).toBeNull();
  expect(readLiveUpdateStatus({ layout, hostPid: 4242 })).toMatchObject({ status: 'cancelled', reason: 'live-update-queued-handoffs' });

  scenario.setQueued(false);
  expect(await scenario.live()).toMatchObject({ status: 'accepted', appliedBuildTime: scenario.newTime });
  expect(system.reloadPlugin).toHaveBeenCalledOnce();
});

it('does not report a prior maintenance holder as the source of the current queue', async () => {
  const scenario = liveFixture();
  scenario.setQueued(true);
  scenario.system.waitForRuntime.mockImplementationOnce(async () => {
    const runtime = scenario.getRuntime();
    return { ...runtime, maintenance: { ...runtime.maintenance, operationId: randomUUID() } };
  });
  expect(await scenario.live()).toMatchObject({ status: 'cancelled', reason: 'live-update-work-or-host-not-ready' });
  expect(scenario.system.reloadPlugin).not.toHaveBeenCalled();
  expect(scenario.system.backupDatabase).not.toHaveBeenCalled();
});

it('restores assets and keeps workspace changes if a loaded candidate modified business records', async () => {
  const scenario = liveFixture();
  const { system } = scenario;
  const apply = system.reloadPlugin.getMockImplementation();
  system.reloadPlugin.mockImplementationOnce(async () => {
    const result = await apply();
    scenario.makeLatestWork();
    return result;
  });
  expect(await scenario.live()).toMatchObject({ status: 'restored', reason: 'live-update-workspace-changed-after-reload' });
  expect(scenario.getRuntime()).toMatchObject({ runningBuildTime: scenario.oldTime, maintenance: { active: false } });
  expect(fs.readFileSync(scenario.dbFile, 'utf8')).toBe('最新真实数据保留');
});

it('waits for the HMR queue before replacing assets and restores them before releasing it', async () => {
  const scenario = liveFixture();
  const { system, dist } = scenario;
  const installedBuild = () => verifyReleaseProvenance(path.join(dist, 'release-provenance.json')).build.startedAt;
  let ready;
  const waiting = new Promise((resolve) => { ready = resolve; });
  let allow;
  const clearQueue = new Promise((resolve) => { allow = resolve; });
  let locked = false;
  system.withReloadLock.mockImplementation(async (operation) => {
    ready();
    await clearQueue;
    locked = true;
    try {
      const outcome = await operation();
      expect(installedBuild()).toBe(scenario.oldTime);
      return outcome;
    } finally { locked = false; }
  });
  const reload = system.reloadPlugin.getMockImplementation();
  system.reloadPlugin.mockImplementation(async () => {
    expect(locked).toBe(true);
    return reload();
  }).mockImplementationOnce(async () => {
    expect(locked).toBe(true);
    expect(installedBuild()).toBe(scenario.newTime);
    await reload();
    throw new Error('fixture-update-activation-failed');
  });
  const operation = scenario.live();
  await waiting;
  const before = installedBuild();
  allow();
  expect(before).toBe(scenario.oldTime);
  expect(await operation).toMatchObject({ status: 'restored', reason: 'fixture-update-activation-failed' });
  expect(system.reloadPlugin).toHaveBeenCalledTimes(2);
  expect(system.withReloadLock).toHaveBeenCalledOnce();
});

it.each([false, true])('recovers a live switch in the original context and preserves newer data (legacy path: %s)', async (legacy) => {
  const scenario = liveFixture();
  const { system, layout } = scenario;
  system.reloadPlugin.mockImplementationOnce(async () => {
    scenario.makeLatestWork();
    scenario.setContextMatches(false);
    return { application: 'failed' };
  });
  expect(await scenario.live()).toMatchObject({ status: 'live-update-recovery-blocked', reason: 'live-update-context-changed' });
  expect(readLiveUpdateHold(layout.stateDir)).toBeTruthy();
  expect(await runSafeStart({ layout, system })).toEqual({ status: 'live-update-recovery-pending' });
  const control = path.join(layout.stateDir, 'safe-start');
  const journal = path.join(control, 'live-active.json');
  const { artifactLayoutVersion, ...record } = JSON.parse(fs.readFileSync(journal, 'utf8'));
  const artifacts = path.join(layout.pluginRoot, 'update-runs', 'live-' + record.id);
  expect(artifactLayoutVersion).toBe(1);
  expect(fs.existsSync(path.join(control, 'live-' + record.id, 'assets'))).toBe(false);
  expect(fs.existsSync(path.join(artifacts, 'assets', 'index.mjs'))).toBe(true);
  if (legacy) {
    fs.renameSync(path.join(artifacts, 'assets'), path.join(control, 'live-' + record.id, 'assets'));
    const swapped = `dist.live-${record.id}.old`;
    fs.renameSync(path.join(artifacts, swapped), path.join(layout.pluginRoot, swapped));
    fs.writeFileSync(journal, JSON.stringify(record));
  }
  scenario.setContextMatches(true);
  expect(await runLiveUpdate({ layout, system, mode: 'recover' }))
    .toMatchObject({ status: 'restored', reason: 'live-update-interrupted' });
  expect(scenario.getRuntime()).toMatchObject({ runningBuildTime: scenario.oldTime, maintenance: { active: false } });
  expect(readLiveUpdateHold(layout.stateDir)).toBe(null);
  expect(fs.readFileSync(scenario.dbFile, 'utf8')).toBe('最新真实数据保留');
  const restoredArchiveDigest = scenario.stage.archiveDigest;
  expect(readLiveUpdateStatus({ layout, hostPid: scenario.getRuntime().hostPid })).toMatchObject({ status: 'restored', restoredArchiveDigest });
  expect(readLiveUpdateStatus({ layout, hostPid: 4243 })).toMatchObject({ status: 'idle', restoredArchiveDigest });
  system.readCandidate.mockClear();
  expect(await scenario.live()).toEqual({ status: 'candidate-previously-restored' });
  expect(system.readCandidate).not.toHaveBeenCalled();
  const secondDigest = `sha256:${'9'.repeat(64)}`;
  system.readCandidate.mockResolvedValueOnce(null);
  expect(await runLiveUpdate({ layout, system, expectedArchiveDigest: secondDigest })).toEqual({ status: 'no-candidate' });
  expect(system.readCandidate).toHaveBeenCalledTimes(1);
  expect(system.startDsh).not.toHaveBeenCalled();
});

it('holds an independently reloaded Host during acquisition and cancels before any asset switch', async () => {
  const scenario = liveFixture();
  const { system, layout } = scenario;
  const decision = system.beginMaintenance.getMockImplementation();
  system.beginMaintenance.mockImplementationOnce(async (input) => {
    expect(readLiveUpdateHold(layout.stateDir)).toBe(input.operationId);
    await decision(input);
    await system.reloadPlugin();
    expect(scenario.getRuntime().maintenance.operationId).toBe(input.operationId);
  });
  expect(await scenario.live()).toMatchObject({ status: 'cancelled', reason: 'live-update-work-or-host-not-ready' });
  expect(scenario.getRuntime()).toMatchObject({ runningBuildTime: scenario.oldTime, maintenance: { active: false } });
  expect(scenario.getRuntime().hostInstanceId).not.toBe(scenario.previousInstanceId);
  expect(system.reloadPlugin).toHaveBeenCalledOnce();
  expect(system.backupDatabase).not.toHaveBeenCalled();
});

it('recovers a persisted switch after DSH restarts on the same validated profile', async () => {
  const scenario = liveFixture();
  const { system, layout } = scenario;
  system.reloadPlugin.mockImplementationOnce(async () => {
    scenario.restartHost();
    return { application: 'failed' };
  });
  expect(await scenario.live()).toMatchObject({ status: 'live-update-recovery-blocked', reason: 'live-update-context-changed' });
  expect(scenario.getRuntime()).toMatchObject({ hostPid: 4243, maintenance: { active: true } });
  expect(readLiveUpdateHold(layout.stateDir)).toBeTruthy();
  expect(readLiveUpdateStatus({ layout, hostPid: scenario.getRuntime().hostPid })).toEqual({ status: 'recovery-required', recoveryRequired: true,
    reason: 'live-update-recovery-pending' });
  system.readCandidate.mockClear();
  expect(await runLiveUpdate({ layout, system, expectedArchiveDigest: scenario.stage.archiveDigest }))
    .toMatchObject({ status: 'recovery-required', recoveryRequired: true });
  expect(system.readCandidate).not.toHaveBeenCalled();
  expect(await runLiveUpdate({ layout, system, mode: 'recover' })).toMatchObject({ status: 'restored' });
  expect(system.readCandidate).not.toHaveBeenCalled();
  expect(scenario.getRuntime()).toMatchObject({ hostPid: 4243, runningBuildTime: scenario.oldTime, maintenance: { active: false } });
  expect(readLiveUpdateHold(layout.stateDir)).toBe(null);
});
