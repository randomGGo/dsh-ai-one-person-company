import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createMxcFixedContractProvider, MXC_HOST_VALIDATION_FILE,
  MXC_FIXED_NATIVE_BINARY_SHA256, toMxcOneShotRequest } from '../src/host/mxc-fixed-contract-provider.mjs';
import { OS_RUNNER_POLICY_SIGNATURE } from '../src/shared/os-execution-evidence.mjs';
import { createOsSdkRequest, resolveOsExecutionPlan } from '../src/host/os-isolation-runner.mjs';
import { prepareExecutionPermissionScope } from '../src/shared/execution-permissions.mjs';
import { createSyntheticMxcProviderFixture, stageRoots } from './support/mxc-fixed-provider-fixture.mjs';

function makeProvider(f, roots, imports) {
  return createMxcFixedContractProvider({ runtimeDir: f.temp, stateDir: f.stateDir,
    runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE, runtime: { platform: 'win32', arch: 'x64', version: '24.21.1' },
    getHostFacts: async () => f.hostFacts, resolvePackageRootForTest: async () => roots,
    assertLoadedNativeForTest: () => true,
    importModule: async (url) => { imports.count += 1; throw new Error(`unexpected-import:${url}`); } });
}

async function createBadVersionRoots(root) {
  const packageRoot = path.join(root, 'package');
  const koffiRoot = path.join(packageRoot, 'node_modules', 'koffi');
  const semverRoot = path.join(packageRoot, 'node_modules', 'semver');
  const nativeRoot = path.join(packageRoot, 'node_modules', '@koromix', 'koffi-win32-x64');
  for (const directory of [packageRoot, koffiRoot, semverRoot, nativeRoot]) await fs.mkdir(directory, { recursive: true });
  const manifests = [
    [packageRoot, { name: '@microsoft/mxc-sdk', version: '9.9.9' }],
    [koffiRoot, { name: 'koffi', version: '3.2.1' }],
    [semverRoot, { name: 'semver', version: '7.7.4' }],
    [nativeRoot, { name: '@koromix/koffi-win32-x64', version: '3.2.1' }],
  ];
  for (const [directory, manifest] of manifests) await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify(manifest));
  return { packageRoot, packageJsonPath: path.join(packageRoot, 'package.json'), koffiRoot,
    koffiPackage: path.join(koffiRoot, 'package.json'), semverPackage: path.join(semverRoot, 'package.json'),
    koffiNativeRoot: nativeRoot, koffiNativePackage: path.join(nativeRoot, 'package.json') };
}

