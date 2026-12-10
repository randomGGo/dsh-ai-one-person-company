import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildUpdatePackage, encodeUpdateZip, writeUpdatePackage } from '../scripts/package-update.mjs';
import { createPluginUpdater, readAuthenticatedStagedUpdate, readDirectPublishedUpdate } from '../src/host/plugin-updater.mjs';
import { pluginRootContract } from '../scripts/safe-start-layout.mjs';
import { updateBaselineLabel } from '../src/shared/release-source.mjs';
import releaseNotes from '../src/release/current.json' with { type: 'json' };

const require = createRequire(path.join(process.cwd(), 'package.json'));
const yauzl = require('yauzl');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-updater-fixture-'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const { dshCompatibility } = releaseNotes;
const buildTime = '2026-11-15T01:12:00.000Z';

function releaseFiles(version, channel, tagName, build = { completedAt: buildTime }) {
  const assets = {
    'index.mjs': Buffer.from('export const host = true;\n'),
    'client.bundle.js': Buffer.from('window.__ModuleLoader__ = {};\n'),
    'native-archive-metadata.py': Buffer.from('def main(): return 0\n'),
  };
  const provenance = Buffer.from(JSON.stringify({
    format: 'dsh-workbench-release-provenance', formatVersion: 1, sbomStandard: null,
    package: { name: '@local/dsh-workbench', version, declaredLicense: 'Apache-2.0' },
    source: { commit: '1'.repeat(40), dirty: false },
    build,
    dependencies: { bundled: [{ name: 'yaml', version: '2.0.0', source: 'package-lock-and-esbuild-metafile' }] },
    assets: Object.entries(assets).map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: sha256(bytes) })),
  }));
  const sidecar = Buffer.from(`${sha256(provenance)}  release-provenance.json\n`);
  const manifest = Buffer.from(JSON.stringify({
    format: 'dsh-workbench-update', formatVersion: 1,
    package: { name: '@local/dsh-workbench', version }, channel, dshCompatibility,
    source: { provider: 'github-releases', owner: 'randomGGo', repo: 'dsh-ai-one-person-company', tagName,
      releaseUrl: `https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/${encodeURIComponent(tagName)}` },
    assets: Object.entries(assets).map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: sha256(bytes) })),
  }));
  return { ...assets, 'release-provenance.json': provenance, 'release-provenance.json.sha256': sidecar, 'update-manifest.json': manifest };
}