async function requestFor(f) {
  const project = path.join(f.temp, 'project');
  const script = path.join(project, 'work', 'fixed.mjs');
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, 'synthetic');
  const scope = prepareExecutionPermissionScope({ handoffId: 'provider-negative-test', tools: ['project_files', 'terminal'],
    terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
  const plan = resolveOsExecutionPlan(scope, { projectRoot: project, hostPlatform: 'win32' });
  return toMxcOneShotRequest(createOsSdkRequest(scope, plan, 'win32'));
}

test('fixed Host provider refuses before importing bindings when its validation record is absent', async (t) => {
  const temp = path.join(process.cwd(), `.mxc-no-record-${randomUUID()}`);
  await fs.mkdir(temp);
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const roots = stageRoots();
  let imports = 0;
  const provider = createMxcFixedContractProvider({ runtimeDir: temp, stateDir: temp, runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE,
    runtime: { platform: 'win32', arch: 'x64', version: '24.21.1' }, getHostFacts: async () => ({ platform: 'win32', arch: 'x64',
      version: 'synthetic', release: 'synthetic', hostname: 'synthetic', username: 'synthetic', runtimePath: 'C:\\node.exe',
      runtimeVersion: '24.21.1', runtimeBinarySha256: 'e'.repeat(64) }), resolvePackageRootForTest: async () => roots,
    importModule: async () => { imports += 1; throw new Error('must-not-import'); } });
  await assert.rejects(provider.getHostValidationRecord(), /mxc-host-validation-record-unavailable/u);
  assert.equal(imports, 0);
});

test('production provider factory sends the same pinned wire bytes to raw probe and spawn', async (t) => {
  const f = await createSyntheticMxcProviderFixture();
  t.after(() => fs.rm(f.temp, { recursive: true, force: true }));
  const project = path.join(f.temp, 'project');
  await fs.mkdir(path.join(project, 'work'), { recursive: true });
  const script = path.join(project, 'work', 'fixed.mjs');
  await fs.writeFile(script, 'synthetic');
  const scope = prepareExecutionPermissionScope({ handoffId: 'provider-test', tools: ['project_files', 'terminal'],
    terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
  const plan = resolveOsExecutionPlan(scope, { projectRoot: project, hostPlatform: 'win32' });
  const request = toMxcOneShotRequest(createOsSdkRequest(scope, plan, 'win32'));
  await assert.doesNotReject(f.provider.assertProtectedStateScopeSafe([project]));
  await assert.rejects(f.provider.assertProtectedStateScopeSafe([f.stateDir]), /mxc-host-validation-store-write-overlap/u);
  let overrideImports = 0;
  const overrideProvider = createMxcFixedContractProvider({ runtimeDir: f.temp, stateDir: f.stateDir,
    runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE, runtime: { platform: 'win32', arch: 'x64', version: '24.21.1' },
    getHostFacts: async () => f.hostFacts, resolvePackageRootForTest: async () => f.roots,
    environment: { MXC_FFI_DIR: ' ' }, importModule: async () => { overrideImports += 1; throw new Error('must-not-import'); } });
  await assert.rejects(overrideProvider.probe(request), /mxc-sdk-binary-override-unsupported/u);
  assert.equal(overrideImports, 0);
  assert.equal(f.calls.probeCount, 0);
  const widenedRequests = [];
  const withEgressAllow = structuredClone(request);
  withEgressAllow.network.egress.allow = ['0.0.0.0/0'];
  widenedRequests.push(withEgressAllow);
  const withLearningMode = structuredClone(request);
  withLearningMode.processContainer.learningMode = true;
  widenedRequests.push(withLearningMode);
  for (const untrusted of widenedRequests) {
    await assert.rejects(f.provider.probe(untrusted), /mxc-wire-policy-invalid/u);
  }
  assert.equal(f.calls.imports.length, 0, 'expanded wire fields must be rejected before binding import');
  const probe = await f.provider.probe(request);
  assert.equal(probe.tier, 'base-container');
  assert.deepEqual(JSON.parse(f.calls.probeJson), request);
  await assert.rejects(f.provider.spawn(structuredClone(request), { expectedRecordId: f.record.recordId }), /mxc-wire-request-not-probed/u);
  assert.equal(f.calls.rawSpawnCount, 0, 'a replacement wire object must not inherit the probe binding');
  let beforeSpawn = 0;
  let assertBeforeSpawn = 0;
  const processHandle = await f.provider.spawn(request, { expectedRecordId: f.record.recordId,
    beforeSpawn: async () => { beforeSpawn += 1; }, assertBeforeSpawn: () => { assertBeforeSpawn += 1; } });
  assert.equal(f.calls.spawnExperimental, false);
  assert.equal(JSON.stringify(f.calls.spawnRequest), f.calls.probeJson);
  assert.equal(beforeSpawn, 1);
  assert.equal(assertBeforeSpawn, 1);
  assert.equal(f.calls.probeCount, 1);
  assert.equal(f.calls.rawSpawnCount, 1);
  assert.equal(processHandle.id, 0);
  assert.equal(f.calls.imports.length, 2);
  assert.equal(f.calls.spawnRequest.fallback.allowDaclMutation, false);
  assert.equal(f.calls.spawnRequest.network.egress.default, 'deny');
  assert.equal(f.calls.spawnRequest.ui.injection, false);
});

test('real provider factory rejects wrong SDK version and pinned asset bytes before importing bindings', async (t) => {
  const f = await createSyntheticMxcProviderFixture();
  t.after(() => fs.rm(f.temp, { recursive: true, force: true }));
  const imports = { count: 0 };
  const packageRoot = path.join(f.temp, 'wrong-version');
  const wrongVersionRoots = await createBadVersionRoots(packageRoot);
  await assert.rejects(makeProvider(f, wrongVersionRoots, imports).assertPackage(), /mxc-sdk-transitive-version-mismatch/u);

  const badNativeRoot = path.join(f.temp, 'bad-native-root');
  await fs.mkdir(badNativeRoot, { recursive: true });
  await fs.copyFile(f.roots.koffiNativePackage, path.join(badNativeRoot, 'package.json'));
  await fs.writeFile(path.join(badNativeRoot, 'tampered.bin'), 'synthetic byte mismatch');
  const wrongHashRoots = { ...f.roots, koffiNativeRoot: badNativeRoot, koffiNativePackage: path.join(badNativeRoot, 'package.json') };
  await assert.rejects(makeProvider(f, wrongHashRoots, imports).assertPackage(), /mxc-sdk-package-bytes-mismatch/u);
  assert.equal(imports.count, 0);
  assert.equal(f.calls.probeCount, 0);
  assert.equal(f.calls.rawSpawnCount, 0);
});

test('real provider factory rejects expired Host validation before importing or probing', async (t) => {
  const f = await createSyntheticMxcProviderFixture();
  t.after(() => fs.rm(f.temp, { recursive: true, force: true }));
  const recordPath = path.join(f.stateDir, MXC_HOST_VALIDATION_FILE);
  const record = JSON.parse(await fs.readFile(recordPath, 'utf8'));
  record.expiresAt = Date.now() - 1;
  await fs.writeFile(recordPath, `${JSON.stringify(record)}\n`);
  const imports = { count: 0 };
  const provider = makeProvider(f, f.roots, imports);
  await assert.rejects(provider.probe(await requestFor(f)), /mxc-host-validation-record-unavailable/u);
  assert.equal(imports.count, 0);
  assert.equal(f.calls.probeCount, 0);
  assert.equal(f.calls.rawSpawnCount, 0);
});

test('real provider factory rechecks Host record after awaited spawn preparation', async (t) => {
  const f = await createSyntheticMxcProviderFixture();
  t.after(() => fs.rm(f.temp, { recursive: true, force: true }));
  const request = await requestFor(f);
  await f.provider.probe(request);
  const recordPath = path.join(f.stateDir, MXC_HOST_VALIDATION_FILE);
  await assert.rejects(f.provider.spawn(request, { expectedRecordId: f.record.recordId, beforeSpawn: async () => {
    const record = JSON.parse(await fs.readFile(recordPath, 'utf8'));
    record.status = 'revoked';
    await fs.writeFile(recordPath, `${JSON.stringify(record)}\n`);
  } }), /mxc-host-validation-record-unavailable/u);
  assert.equal(f.calls.probeCount, 1);
  assert.equal(f.calls.rawSpawnCount, 0, 'revocation while awaiting spawn preparation must block raw spawn');
});

async function crossTtlDuringFinalLogRead(f, callback) {
  const record = JSON.parse(await fs.readFile(path.join(f.stateDir, MXC_HOST_VALIDATION_FILE), 'utf8'));
  const finalLogPath = path.join(f.stateDir, record.validationLogs.at(-1).file);
  const originalNow = Date.now;
  const originalReadFile = fs.readFile;
  let now = record.expiresAt - 1;
  let armed = false;
  let crossed = false;
  Date.now = () => now;
  fs.readFile = async (...args) => {
    const value = await originalReadFile(...args);
    if (armed && path.resolve(String(args[0])) === path.resolve(finalLogPath)) {
      armed = false;
      crossed = true;
      now = record.expiresAt + 1;
    }
    return value;
  };
  try {
    await callback(() => { armed = true; });
    assert.equal(crossed, true, 'fake clock must expire while the final validation log is awaited');
  } finally {
    fs.readFile = originalReadFile;
    Date.now = originalNow;
  }
}

function cleanTtlFixtureAfter(t, f) {
  const tempRoot = path.resolve(os.tmpdir());
  const fixturePath = path.resolve(f.temp);
  const relative = path.relative(tempRoot, fixturePath);
  t.after(() => {
    assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
      'synthetic fixture cleanup must stay inside test TEMP');
    return fs.rm(fixturePath, { recursive: true, force: true });
  });
}

test('fixed provider rejects raw probe when record expires during the final log read', async (t) => {
  const f = await createSyntheticMxcProviderFixture({ baseDir: os.tmpdir() });
  cleanTtlFixtureAfter(t, f);
  const request = await requestFor(f);
  await crossTtlDuringFinalLogRead(f, async (arm) => {
    await assert.rejects(f.provider.probe(request, { expectedRecordId: f.record.recordId,
      beforeProbe: async () => arm() }), /mxc-host-validation-record-unavailable/u);
  });
  assert.equal(f.calls.probeCount, 0, 'record expiry during final log read must prevent raw probe');
});

test('fixed provider rejects raw spawn when record expires during the final log read', async (t) => {
  const f = await createSyntheticMxcProviderFixture({ baseDir: os.tmpdir() });
  cleanTtlFixtureAfter(t, f);
  const request = await requestFor(f);
  await f.provider.probe(request, { expectedRecordId: f.record.recordId });
  await crossTtlDuringFinalLogRead(f, async (arm) => {
    await assert.rejects(f.provider.spawn(request, { expectedRecordId: f.record.recordId,
      beforeSpawn: async () => arm() }), /mxc-host-validation-record-unavailable/u);
  });
  assert.equal(f.calls.rawSpawnCount, 0, 'record expiry during final log read must prevent raw spawn');
});