function response(status, value, url = 'https://api.github.com/repos/randomGGo/dsh-ai-one-person-company/releases/assets/42') {
  if (value instanceof Buffer) return new Response(value, { status, headers: { 'content-length': String(value.length) } });
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function makeUpdater(stateDir, options = {}) {
  return createPluginUpdater({ stateDir, currentVersion: '0.0.9', dshCompatibility, zipReader: yauzl, ...options });
}

try {
  const dist = path.join(root, 'dist-synthetic');
  fs.mkdirSync(dist);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Synthetic Fixture'], { cwd: root });
  const fixturePlugin = path.join(root, 'plugins', 'dsh-workbench');
  fs.mkdirSync(path.join(fixturePlugin, 'locale'), { recursive: true });
  fs.mkdirSync(path.join(fixturePlugin, 'src', 'release'), { recursive: true });
  fs.writeFileSync(path.join(fixturePlugin, 'package.json'), JSON.stringify({
    name: '@local/dsh-workbench', version: '0.1.0', description: 'Tagged synthetic plugin',
    exports: { '.': './dist/index.mjs', './client': './dist/client.bundle.js' },
  }));
  fs.writeFileSync(path.join(fixturePlugin, 'src', 'release', 'current.json'), JSON.stringify({ dshCompatibility }));
  fs.writeFileSync(path.join(fixturePlugin, 'cordis.patch.yml'), '[]\n');
  const taggedLocale = path.join(fixturePlugin, 'locale', 'en.json');
  fs.writeFileSync(taggedLocale, '{"tagged":true}\n');
  const taggedRootContractHash = pluginRootContract(fixturePlugin);
  fs.writeFileSync(path.join(root, 'source.txt'), 'synthetic tagged source\n');
  execFileSync('git', ['add', 'source.txt', 'plugins'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', 'synthetic update fixture'], { cwd: root });
  execFileSync('git', ['tag', 'v0.1.0'], { cwd: root });
  fs.writeFileSync(taggedLocale, '{"tagged":false}\n');
  const taggedCommit = execFileSync('git', ['rev-parse', 'v0.1.0^{commit}'], { cwd: root, encoding: 'utf8' }).trim();
  const taggedTree = execFileSync('git', ['rev-parse', 'v0.1.0^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  const distFiles = releaseFiles('0.1.0', 'stable', 'v0.1.0');
  for (const name of ['index.mjs', 'client.bundle.js', 'native-archive-metadata.py']) fs.writeFileSync(path.join(dist, name), distFiles[name]);
  const provenance = JSON.parse(distFiles['release-provenance.json'].toString('utf8'));
  provenance.source = { commit: taggedCommit, commitTree: taggedTree, dirty: false, changedFiles: [] };
  fs.writeFileSync(path.join(dist, 'release-provenance.json'), JSON.stringify(provenance));
  fs.writeFileSync(path.join(dist, 'release-provenance.json.sha256'), `${sha256(fs.readFileSync(path.join(dist, 'release-provenance.json')))}  release-provenance.json\n`);
  const packaged = buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root });
  assert.equal(packaged.fileName, 'ai-workbench-update.zip');
  assert.equal(packaged.manifest.source.owner, 'randomGGo');
  assert.equal(sha256(packaged.archive), packaged.sha256);
  const linkedDist = path.join(root, 'linked-dist');
  fs.symlinkSync(dist, linkedDist, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.throws(() => buildUpdatePackage({ distPath: linkedDist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root }), /update-package-dist-invalid/);
  } finally {
    fs.rmdirSync(linkedDist);
  }
  const zipPath = path.join(root, packaged.fileName);
  const written = writeUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', outputPath: zipPath, repositoryPath: root });
  assert.deepEqual(fs.readFileSync(zipPath), packaged.archive);
  assert.equal(written.sha256, packaged.sha256);
  assert.throws(() => writeUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', outputPath: zipPath, repositoryPath: root }), /output-must-not-exist/);
  const ordinaryCopy = path.join(root, 'ordinary-update-copy.zip');
  assert.equal(writeUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0',
    outputPath: ordinaryCopy, repositoryPath: root }).sha256, packaged.sha256);
  const previous = { version: '0.0.9', commit: 'e'.repeat(40), schemaHash: 'a'.repeat(64), dataHash: 'b'.repeat(64),
    integrity: 'ok', foreignKeys: 0, rootContractHash: taggedRootContractHash };
  const evidence = { dshCompatibility, fixtureOnly: true, previous, restored: previous,
    candidate: { ...previous, version: '0.1.0', commit: taggedCommit } };
  const safePackage = buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root, safeInstallEvidence: evidence });
  assert.equal(safePackage.manifest.installPolicy.schemaHash, previous.schemaHash);
  assert.equal(safePackage.manifest.installPolicy.previousCommit, previous.commit);
  assert.equal(safePackage.manifest.installPolicy.rootContractHash, taggedRootContractHash);
  const migratedSchemaHash = 'c'.repeat(64);
  const additiveCheckpoint = (entry) => ({ ...entry, schemaHash: migratedSchemaHash, dataHash: 'd'.repeat(64), ceoStorageTables: 3, rowCount: 10,
    ceoStorageBaselineSchemaHash: previous.schemaHash, ceoStorageBaselineDataHash: 'e'.repeat(64),
    ceoStorageBaselineLiveDataHash: entry.liveUpdateDataHash });
  const coldPrevious = { ...previous, commit: '1'.repeat(40), ceoStorageTables: 0, rowCount: 10, liveUpdateDataHash: 'f'.repeat(64) };
  const coldEvidence = { dshCompatibility, fixtureOnly: true, databaseSchemaEffect: 'ceo-storage-additive', migratedSchemaHash,
    previous: coldPrevious, candidate: additiveCheckpoint({ ...coldPrevious, version: '0.1.0', commit: taggedCommit }), restored: additiveCheckpoint(coldPrevious) };
  const coldPackage = buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: coldEvidence });
  assert.equal(coldPackage.fileName, 'ai-workbench-update-from-0.0.9.zip');
  assert.equal(coldPackage.manifest.installPolicy.databaseSchemaEffect, 'ceo-storage-additive');
  assert.equal(coldPackage.manifest.installPolicy.schemaHash, previous.schemaHash);
  assert.equal(coldPackage.manifest.installPolicy.migratedSchemaHash, migratedSchemaHash);
  assert.equal(writeUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    outputPath: path.join(root, coldPackage.fileName), safeInstallEvidence: coldEvidence }).sha256, coldPackage.sha256);
  assert.throws(() => writeUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    outputPath: path.join(root, 'cold-update-copy.zip'), safeInstallEvidence: coldEvidence }), /update-package-output-name-invalid/);
  assert.throws(() => buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...coldEvidence, restored: { ...coldEvidence.restored, ceoStorageBaselineLiveDataHash: '0'.repeat(64) } } }),
  /update-safe-install-evidence-invalid/);
  assert.throws(() => buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...coldEvidence, restored: { ...coldEvidence.restored, ceoStorageTables: 2 } } }), /update-safe-install-evidence-invalid/);
  assert.throws(() => buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...coldEvidence, candidate: { ...coldEvidence.candidate, rowCount: 11 } } }), /update-safe-install-evidence-invalid/);
  assert.throws(() => buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...coldEvidence, migratedSchemaHash: previous.schemaHash } }), /update-safe-install-evidence-invalid/);
  const operationsProof = (entry, count) => ({ ...entry, operationsStorageTables: count,
    operationsStorageBaselineSchemaHash: previous.schemaHash, operationsStorageBaselineLiveDataHash: coldPrevious.liveUpdateDataHash });
  const operationsEvidence = { ...coldEvidence, databaseSchemaEffect: 'operations-storage-additive',
    previous: operationsProof(coldEvidence.previous, 0), candidate: operationsProof(coldEvidence.candidate, 17),
    restored: operationsProof(coldEvidence.restored, 17) };
  const operationsPackage = buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: operationsEvidence });
  assert.equal(operationsPackage.fileName, coldPackage.fileName);
  assert.equal(operationsPackage.manifest.installPolicy.databaseSchemaEffect, 'operations-storage-additive');
  assert.throws(() => buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...operationsEvidence, restored: operationsProof(coldEvidence.restored, 16) } }),
  /update-safe-install-evidence-invalid/);
  const checkoutRootContractHash = pluginRootContract(path.dirname(fileURLToPath(new URL('../package.json', import.meta.url))));
  assert.notEqual(taggedRootContractHash, checkoutRootContractHash);
  assert.notEqual(taggedRootContractHash, pluginRootContract(fixturePlugin));
  const withCheckoutLayout = (entry) => ({ ...entry, rootContractHash: checkoutRootContractHash });
  assert.throws(() => buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...evidence, previous: withCheckoutLayout(previous), candidate: withCheckoutLayout(evidence.candidate),
      restored: withCheckoutLayout(previous) } }), /update-safe-install-evidence-invalid/);
  assert.throws(() => buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...evidence, restored: { ...previous, dataHash: 'c'.repeat(64) } } }), /update-safe-install-evidence-invalid/);

  let now = Date.parse('2026-11-15T00:00:00Z');
  let requestedUrls = [];
  const offlineStateDir = path.join(root, 'offline-state');
  const installed = path.join(root, 'fixture-installed', 'dist');
  fs.mkdirSync(installed, { recursive: true });
  const installedFiles = releaseFiles('0.0.9', 'stable', 'v0.0.9', {
    startedAt: buildTime, completedAt: '2026-11-15T01:12:04.000Z',
  });
  for (const [name, bytes] of Object.entries(installedFiles)) {
    if (name !== 'update-manifest.json') fs.writeFileSync(path.join(installed, name), bytes);
  }
  const hostUrl = pathToFileURL(path.join(installed, 'index.mjs')).href;
  const compatibilityPolicy = { ...previous, commit: '1'.repeat(40) };
  const compatiblePackage = buildUpdatePackage({ distPath: dist, channel: 'stable', tagName: 'v0.1.0', repositoryPath: root,
    safeInstallEvidence: { ...evidence, previous: compatibilityPolicy, restored: compatibilityPolicy } });
  const compatibilityLabel = updateBaselineLabel(compatiblePackage.manifest.installPolicy, dshCompatibility);
  assert.equal(compatibilityLabel, `workbench-from:0.0.9/${'1'.repeat(40)}/${dshCompatibility}`);
  const listedRelease = (tag, id, pkg, label) => ({ draft: false, prerelease: false, tag_name: tag,
    html_url: `https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/${tag}`,
    assets: [{ id, name: 'ai-workbench-update.zip', label, state: 'uploaded', size: pkg.archive.length, digest: `sha256:${pkg.sha256}` }] });
  const coldLabel = `workbench-cold-from:0.0.9/${'1'.repeat(40)}/${dshCompatibility}`;
  const directColdRelease = { ...listedRelease('v0.1.0', 62, coldPackage, coldLabel),
    assets: [{ ...listedRelease('v0.1.0', 62, coldPackage, coldLabel).assets[0], name: 'ai-workbench-update-from-0.0.9.zip' }] };
  const directColdFetch = async (url) => url.endsWith('/tags/v0.1.0') ? response(200, directColdRelease)
    : url.endsWith('/assets/62') ? response(200, coldPackage.archive) : response(404, {});
  const directCold = await readDirectPublishedUpdate({ tag: 'v0.1.0', currentVersion: '0.0.9', currentCommit: '1'.repeat(40),
    dshCompatibility, fetchImpl: directColdFetch });
  assert.equal(directCold.manifest.installPolicy.databaseSchemaEffect, 'ceo-storage-additive');
  assert.equal(directCold.manifest.installPolicy.migratedSchemaHash, migratedSchemaHash);
  const compatible = listedRelease('v0.1.0', 52, compatiblePackage, compatibilityLabel);
  const compatibleLower = listedRelease('v0.0.10', 53, compatiblePackage, compatibilityLabel);
  const newerWrongBuild = listedRelease('v0.2.0', 54, compatiblePackage, compatibilityLabel.replace('1'.repeat(40), '2'.repeat(40)));
  const newerWrongDsh = listedRelease('v0.3.0', 55, compatiblePackage, compatibilityLabel.replace(dshCompatibility, '0.3.0'));
  const unlabeledHistory = listedRelease('v0.4.0', 56, compatiblePackage, 'Package');
  const newest = listedRelease('v1.0.0', 57, compatiblePackage, compatibilityLabel.replace('0.0.9/', '0.8.0/'));
  const nextPatchFiles = releaseFiles('0.0.10', 'stable', 'v0.0.10');
  const nextPatchManifest = JSON.parse(nextPatchFiles['update-manifest.json']);
  nextPatchManifest.installPolicy = compatiblePackage.manifest.installPolicy;
  nextPatchFiles['update-manifest.json'] = Buffer.from(JSON.stringify(nextPatchManifest));
  const nextPatchArchive = encodeUpdateZip(nextPatchFiles);
  const nextPatch = listedRelease('v0.0.10', 59,
    { archive: nextPatchArchive, sha256: sha256(nextPatchArchive) }, compatibilityLabel);
  const markedStateDir = path.join(root, 'marked-state');
  const markedRequests = [];
  let currentLatest = newest;
  let currentRecent = [compatibleLower, newest, newerWrongDsh, unlabeledHistory, compatible, newerWrongBuild];
  let olderPages = [];
  let returnedCompatible = compatible;
  let returnedArchive = compatiblePackage.archive;
  let nextPatchAtTag = null;
  const compatibleFetch = async (url) => {
    const urlPath = new URL(url);
    markedRequests.push(`${urlPath.pathname.split('/releases')[1]}${urlPath.search}`);
    if (url.endsWith('/latest')) return response(200, currentLatest);
    if (url.endsWith('?per_page=10')) return response(200, currentRecent.map(item => item === compatible ? returnedCompatible : item));
    const page = Number(urlPath.searchParams.get('page'));
    if (page >= 2 && page <= olderPages.length + 1) return response(200, olderPages[page - 2]);
    if (url.endsWith('/assets/52')) return response(200, returnedArchive);
    if (url.endsWith('/assets/59')) return response(200, nextPatchArchive);
    if (url.endsWith('/tags/v0.1.0')) return response(200, returnedCompatible);
    if (url.endsWith('/tags/v0.0.10')) return nextPatchAtTag ? response(200, nextPatchAtTag) : response(404, {});
    throw new Error('Unexpected update request');
  };
  const marked = makeUpdater(markedStateDir, { hostUrl, runningBuildTime: buildTime, fetchImpl: compatibleFetch });
  const markedMetadata = await marked.refreshMetadata();
  assert.deepEqual(markedRequests, ['/latest', '?per_page=10']);
  assert.equal(markedMetadata.latest.version, '0.1.0');
  assert.equal(markedMetadata.staged, null);
  const markedStaged = await marked.checkNow();
  assert.deepEqual(markedRequests.slice(2), ['/latest', '?per_page=10', '/assets/52']);
  assert.equal(markedStaged.staged.version, '0.1.0');
  const markedAdmission = { stateDir: markedStateDir, currentVersion: '0.0.9', dshCompatibility, fetchImpl: compatibleFetch };
  assert.equal((await readAuthenticatedStagedUpdate(markedAdmission)).manifest.installPolicy.previousCommit, compatibilityPolicy.commit);

  returnedCompatible = listedRelease('v0.1.0', 52, safePackage, compatibilityLabel);
  returnedArchive = safePackage.archive;
  await assert.rejects(marked.checkNow(), /update-release-baseline-mismatch/);
  assert.equal(marked.getState().staged.path, markedStaged.staged.path);
  currentRecent = [listedRelease('v0.1.0', 63, coldPackage, coldLabel)];
  const noCompatible = await marked.refreshMetadata();
  assert.equal(noCompatible.message, 'update-no-compatible-baseline');
  assert.equal(noCompatible.updateAvailable, false);
  assert.equal(noCompatible.staged.path, markedStaged.staged.path);
  const unidentified = makeUpdater(path.join(root, 'unknown-build'), { fetchImpl: compatibleFetch });
  await assert.rejects(unidentified.refreshMetadata(), /update-current-build-unverified/);
  await unidentified.close();
  await marked.close();

  // A stable bridge can remain the default while compatible releases are listed separately.
  const pinned = makeUpdater(path.join(root, 'pinned-stable'), { hostUrl, runningBuildTime: buildTime, fetchImpl: compatibleFetch });
  currentLatest = listedRelease('v0.0.9', 58, packaged, '');
  returnedCompatible = compatible;
  returnedArchive = compatiblePackage.archive;
  currentRecent = [currentLatest, compatibleLower, newest, newerWrongDsh, compatible];
  let requestOffset = markedRequests.length;
  const pinnedMetadata = await pinned.refreshMetadata();
  assert.deepEqual(markedRequests.slice(requestOffset), ['/latest', '?per_page=10']);
  assert.deepEqual(pinnedMetadata.latestPublished, { version: '1.0.0', channel: 'stable' });
  assert.equal(pinnedMetadata.newerReleasePublished, true);
  assert.equal(pinnedMetadata.latest.version, '0.1.0');
  assert.equal(pinnedMetadata.staged, null);

  currentRecent = Array.from({ length: 10 }, (_, index) => listedRelease(`v1.0.${10 - index}`, 60 + index,
    compatiblePackage, newest.assets[0].label));
  olderPages = [[newerWrongDsh, compatibleLower, compatible, newerWrongBuild]];
  requestOffset = markedRequests.length;
  const olderMetadata = await pinned.refreshMetadata();
  assert.deepEqual(markedRequests.slice(requestOffset), ['/latest', '?per_page=10', '?per_page=10&page=2']);
  assert.equal(olderMetadata.latest.version, '0.1.0');
  assert.equal(olderMetadata.staged, null);
  requestOffset = markedRequests.length;
  assert.equal((await pinned.checkNow()).staged.version, '0.1.0');
  assert.deepEqual(markedRequests.slice(requestOffset), ['/latest', '?per_page=10', '?per_page=10&page=2', '/assets/52']);

  olderPages = [currentRecent, currentRecent, currentRecent, currentRecent, [compatible]];
  const cappedRequests = ['/latest', '?per_page=10', ...[2, 3, 4, 5].map(page => `?per_page=10&page=${page}`), '/tags/v0.0.10'];
  requestOffset = markedRequests.length;
  const cappedSearch = await pinned.refreshMetadata();
  assert.deepEqual(markedRequests.slice(requestOffset), cappedRequests);
  assert.equal(cappedSearch.latest, null);
  assert.equal(cappedSearch.message, 'update-no-compatible-baseline');

  const direct = makeUpdater(path.join(root, 'exact-next-tag'), { hostUrl, runningBuildTime: buildTime, fetchImpl: compatibleFetch });
  nextPatchAtTag = { ...nextPatch, assets: [{ ...nextPatch.assets[0], label: newerWrongBuild.assets[0].label }] };
  assert.equal((await direct.refreshMetadata()).latest, null);
  assert.equal(direct.getState().staged, null);
  nextPatchAtTag = compatible;
  await assert.rejects(direct.refreshMetadata(), /update-release-metadata-mismatch/);
  nextPatchAtTag = nextPatch;
  requestOffset = markedRequests.length;
  assert.equal((await direct.refreshMetadata()).latest.version, '0.0.10');
  assert.deepEqual(markedRequests.slice(requestOffset), cappedRequests);
  assert.equal(direct.getState().staged, null);
  requestOffset = markedRequests.length;
  const exactStage = (await direct.checkNow()).staged;
  assert.deepEqual(markedRequests.slice(requestOffset), [...cappedRequests, '/assets/59']);
  assert.equal(exactStage.archiveDigest, nextPatch.assets[0].digest);
  assert.equal(exactStage.sourceVerification, 'github-release-metadata-and-asset-digest');
  await direct.close();

  currentRecent = [currentLatest, { ...newest, assets: [] }, unlabeledHistory, newerWrongBuild, newerWrongDsh];
  requestOffset = markedRequests.length;
  const pinnedWithoutUpdate = await pinned.refreshMetadata();
  assert.deepEqual(markedRequests.slice(requestOffset), ['/latest', '?per_page=10']);
  assert.equal(pinnedWithoutUpdate.latest, null);
  assert.deepEqual(pinnedWithoutUpdate.latestPublished, { version: '1.0.0', channel: 'stable' });
  assert.equal(pinnedWithoutUpdate.newerReleasePublished, true);
  assert.equal(pinnedWithoutUpdate.updateAvailable, false);
  assert.equal(pinnedWithoutUpdate.message, 'update-no-compatible-baseline');
  currentRecent = [currentLatest];
  const pinnedCurrent = await pinned.refreshMetadata();
  assert.equal(pinnedCurrent.latest.status, 'up-to-date');
  assert.equal(pinnedCurrent.newerReleasePublished, false);
  await pinned.close();

  const verifierStateDir = path.join(root, 'verify-imported-state');
  const verificationRequests = [];
  let publishedImport = compatible;
  const verifyFetch = async (url) => {
    verificationRequests.push(new URL(url).pathname.split('/releases')[1]);
    if (!url.endsWith('/tags/v0.1.0')) throw new Error('unexpected-url');
    return response(200, publishedImport);
  };
  const verifier = makeUpdater(verifierStateDir, { hostUrl, runningBuildTime: buildTime, fetchImpl: verifyFetch });
  const input = { fileName: 'local-release.zip', bytesBase64: compatiblePackage.archive.toString('base64') };
  const offlineImport = await verifier.importOfflinePackage(input);
  const expectedDigest = `sha256:${compatiblePackage.sha256}`;
  assert.equal(offlineImport.staged.status, 'pending-safe-install-source-unverified');
  assert.deepEqual(verificationRequests, []);
  await assert.rejects(verifier.verifyImportedPackage('sha256:' + 'b'.repeat(64)), /update-offline-stage-changed/);
  assert.deepEqual(verificationRequests, []);
  publishedImport = { ...compatible, assets: [{ ...compatible.assets[0], digest: 'sha256:' + 'b'.repeat(64) }] };
  await assert.rejects(verifier.verifyImportedPackage(expectedDigest), /update-offline-source-mismatch/);
  assert.deepEqual(verifier.getState().staged, offlineImport.staged);
  publishedImport = { ...compatible, assets: [{ ...compatible.assets[0], label: newerWrongBuild.assets[0].label }] };
  await assert.rejects(verifier.verifyImportedPackage(expectedDigest), /update-offline-baseline-mismatch/);
  assert.deepEqual(verifier.getState().staged, offlineImport.staged);
  publishedImport = compatible;
  const importedZip = path.join(offlineImport.staged.path, 'offline-source.zip');
  const modifiedImport = Buffer.from(compatiblePackage.archive);
  modifiedImport[modifiedImport.length - 1] ^= 1;
  fs.writeFileSync(importedZip, modifiedImport);
  await assert.rejects(verifier.verifyImportedPackage(expectedDigest), /update-offline-source-mismatch/);
  assert.deepEqual(verifier.getState().staged, offlineImport.staged);
  fs.writeFileSync(importedZip, compatiblePackage.archive);
  const verifiedImport = await verifier.verifyImportedPackage(expectedDigest);
  assert.deepEqual(verificationRequests, Array(4).fill('/tags/v0.1.0'));
  assert.equal(verifiedImport.staged.status, 'pending-safe-install');
  assert.equal(verifiedImport.staged.archiveDigest, expectedDigest);
  assert.equal(verifiedImport.autoInstall, false);
  assert.equal(verifiedImport.lastCheckAt, offlineImport.lastCheckAt);
  assert.equal((await readAuthenticatedStagedUpdate({ ...markedAdmission, stateDir: verifierStateDir, fetchImpl: verifyFetch })).archiveDigest, expectedDigest);
  assert.deepEqual((await verifier.importOfflinePackage(input)).staged, verifiedImport.staged);
  await verifier.close();

  const offline = makeUpdater(offlineStateDir, { now: () => now, hostUrl, runningBuildTime: buildTime });
  assert.equal(offline.getState().channel, 'stable');
  assert.equal(offline.getState().lastCheckDue, true);
  const imported = await offline.importOfflinePackage({ fileName: 'my-update.zip', bytesBase64: packaged.archive.toString('base64') });
  assert.equal(imported.stagedVersionRelation, 'newer');
  assert.equal(imported.staged.status, 'pending-safe-install-source-unverified');
  assert.equal(imported.staged.sourceVerification, 'unsigned-source-claim-only');
  assert.equal(imported.autoInstall, false);
  assert.equal(fs.existsSync(path.join(imported.staged.path, 'client.bundle.js')), true);
  assert.match(imported.message, /来源声明未经认证/);
  const offlineEvidence = offline.getPackageEvidence();
  assert.equal(offlineEvidence.installed.status, 'verified-on-disk');
  assert.equal(offlineEvidence.installed.build.version, '0.0.9');
  assert.equal(offlineEvidence.installed.build.buildTime, buildTime);
  assert.deepEqual(offlineEvidence.installed.build.bundled, [{ name: 'yaml', version: '2.0.0', source: 'lockfile' }]);
  assert.equal(offlineEvidence.staged.status, 'matches-staging-receipt');
  assert.equal(offlineEvidence.staged.build.buildTime, buildTime);
  assert.equal(offlineEvidence.staged.zipSha256, packaged.sha256);
  assert.equal(offlineEvidence.staged.retainedArchive, false);
  assert.deepEqual(offlineEvidence.staged.receiptIdentity, {
    manifestSha256: imported.staged.receipt.manifestSha256, zipSha256: packaged.sha256,
  });
  assert.ok(!JSON.stringify(offlineEvidence).includes('fixture-installed'));
  for (const [currentVersion, expected] of [['0.1.0', 'same'], ['0.2.0', 'older']]) {
    const reopened = makeUpdater(offlineStateDir, { currentVersion, dshCompatibility: '0.3.0', now: () => now });
    try {
      const observed = reopened.getState();
      assert.equal(observed.stagedVersionRelation, expected);
      assert.equal(observed.staged.receipt.dshCompatibility, dshCompatibility);
      assert.equal(observed.dshCompatibility, '0.3.0');
      const evidence = reopened.getPackageEvidence().staged;
      assert.equal(evidence.zipSha256, packaged.sha256);
      assert.equal(evidence.status, 'matches-staging-receipt');
    } finally { await reopened.close(); }
  }
  const stageManifestFile = path.join(imported.staged.path, 'update-manifest.json');
  const offlineStateFile = path.join(offlineStateDir, 'update-state.json');
  const savedManifest = fs.readFileSync(stageManifestFile);
  const savedState = fs.readFileSync(offlineStateFile);
  const changedManifest = JSON.parse(savedManifest);
  changedManifest.assets[0].sha256 = '0'.repeat(64);
  const changedBytes = Buffer.from(JSON.stringify(changedManifest));
  const changedState = JSON.parse(savedState);
  changedState.staged.receipt.manifestSha256 = sha256(changedBytes);
  try {
    fs.writeFileSync(stageManifestFile, changedBytes);
    fs.writeFileSync(offlineStateFile, JSON.stringify(changedState));
    const reopened = makeUpdater(offlineStateDir, { now: () => now });
    try { assert.equal(reopened.getPackageEvidence().staged.status, 'verification-failed'); }
    finally { await reopened.close(); }
  } finally {
    fs.writeFileSync(stageManifestFile, savedManifest);
    fs.writeFileSync(offlineStateFile, savedState);
  }
  const outOfDateHost = makeUpdater(path.join(root, 'different-build'), { hostUrl, runningBuildTime: '2026-11-16T00:00:00.000Z' });
  assert.equal(outOfDateHost.getPackageEvidence().installed.status, 'different-build');
  await outOfDateHost.close();

  const previousStage = imported.staged.path;
  const unsafeZip = encodeUpdateZip({ ...releaseFiles('0.1.0', 'stable', 'v0.1.0'), '../escape': Buffer.from('bad') });
  await assert.rejects(offline.importOfflinePackage({ fileName: 'unsafe.zip', bytesBase64: unsafeZip.toString('base64') }), /update-zip-(file-not-allowed|invalid)/);
  const symlinkZip = encodeUpdateZip(releaseFiles('0.1.0', 'stable', 'v0.1.0'), { symlinkNames: ['client.bundle.js'] });
  await assert.rejects(offline.importOfflinePackage({ fileName: 'symlink.zip', bytesBase64: symlinkZip.toString('base64') }), /update-zip-special-file/);
  const corruptCrc = Buffer.from(packaged.archive);
  const centralOffset = corruptCrc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  corruptCrc.writeUInt32LE(corruptCrc.readUInt32LE(centralOffset + 16) ^ 1, centralOffset + 16);
  await assert.rejects(offline.importOfflinePackage({ fileName: 'bad-crc.zip', bytesBase64: corruptCrc.toString('base64') }), /update-zip-crc-mismatch/);
  const inconsistentAssets = releaseFiles('0.1.0', 'stable', 'v0.1.0');
  inconsistentAssets['client.bundle.js'] = Buffer.from('tampered client output');
  await assert.rejects(offline.importOfflinePackage({ fileName: 'bad-hash.zip', bytesBase64: encodeUpdateZip(inconsistentAssets).toString('base64') }), /update-asset-integrity-failed:client\.bundle\.js/);
  const wrongSource = releaseFiles('0.1.0', 'stable', 'v0.1.0');
  const wrongSourceManifest = JSON.parse(wrongSource['update-manifest.json'].toString('utf8'));
  wrongSourceManifest.source.owner = 'other-owner';
  wrongSource['update-manifest.json'] = Buffer.from(JSON.stringify(wrongSourceManifest));
  await assert.rejects(offline.importOfflinePackage({ fileName: 'wrong-source.zip', bytesBase64: encodeUpdateZip(wrongSource).toString('base64') }), /update-release-origin-mismatch/);
  const wrongCompatibility = releaseFiles('0.1.0', 'stable', 'v0.1.0');
  const wrongCompatibilityManifest = JSON.parse(wrongCompatibility['update-manifest.json'].toString('utf8'));
  wrongCompatibilityManifest.dshCompatibility = '0.0.1';
  wrongCompatibility['update-manifest.json'] = Buffer.from(JSON.stringify(wrongCompatibilityManifest));
  await assert.rejects(offline.importOfflinePackage({ fileName: 'wrong-dsh.zip', bytesBase64: encodeUpdateZip(wrongCompatibility).toString('base64') }), /update-manifest-invalid/);
  assert.deepEqual(offline.getState().lastRejection, {
    reason: 'dsh-compatibility-mismatch', packageDshCompatibility: '0.0.1', packageVersion: '0.1.0', packageChannel: 'stable',
  });
  assert.equal(offline.getState().staged.path, previousStage);
  assert.equal(fs.existsSync(previousStage), true);

  const testArchive = encodeUpdateZip(releaseFiles('0.2.0-rc.1', 'test', 'v0.2.0-rc.1'));
  await assert.rejects(offline.importOfflinePackage({ fileName: 'channel-mismatch.zip', bytesBase64: testArchive.toString('base64') }), /update-manifest-invalid/);
  assert.equal(offline.getState().lastRejection.reason, 'channel-mismatch');
  assert.equal(offline.getState().staged.path, previousStage);
  const release = { draft: false, prerelease: true, tag_name: 'v0.2.0-rc.1',
    html_url: 'https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/v0.2.0-rc.1',
    assets: [{ id: 42, name: 'ai-workbench-update.zip', state: 'uploaded', size: testArchive.length, digest: `sha256:${sha256(testArchive)}` }] };
  let downloadArchive = testArchive;
  let releaseFirstAsset;
  let firstAssetRequested;
  let releaseSecondChunk;
  let secondChunkRequested;
  const firstAsset = new Promise((resolve) => { releaseFirstAsset = resolve; });
  const firstAssetRequest = new Promise((resolve) => { firstAssetRequested = resolve; });
  const secondChunk = new Promise((resolve) => { releaseSecondChunk = resolve; });
  const secondChunkRequest = new Promise((resolve) => { secondChunkRequested = resolve; });
  let assetHeld = true;
  const pluginRoot = path.join(root, 'installed-plugin');
  fs.mkdirSync(pluginRoot);
  const online = makeUpdater(path.join(root, 'online-state'), {
    pluginRoot,
    now: () => now,
    zipReader: { ...yauzl, fromBuffer(...args) {
      const state = online.getState();
      if (state.operationStatus === 'checking') assert.equal(state.operationPhase, 'verifying');
      yauzl.fromBuffer(...args);
    } },
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('/releases/latest')) return response(404, {});
      if (url.endsWith('/releases?per_page=1')) return response(200, [release]);
      if (url.endsWith('/releases?per_page=10')) return response(200, [release]);
      if (url.endsWith('/releases/assets/42')) {
        if (assetHeld) { assetHeld = false; firstAssetRequested(); await firstAsset; }
        let sent = false;
        return new Response(new ReadableStream({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(downloadArchive.subarray(0, Math.floor(downloadArchive.length / 2)));
              secondChunkRequested();
              return;
            }
            await secondChunk;
            controller.enqueue(downloadArchive.subarray(Math.floor(downloadArchive.length / 2)));
            controller.close();
          },
        }), { headers: { 'content-length': String(downloadArchive.length) } });
      }
      throw new Error(`unexpected-url:${url}`);
    },
  });
  assert.equal((await online.checkIfDue()).message, 'update-no-stable-release');
  assert.equal(online.getState().channel, 'stable');
  assert.equal(online.getState().lastCheckDue, false);
  assert.equal(requestedUrls[0], 'https://api.github.com/repos/randomGGo/dsh-ai-one-person-company/releases/latest');
  assert.equal((await online.checkIfDue()).lastCheckDue, false, 'daily startup check should not repeat within 24 hours');
  await online.setChannel('test');
  const onlineCheck = online.checkNow();
  await Promise.race([firstAssetRequest, onlineCheck]);
  try {
    assert.equal(online.getState().operationStatus, 'checking');
    assert.equal(online.getState().operationPhase, 'downloading');
  } finally { releaseFirstAsset(); }
  await secondChunkRequest;
  for (let attempt = 0; attempt < 20 && !online.getState().downloadProgress; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.deepEqual(online.getState().downloadProgress, {
    receivedBytes: Math.floor(testArchive.length / 2), totalBytes: testArchive.length,
  });
  releaseSecondChunk();
  const staged = await onlineCheck;
  assert.equal(staged.operationPhase, null);
  assert.equal(staged.downloadProgress, null);
  assert.equal(requestedUrls.includes('https://api.github.com/repos/randomGGo/dsh-ai-one-person-company/releases?per_page=10'), true);
  assert.equal(staged.staged.version, '0.2.0-rc.1');
  assert.equal(staged.staged.sourceVerification, 'github-release-metadata-and-asset-digest');
  assert.equal(staged.staged.installCapability, 'unavailable-requires-controlled-host-installer');
  assert.equal(staged.autoInstall, false);
  assert.equal(staged.knownReleaseAssets.length, 1);
  const stageInput = { stateDir: path.join(root, 'online-state'), pluginRoot, currentVersion: '0.0.9', dshCompatibility,
    fetchImpl: async (url) => {
      assert.equal(url, 'https://api.github.com/repos/randomGGo/dsh-ai-one-person-company/releases/tags/v0.2.0-rc.1');
      return response(200, release);
    } };
  assert.equal(path.dirname(staged.staged.path), path.join(pluginRoot, 'update-staging'));
  assert.equal(fs.existsSync(path.join(stageInput.stateDir, 'update-staging')), false);
  const retained = path.join(staged.staged.path, 'release-source.zip');
  assert.deepEqual(fs.readFileSync(retained), testArchive);
  assert.equal(online.getPackageEvidence().staged.retainedArchive, true);
  const coldState = path.join(root, 'online-state', 'safe-start');
  fs.mkdirSync(coldState);
  const coldJournal = path.join(coldState, 'active.json');
  const coldRollback = { formatVersion: 1, phase: 'rolled-back', previousVersion: '0.0.9', nextVersion: staged.staged.version };
  fs.writeFileSync(coldJournal, JSON.stringify({ ...coldRollback, archiveDigest: `sha256:${'0'.repeat(64)}` }));
  assert.equal(online.getPackageEvidence().lastSafeStart.rolledBackStageArchiveDigest, undefined);
  fs.writeFileSync(coldJournal, JSON.stringify({ ...coldRollback, archiveDigest: staged.staged.archiveDigest }));
  assert.equal(online.getPackageEvidence().lastSafeStart.rolledBackStageArchiveDigest, staged.staged.archiveDigest);
  const downloads = () => requestedUrls.filter((url) => url.endsWith('/releases/assets/42')).length;
  assert.equal(downloads(), 1);
  const checkedAgain = await online.checkNow();
  assert.equal(checkedAgain.staged.path, staged.staged.path);
  assert.equal(checkedAgain.staged.archiveDigest, release.assets[0].digest);
  assert.equal(checkedAgain.lastCheckOutcome, 'checked');
  assert.equal(downloads(), 1);
  const stagedOffline = await online.importOfflinePackage({ fileName: 'cached-release.zip', bytesBase64: testArchive.toString('base64') });
  assert.deepEqual(stagedOffline.staged, checkedAgain.staged);
  assert.match(stagedOffline.message, /应用时仍会重新核对发行来源/);
  assert.equal(fs.existsSync(path.join(root, 'online-state', 'update-staging', '0.2.0-rc.1-test')), false);
  const checkedAfterImport = await online.checkNow();
  assert.equal(checkedAfterImport.staged.path, staged.staged.path);
  assert.equal(checkedAfterImport.staged.sourceVerification, 'github-release-metadata-and-asset-digest');
  assert.equal(downloads(), 1);
  fs.writeFileSync(path.join(staged.staged.path, 'index.mjs'), 'changed extracted copy');
  assert.equal(online.getPackageEvidence().staged.status, 'verification-failed');
  const authenticated = await readAuthenticatedStagedUpdate(stageInput);
  const legacyState = path.join(root, 'legacy-authenticated-state');
  const legacyStage = path.join(legacyState, 'update-staging', path.basename(staged.staged.path));
  fs.cpSync(staged.staged.path, legacyStage, { recursive: true });
  const updateState = JSON.parse(fs.readFileSync(path.join(stageInput.stateDir, 'update-state.json'), 'utf8'));
  updateState.staged.path = legacyStage;
  fs.writeFileSync(path.join(legacyState, 'update-state.json'), JSON.stringify(updateState));
  assert.equal((await readAuthenticatedStagedUpdate({ ...stageInput, stateDir: legacyState })).archiveDigest, authenticated.archiveDigest);
  assert.equal(authenticated.archiveDigest, release.assets[0].digest);
  assert.deepEqual([...authenticated.files.keys()].sort(),
    ['client.bundle.js', 'index.mjs', 'native-archive-metadata.py', 'release-provenance.json', 'release-provenance.json.sha256']);
  assert.equal(authenticated.files.get('index.mjs').toString(), 'export const host = true;\n');
  const offlineFetch = async () => { throw new Error('fixture-offline'); };
  const rolledBackDigest = authenticated.archiveDigest;
  assert.equal(await readAuthenticatedStagedUpdate({ ...stageInput, rolledBackDigest, fetchImpl: offlineFetch }), null);
  assert.equal((await readAuthenticatedStagedUpdate({ ...stageInput, rolledBackDigest: `sha256:${'0'.repeat(64)}` })).archiveDigest,
    authenticated.archiveDigest);
  assert.deepEqual(fs.readFileSync(retained), testArchive);
  await assert.rejects(readAuthenticatedStagedUpdate({ ...stageInput, fetchImpl: async () => response(404, {}) }), /update-http-404/);
  const changedArchive = Buffer.from(testArchive);
  changedArchive[7] ^= 1;
  fs.writeFileSync(retained, changedArchive);
  await assert.rejects(readAuthenticatedStagedUpdate(stageInput), /update-release-digest-mismatch/);
  downloadArchive = changedArchive;
  await assert.rejects(online.checkNow(), /update-release-digest-mismatch/);
  assert.equal(online.getState().downloadProgress, null);
  assert.equal(downloads(), 2);
  assert.deepEqual(fs.readFileSync(retained), changedArchive);
  downloadArchive = testArchive;
  const rename = fsp.rename;
  fsp.rename = async (from, to) => {
    if (to === staged.staged.path && path.basename(from).startsWith('.stage-')) throw new Error('fixture publication failure');
    return rename(from, to);
  };
  try { await assert.rejects(online.checkNow(), /update-stage-repair-failed$/); }
  finally { fsp.rename = rename; }
  assert.equal(downloads(), 3);
  assert.deepEqual(fs.readFileSync(retained), changedArchive);
  const repaired = await online.checkNow();
  assert.equal(repaired.staged.path, staged.staged.path);
  assert.equal(repaired.staged.archiveDigest, release.assets[0].digest);
  assert.equal(downloads(), 4);
  assert.deepEqual(fs.readFileSync(retained), testArchive);
  assert.equal(online.getPackageEvidence().staged.status, 'matches-staging-receipt');
  await online.checkNow();
  assert.equal(downloads(), 4);

  const removedFixture = path.join(root, 'removed-fixture-archive.zip');
  fs.renameSync(retained, removedFixture);
  await assert.rejects(readAuthenticatedStagedUpdate(stageInput), /update-stage-original-archive-missing/);
  assert.equal((await online.checkNow()).staged.path, staged.staged.path);
  assert.equal(downloads(), 5);
  assert.deepEqual(fs.readFileSync(retained), testArchive);
  const originalFixture = path.join(root, 'retained-fixture-archive.zip');
  fs.renameSync(retained, originalFixture);
  fs.linkSync(originalFixture, retained);
  await assert.rejects(online.checkNow(), /update-stage-path-invalid/);
  assert.equal(downloads(), 5);
  assert.deepEqual(fs.readFileSync(originalFixture), testArchive);
  await assert.rejects(readAuthenticatedStagedUpdate({ ...stageInput, stateDir: offlineStateDir }), /update-stage-source-unverified/);

  const cachedOfflineStateDir = path.join(root, 'cached-offline-state');
  fs.mkdirSync(cachedOfflineStateDir);
  fs.writeFileSync(path.join(cachedOfflineStateDir, 'update-state.json'), JSON.stringify({
    schemaVersion: 1, channel: 'test', knownReleaseAssets: staged.knownReleaseAssets,
  }));
  const cachedOffline = makeUpdater(cachedOfflineStateDir, { now: () => now });
  const cachedImport = await cachedOffline.importOfflinePackage({ fileName: 'cached-release.zip', bytesBase64: testArchive.toString('base64') });
  assert.equal(cachedImport.staged.status, 'pending-safe-install-source-unverified');
  assert.equal(cachedImport.staged.sourceVerification, 'local-cached-release-digest-match-not-reauthenticated');
  assert.match(cachedImport.message, /本地缓存的 Release 摘要匹配/);
  assert.match(cachedImport.message, /缓存记录未重新认证，来源仍未经认证/);
  assert.equal(cachedImport.autoInstall, false);

  for (const tampered of [false, true]) {
    const stateDir = path.join(root, tampered ? 'damaged-offline-first' : 'offline-first');
    let assetDownloads = 0;
    let releaseAvailable = false;
    const options = { now: () => now, fetchImpl: async (url) => {
      if (url.endsWith('/releases?per_page=10')) return releaseAvailable ? response(200, [release]) : response(404, {});
      if (url.endsWith('/releases/assets/42')) {
        assetDownloads += 1;
        return response(200, testArchive);
      }
      throw new Error(`unexpected-url:${url}`);
    } };
    const importer = makeUpdater(stateDir, options);
    await importer.setChannel('test');
    const offlineFirst = await importer.importOfflinePackage({ fileName: 'local-release.zip', bytesBase64: testArchive.toString('base64') });
    const offlineBytes = path.join(offlineFirst.staged.path, 'offline-source.zip');
    assert.deepEqual(fs.readFileSync(offlineBytes), testArchive);
    assert.equal(offlineFirst.staged.sourceVerification, 'unsigned-source-claim-only');
    if (tampered) fs.writeFileSync(offlineBytes, changedArchive);
    await importer.close();
    const reopened = makeUpdater(stateDir, options);
    await assert.rejects(reopened.checkNow(), /update-release-source-unavailable/);
    assert.equal(assetDownloads, 0);
    assert.equal(reopened.getState().staged.sourceVerification, 'unsigned-source-claim-only');
    releaseAvailable = true;
    const approvedStage = await reopened.checkNow();
    assert.equal(assetDownloads, tampered ? 1 : 0);
    assert.equal(approvedStage.staged.sourceVerification, 'github-release-metadata-and-asset-digest');
    assert.equal(approvedStage.staged.archiveDigest, release.assets[0].digest);
    assert.equal((await readAuthenticatedStagedUpdate({ ...stageInput, stateDir })).archiveDigest, release.assets[0].digest);
    await reopened.close();
  }

  const legacyStateDir = path.join(root, 'legacy-state');
  fs.mkdirSync(legacyStateDir);
  fs.writeFileSync(path.join(legacyStateDir, 'update-state.json'), JSON.stringify({
    schemaVersion: 1, channel: 'test', staged: { version: '0.2.0-rc.1', channel: 'test',
      status: 'pending-safe-install', sourceVerification: 'previous-github-api-release-digest-match' },
    message: '更新包已下载并通过 Release 来源、包内完整性和兼容性检查；当前为待受控安装。',
  }));
  const legacyReload = makeUpdater(legacyStateDir, { now: () => now });
  assert.equal(legacyReload.getState().staged.status, 'pending-safe-install-source-unverified');
  assert.equal(legacyReload.getState().staged.sourceVerification, 'local-cached-release-digest-match-not-reauthenticated');
  assert.match(legacyReload.getState().message, /缓存记录未重新认证，来源仍未经认证/);

  let releaseFetchStarted;
  const started = new Promise((resolve) => { releaseFetchStarted = resolve; });
  let releaseFetchResolve;
  const fetchBlocked = new Promise((resolve) => { releaseFetchResolve = resolve; });
  const concurrent = makeUpdater(path.join(root, 'concurrent-state'), { fetchImpl: async () => { releaseFetchStarted(); return fetchBlocked; } });
  const first = concurrent.checkNow();
  await started;
  await assert.rejects(concurrent.checkNow(), /update-operation-in-progress/);
  releaseFetchResolve(new Response('{}', { status: 404 }));
  await assert.rejects(first, /update-release-source-unavailable/);

  process.stdout.write('Plugin updater fixtures passed: fixed GitHub route, stable default/test opt-in, 24h cap, package build/import, CRC and hash verification, traversal rejection, offline source boundary, no auto-install, and concurrent operation guard.\n');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
