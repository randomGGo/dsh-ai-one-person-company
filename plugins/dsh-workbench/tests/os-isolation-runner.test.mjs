import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createOsIsolationRunner as createProductionRunner, createOsSdkRequest, OS_RUNNER_POLICY_SIGNATURE, OS_RUNNER_ID, resolveOsExecutionPlan } from '../src/host/os-isolation-runner.mjs';
import { executionPermissionScopeSignature, prepareExecutionPermissionScope } from '../src/shared/execution-permissions.mjs';
import { captureOsExecutionEvidence } from '../src/shared/os-execution-evidence.mjs';
import { createSyntheticMxcProviderFixture } from './support/mxc-fixed-provider-fixture.mjs';

function fixture({ sideEffects = ['read_only'] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-os-runner-'));
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const script = path.join(work, 'fixed.mjs');
  fs.writeFileSync(script, 'console.log("synthetic");\n');
  const scope = prepareExecutionPermissionScope({ handoffId: 'handoff-test', tools: ['project_files', 'terminal'],
    terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects });
  const plan = resolveOsExecutionPlan(scope, { projectRoot: root, hostPlatform: 'win32' });
  const proof = { mode: 'os-prepared-proof', runnerId: OS_RUNNER_ID, policySignature: OS_RUNNER_POLICY_SIGNATURE,
    handoffId: 'handoff-test', grantId: 'grant-test', requestId: 'request-test', permissionRequestId: 'permission-test',
    scope, scopeSignature: executionPermissionScopeSignature(scope), planDigest: plan.planDigest,
    hostPlatform: 'win32', backendId: 'mxc-processcontainer', backendVersion: '1.0.1:base-container',
    authorizationRef: 'owner-grant:grant-test', expiresAt: Date.now() + 60_000 };
  const environment = { kind: 'environment_capability_readiness', enforcementLayer: 'host_validation_record+request_probe', status: 'host_validated', hostPlatform: 'win32',
    backendId: proof.backendId, backendVersion: proof.backendVersion, sdkVersion: '1.0.1', nativeBinarySha256: 'a'.repeat(64),
    hostOsVersion: os.version(), hostOsRelease: os.release(), supportedOsVersion: os.version(), minimumOsVersion: 'unknown',
    minimumVersion: 'unknown', minimumVersionVerified: false,
    receiptExpiresAt: proof.expiresAt - 1_000, tier: 'base-container',
    needsDaclAugmentation: false, runnerId: OS_RUNNER_ID, handoffId: proof.handoffId, grantId: proof.grantId,
    permissionRequestId: proof.permissionRequestId, scopeSignature: proof.scopeSignature,
    authorizationRef: proof.authorizationRef, expiresAt: proof.expiresAt, planDigest: plan.planDigest,
    policySignature: OS_RUNNER_POLICY_SIGNATURE, componentState: 'available', capabilities: ['project_files', 'terminal', 'network'],
    evidenceRef: 'synthetic:os-evidence', hostValidationScope: 'current-host-fixed-policy',
    hostValidationRecordId: 'synthetic-host-record', hostFingerprint: 'e'.repeat(64), hostValidationEvidenceSha256: 'f'.repeat(64),
    hostValidationExpiresAt: Date.now() + 60_000, wireRequestSha256: '9'.repeat(64), probeWarnings: [],
    sdkTreeSha256: 'a'.repeat(64), koffiTreeSha256: 'b'.repeat(64), semverTreeSha256: 'c'.repeat(64), koffiNativeTreeSha256: 'd'.repeat(64) };
  environment.receiptExpiresAt = Date.now() + 30_000;
  Object.assign(proof, { backendId: environment.backendId, backendVersion: environment.backendVersion,
    sdkVersion: environment.sdkVersion, nativeBinarySha256: environment.nativeBinarySha256,
    hostOsVersion: environment.hostOsVersion, hostOsRelease: environment.hostOsRelease,
    supportedOsVersion: environment.supportedOsVersion, minimumOsVersion: environment.minimumOsVersion,
    minimumVersion: environment.minimumVersion, minimumVersionVerified: environment.minimumVersionVerified,
    minimumVersionEvidenceRef: environment.minimumVersionEvidenceRef, receiptExpiresAt: environment.receiptExpiresAt,
    tier: environment.tier, needsDaclAugmentation: environment.needsDaclAugmentation,
    componentState: environment.componentState, capabilities: environment.capabilities, evidenceRef: environment.evidenceRef });
  proof.environmentEvidenceDigest = captureOsExecutionEvidence(proof, environment,
    { hostPlatform: 'win32', hostOsVersion: os.version() }).digest;
  return { root, scope, plan, proof, environment };
}

function setFixtureExpiry(f, expiresAt) {
  f.proof.expiresAt = expiresAt;
  f.environment.expiresAt = expiresAt;
  f.environment.receiptExpiresAt = expiresAt - 100;
  f.proof.receiptExpiresAt = f.environment.receiptExpiresAt;
  delete f.proof.environmentEvidenceDigest;
  f.proof.environmentEvidenceDigest = captureOsExecutionEvidence(f.proof, f.environment,
    { hostPlatform: 'win32', hostOsVersion: os.version() }).digest;
  return f.proof;
}

function processHandle(result = { exitCode: 0, timedOut: false }) {
  let resolveWait;
  let waitCount = 0;
  let killCount = 0;
  let disposeCount = 0;
  const wait = new Promise((resolve) => { resolveWait = resolve; });
  if (result) resolveWait(result);
  return { standardOutput: Readable.from(['synthetic stdout']), standardError: Readable.from([]), warnings: [],
    wait: () => { waitCount += 1; return wait; }, kill: () => { killCount += 1; resolveWait({ exitCode: 0, timedOut: false }); },
    dispose() { disposeCount += 1; }, settle: resolveWait, get waitCount() { return waitCount; },
    get killCount() { return killCount; }, get disposeCount() { return disposeCount; } };
}

function fakeSdk(handle, counters = {}) {
  return { async spawn(request) { counters.requests = (counters.requests ?? 0) + 1; counters.request = request; return handle; } };
}

const TEST_HASHES = { sdkTreeSha256: 'a'.repeat(64), koffiTreeSha256: 'b'.repeat(64),
  semverTreeSha256: 'c'.repeat(64), koffiNativeTreeSha256: 'd'.repeat(64) };

function createOsIsolationRunner(options = {}) {
  let preparedProof = null;
  let readiness = null;
  const counters = options.counters ?? {};
  const sdk = options.sdk ?? { async spawn() { throw new Error('synthetic-spawn-unconfigured'); } };
  const hostRecord = options.hostRecord ?? { recordId: 'synthetic-host-record', expiresAt: Date.now() + 60_000,
    hostFingerprint: 'e'.repeat(64), validationEvidenceSha256: 'f'.repeat(64), ...TEST_HASHES,
    verifiedCapabilities: ['project_files', 'terminal', 'network'] };
  const provider = options.provider ?? {
    async getHostValidationRecord() { return options.getHostRecord?.() ?? hostRecord; },
    async probe(request, hooks = {}) {
      counters.probes = (counters.probes ?? 0) + 1;
      counters.probeRequest = request;
      if (['MXC_FFI_DIR', 'MXC_BIN_DIR'].some((key) => process.env[key])) throw new Error('mxc-sdk-binary-override-unsupported');
      await hooks.beforeProbe?.();
      hooks.assertBeforeProbe?.();
      const output = typeof sdk.probe === 'function' ? sdk.probe(request) : {};
      return { tier: output?.tier ?? 'base-container', needsDaclAugmentation: false, warnings: output?.warnings ?? [] };
    },
    async spawn(request, hooks = {}) {
      const loaded = typeof options.loadSdk === 'function' ? await options.loadSdk() : sdk;
      await hooks.beforeSpawn?.();
      hooks.assertBeforeSpawn?.();
      counters.spawnCalls = (counters.spawnCalls ?? 0) + 1;
      counters.spawnRequest = request;
      return loaded.spawn(request, false);
    },
    async assertProtectedStateScopeSafe() { return true; },
  };
  const runner = createProductionRunner({ ...options, provider,
    assertCurrentAuthorization: options.assertCurrentAuthorization ?? ((context) => ({ ...preparedProof, ...context, mode: 'os-prepared-proof' })) });
  return Object.freeze({
    ...runner,
    async create(args) {
      const proof = args.scopeProof;
      preparedProof = structuredClone(proof);
      readiness = await runner.probeEnvironment({ proof });
      Object.assign(proof, readiness);
      delete proof.environmentEvidenceDigest;
      proof.environmentEvidenceDigest = captureOsExecutionEvidence(proof, readiness,
        { hostPlatform: 'win32', hostOsVersion: os.version() }).digest;
      preparedProof = structuredClone(proof);
      const externalEvidence = options.getEnvironmentEvidence?.(proof.planDigest);
      if (externalEvidence && typeof externalEvidence === 'object') Object.assign(externalEvidence, readiness);
      if (args.environmentTarget) Object.assign(args.environmentTarget, readiness);
      return runner.create(args);
    },
    get testCounters() { return counters; },
    get testReadiness() { return readiness; },
  });
}

async function waitForReady(read, label) {
  for (let attempt = 0; attempt < 100 && !read(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(read(), `${label} did not become ready within 500 ms`);
}

function runnerFor(f, sdk, evidence = f.environment, extra = {}) {
  return createOsIsolationRunner({ sdk, hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
    getEnvironmentEvidence: () => evidence, ...extra });
}

test('rejects an executable inside Host stateDir from the final wire before raw probe', async (t) => {
  const providerFixture = await createSyntheticMxcProviderFixture({ baseDir: os.tmpdir() });
  const tempRoot = path.resolve(os.tmpdir());
  const fixturePath = path.resolve(providerFixture.temp);
  const fixtureRelative = path.relative(tempRoot, fixturePath);
  t.after(() => {
    assert.ok(fixtureRelative && fixtureRelative !== '..' && !fixtureRelative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(fixtureRelative), 'synthetic fixture cleanup must stay inside test TEMP');
    fs.rmSync(fixturePath, { recursive: true, force: true });
  });
  const projectRoot = path.join(providerFixture.temp, 'project');
  const work = path.join(projectRoot, 'work');
  fs.mkdirSync(work, { recursive: true });
  const executable = path.join(providerFixture.stateDir, 'approved-tool.exe');
  fs.writeFileSync(executable, 'synthetic executable identity');
  const script = path.join(work, 'fixed.mjs');
  fs.writeFileSync(script, 'synthetic script');
  const scope = prepareExecutionPermissionScope({ handoffId: 'protected-wire-test', tools: ['project_files', 'terminal'],
    terminalCommands: [[executable, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
  const plan = resolveOsExecutionPlan(scope, { projectRoot, hostPlatform: 'win32' });
  const proof = { mode: 'os-prepared-proof', runnerId: OS_RUNNER_ID, policySignature: OS_RUNNER_POLICY_SIGNATURE,
    handoffId: scope.handoffId, grantId: 'grant-protected-wire', requestId: null, permissionRequestId: 'permission-protected-wire',
    scope, scopeSignature: executionPermissionScopeSignature(scope), planDigest: plan.planDigest,
    authorizationRef: 'owner-grant:grant-protected-wire', hostPlatform: 'win32', expiresAt: Date.now() + 60_000 };
  const runner = createOsIsolationRunner({ provider: providerFixture.provider, hostPlatform: 'win32',
    resolveProjectRoot: async () => projectRoot,
    assertCurrentAuthorization: () => ({ ...proof, mode: 'os-prepared-proof' }) });
  await assert.rejects(runner.probeEnvironment({ proof }), /mxc-host-validation-store-write-overlap/u);
  assert.equal(providerFixture.calls.probeCount, 0, 'final wire paths must be checked before raw probe');
  assert.equal(providerFixture.calls.rawSpawnCount, 0);
});

function parseWindowsCommandLine(command) {
  const args = [];
  let index = 0;
  while (index < command.length) {
    while (command[index] === ' ') index += 1;
    if (index >= command.length) break;
    let value = '';
    let quoted = false;
    while (index < command.length && (quoted || command[index] !== ' ')) {
      let slashes = 0;
      while (command[index] === '\\') { slashes += 1; index += 1; }
      if (command[index] === '"') {
        value += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) value += '"';
        else quoted = !quoted;
        index += 1;
      } else {
        value += '\\'.repeat(slashes);
        if (index < command.length && (quoted || command[index] !== ' ')) value += command[index++];
      }
    }
    args.push(value);
  }
  return args;
}

test('builds the fixed SDK request with exact command and scoped paths', () => {
  const f = fixture();
  const request = createOsSdkRequest(f.scope, f.plan, 'win32');
  assert.match(request.command, /^".*node.*" ".*fixed\.mjs"$/iu);
  assert.deepEqual(request.filesystem.readwritePaths, []);
  assert.deepEqual(request.filesystem.readonlyPaths.slice(-1), f.plan.directories);
  assert.equal(request.network.egress.default, 'deny');
  assert.equal(request.inheritDefaultEnvironment, false);
});

test('preserves Owner-approved Node and Python inline argv through Windows quoting', () => {
  const f = fixture();
  const python = path.join(f.root, 'python.exe');
  fs.writeFileSync(python, 'synthetic interpreter identity');
  for (const argv of [[process.execPath, '-e', 'console.log("a b\\\\tail")', 'arg with space', 'quote"value'],
    [python, '-c', 'print("a b\\\\tail")', 'arg with space', 'quote"value']]) {
    const scope = prepareExecutionPermissionScope({ ...f.scope, terminalCommands: [argv] });
    const plan = resolveOsExecutionPlan(scope, { projectRoot: f.root, hostPlatform: 'win32' });
    const request = createOsSdkRequest(scope, plan, 'win32');
    assert.deepEqual(parseWindowsCommandLine(request.command), argv);
    assert.match(plan.command.inlineCodeSha256, /^[a-f0-9]{64}$/u);
  }
  assert.throws(() => resolveOsExecutionPlan(prepareExecutionPermissionScope({ ...f.scope,
    terminalCommands: [[process.execPath, '-p', '1 + 1']] }), { projectRoot: f.root, hostPlatform: 'win32' }), /script-path-required/u);
});

test('accepts only explicit exact PowerShell, cmd, and sh forms and preserves their approved argv', () => {
  const f = fixture();
  const interpreters = [
    ['pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Write-Output "ok"']],
    ['cmd.exe', ['/D', '/S', '/C', 'echo "ok"']],
    ['sh.exe', ['-c', 'printf "%s" "ok"']],
  ];
  for (const [name, args] of interpreters) {
    const executable = path.join(f.root, name);
    fs.writeFileSync(executable, `synthetic ${name}`);
    const scope = prepareExecutionPermissionScope({ ...f.scope, terminalCommands: [[executable, ...args]] });
    const plan = resolveOsExecutionPlan(scope, { projectRoot: f.root, hostPlatform: 'win32' });
    const request = createOsSdkRequest(scope, plan, 'win32');
    assert.deepEqual(parseWindowsCommandLine(request.command), [executable, ...args]);
  }
  const pwsh = path.join(f.root, 'pwsh.exe');
  assert.throws(() => resolveOsExecutionPlan(prepareExecutionPermissionScope({ ...f.scope,
    terminalCommands: [[pwsh, '-ExecutionPolicy', 'Bypass', '-Command', 'Write-Output ok']] }),
  { projectRoot: f.root, hostPlatform: 'win32' }), /script-path-required/u);
});

test('synthetic current-Host readiness can prepare a runner but does not itself spawn a task', async () => {
  const f = fixture();
  let spawnCount = 0;
  const sdk = { probe: () => ({ tier: 'base-container', needsDaclAugmentation: false }), spawn: async () => { spawnCount += 1; } };
  const runner = createOsIsolationRunner({ sdk, hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
    assertCurrentAuthorization: () => f.proof });
  const readiness = await runner.probeEnvironment({ proof: f.proof });
  assert.equal(readiness.kind, 'environment_capability_readiness');
  assert.equal(readiness.status, 'host_validated');
  assert.deepEqual(readiness.capabilities, ['project_files', 'terminal', 'network']);
  await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
  assert.equal(spawnCount, 0);
  await runner.close();
});

test('rejects protected Host state overlap for both read-only and writable approved directories', async (t) => {
  for (const sideEffects of [['read_only'], ['write_project_files']]) {
    await t.test(sideEffects[0], async () => {
      const f = fixture({ sideEffects });
      const hostRecord = { recordId: 'synthetic-host-record', expiresAt: Date.now() + 60_000,
        hostFingerprint: 'e'.repeat(64), validationEvidenceSha256: 'f'.repeat(64), ...TEST_HASHES,
        verifiedCapabilities: ['project_files', 'terminal', 'network'] };
      let scopeChecks = 0;
      let spawnCount = 0;
      const provider = {
        async getHostValidationRecord() { return hostRecord; },
        async probe(_request, hooks = {}) {
          await hooks.beforeProbe?.();
          hooks.assertBeforeProbe?.();
          return { tier: 'base-container', needsDaclAugmentation: false, warnings: [] };
        },
        async assertProtectedStateScopeSafe() {
          scopeChecks += 1;
          throw new Error('mxc-host-validation-store-write-overlap');
        },
        async spawn() { spawnCount += 1; throw new Error('overlap must reject before spawn'); },
      };
      const runner = createOsIsolationRunner({ provider, hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
        assertCurrentAuthorization: () => f.proof });
      try {
        const createResult = await runner.create({ sessionId: 'session-overlap', scopeProof: f.proof })
          .then(() => null, (error) => error);
        assert.equal(scopeChecks, 1);
        assert.match(createResult?.message ?? '', /mxc-host-validation-store-write-overlap/u);
        assert.equal(spawnCount, 0);
      } finally { await runner.close(); }
    });
  }
});

test('rejects boxed digest strings before freezing or retaining the provider evidence', () => {
  const f = fixture();
  const expected = { mode: f.proof.mode, hostPlatform: f.proof.hostPlatform, hostOsVersion: f.proof.hostOsVersion,
    supportedOsVersion: f.proof.supportedOsVersion, runnerId: f.proof.runnerId, handoffId: f.proof.handoffId,
    grantId: f.proof.grantId, permissionRequestId: f.proof.permissionRequestId, scopeSignature: f.proof.scopeSignature,
    planDigest: f.proof.planDigest, policySignature: f.proof.policySignature, authorizationRef: f.proof.authorizationRef,
    expiresAt: f.proof.expiresAt, scope: f.proof.scope };
  const evidence = { ...f.environment, nativeBinarySha256: new String(f.environment.nativeBinarySha256) };
  assert.throws(() => captureOsExecutionEvidence(expected, evidence,
    { hostPlatform: 'win32', hostOsVersion: os.version() }), /os-execution-evidence-untrusted/u);
  assert.equal(Object.isFrozen(evidence), false);
  assert.equal(Object.isFrozen(evidence.nativeBinarySha256), false);
});

test('detaches probe warnings from the provider before freezing the evidence snapshot', () => {
  const f = fixture();
  try {
    const warnings = ['synthetic warning'];
    const evidence = { ...f.environment, probeWarnings: warnings };
    const expected = { ...f.proof };
    delete expected.environmentEvidenceDigest;
    const captured = captureOsExecutionEvidence(expected, evidence, { hostPlatform: 'win32', hostOsVersion: os.version() });
    expected.environmentEvidenceDigest = captured.digest;
    assert.deepEqual(captured.identity.probeWarnings, ['synthetic warning']);
    assert.equal(Object.isFrozen(warnings), false);
    warnings.push('changed after capture');
    assert.deepEqual(captured.identity.probeWarnings, ['synthetic warning']);
    assert.throws(() => captureOsExecutionEvidence(expected, evidence,
      { hostPlatform: 'win32', hostOsVersion: os.version() }), /os-execution-evidence-identity-changed/u);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('revalidates the complete evidence identity after SDK loading before spawn', async (t) => {
  const mutations = [
    ['status downgrade', (evidence) => { evidence.status = 'readiness_only'; }],
    ['evidence kind replacement', (evidence) => { evidence.kind = 'host_validation_record_only'; }],
    ['enforcement layer downgrade', (evidence) => { evidence.enforcementLayer = 'sdk_probe_only'; }],
    ['handoff rebind', (evidence) => { evidence.handoffId = 'other-handoff'; }],
    ['grant rebind', (evidence) => { evidence.grantId = 'other-grant'; }],
    ['permission rebind', (evidence) => { evidence.permissionRequestId = 'other-permission'; }],
    ['scope signature rebind', (evidence) => { evidence.scopeSignature = 'b'.repeat(64); }],
    ['plan rebind', (evidence) => { evidence.planDigest = 'b'.repeat(64); }],
    ['policy rebind', (evidence) => { evidence.policySignature = 'b'.repeat(64); }],
    ['authorization reference rebind', (evidence) => { evidence.authorizationRef = 'owner-grant:other'; }],
    ['authorization expiry rebind', (evidence) => { evidence.expiresAt -= 1; }],
    ['runner rebind', (evidence) => { evidence.runnerId = 'other-runner'; }],
    ['backend replacement', (evidence) => { evidence.backendId = 'other-backend'; }],
    ['backend version rebind', (evidence) => { evidence.backendVersion = '1.0.1:appcontainer-bfs'; }],
    ['minimum-version trust escalation', (evidence) => { evidence.minimumVersionVerified = true; }],
    ['SDK version replacement on same object', (evidence) => { evidence.sdkVersion = '1.0.2'; }],
    ['native hash replacement on same object', (evidence) => { evidence.nativeBinarySha256 = 'b'.repeat(64); }],
    ['native hash must be a primitive string', (evidence) => { evidence.nativeBinarySha256 = new String('a'.repeat(64)); }],
    ['host platform rebind', (evidence) => { evidence.hostPlatform = 'darwin'; }],
    ['host OS version rebind', (evidence) => { evidence.hostOsVersion = 'other-os-version'; }],
    ['host OS release rebind', (evidence) => { evidence.hostOsRelease = 'other-os-release'; }],
    ['supported OS version rebind', (evidence) => { evidence.supportedOsVersion = 'other-supported-version'; }],
    ['minimum OS replacement on same object', (evidence) => { evidence.minimumOsVersion = '11.0'; }],
    ['generic minimum version rebind', (evidence) => { evidence.minimumVersion = 'sdk-minimum-v2'; }],
    ['minimum version evidence rebind', (evidence) => { evidence.minimumVersionEvidenceRef = 'other-version-evidence'; }],
    ['tier downgrade', (evidence) => { evidence.tier = 'appcontainer-dacl'; }],
    ['DACL augmentation request', (evidence) => { evidence.needsDaclAugmentation = true; }],
    ['receipt expiry', (evidence) => { evidence.receiptExpiresAt = Date.now() - 1; }],
    ['component loss', (evidence) => { evidence.componentState = 'missing'; }],
    ['capability downgrade', (evidence) => { evidence.capabilities = ['project_files', 'network']; }],
    ['evidence reference removal', (evidence) => { evidence.evidenceRef = ''; }],
  ];
  for (const [label, mutate] of mutations) {
    await t.test(label, async () => {
      const f = fixture();
      let spawnCount = 0;
      const handle = processHandle({ exitCode: 0, timedOut: false });
      const runner = createOsIsolationRunner({ hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
        getEnvironmentEvidence: () => f.environment,
        loadSdk: async () => {
          mutate(f.environment);
          return { spawn: async () => { spawnCount += 1; return handle; } };
        },
        getTaskPolicyReadback: async ({ request, plan }) => ({ verified: true, taskInstanceId: request.containerName,
          planDigest: plan.planDigest, policySignature: OS_RUNNER_POLICY_SIGNATURE }) });
      await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
      const proof = { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() };
      await assert.rejects(runner.prompt({ sessionId: 'session-test', scopeProof: proof }));
      assert.equal(spawnCount, 0);
      await runner.close();
    });
  }
});

test('captures and rechecks evidence before and after the asynchronous project-root resolver in create', async () => {
  const f = fixture();
  const hostRecord = { recordId: 'synthetic-host-record', expiresAt: Date.now() + 60_000,
    hostFingerprint: 'e'.repeat(64), validationEvidenceSha256: 'f'.repeat(64), ...TEST_HASHES,
    verifiedCapabilities: ['project_files', 'terminal', 'network'] };
  let enterRoot;
  let releaseRoot;
  const rootEntered = new Promise((resolve) => { enterRoot = resolve; });
  const rootGate = new Promise((resolve) => { releaseRoot = resolve; });
  let rootCalls = 0;
  const runner = createOsIsolationRunner({ sdk: fakeSdk(null), hostRecord, hostPlatform: 'win32',
    resolveProjectRoot: async () => { rootCalls += 1; if (rootCalls === 2) { enterRoot(); await rootGate; } return f.root; },
    getEnvironmentEvidence: () => f.environment });
  let createResult;
  const creating = runner.create({ sessionId: 'session-test', scopeProof: f.proof }).then((value) => { createResult = value; }, (error) => { createResult = error; });
  try {
    await Promise.race([rootEntered, new Promise((_, reject) => setTimeout(() => reject(new Error('root resolver did not start')), 500))]);
    hostRecord.recordId = 'replaced-host-record';
    releaseRoot();
    await Promise.race([creating, new Promise((_, reject) => setTimeout(() => reject(new Error('create did not settle')), 1_000))]);
    assert.ok(createResult instanceof Error, 'changed trusted evidence must reject create');
  } finally {
    releaseRoot();
    await creating;
    await runner.close();
  }
});

test('does not cache probe readiness when grant or approved script changes while the provider is pending', async (t) => {
  for (const mutation of ['grant-replaced', 'script-content-changed']) {
    await t.test(mutation, async () => {
      const f = fixture();
      const hostRecord = { recordId: 'synthetic-host-record', expiresAt: Date.now() + 60_000,
        hostFingerprint: 'e'.repeat(64), validationEvidenceSha256: 'f'.repeat(64), ...TEST_HASHES,
        verifiedCapabilities: ['project_files', 'terminal', 'network'] };
      let currentGrantId = f.proof.grantId;
      let enterProbe;
      let releaseProbe;
      const probeEntered = new Promise((resolve) => { enterProbe = resolve; });
      const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
      const provider = {
        async getHostValidationRecord() { return hostRecord; },
        async probe(_request, hooks = {}) {
          await hooks.beforeProbe?.();
          hooks.assertBeforeProbe?.();
          enterProbe();
          await probeGate;
          return { tier: 'base-container', needsDaclAugmentation: false, warnings: [] };
        },
        async assertProtectedStateScopeSafe() {},
        async spawn() { throw new Error('probe-only-test-must-not-spawn'); },
      };
      const runner = createOsIsolationRunner({ provider, hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
        assertCurrentAuthorization: () => ({ ...f.proof, grantId: currentGrantId, mode: 'os-prepared-proof' }) });
      const probing = runner.probeEnvironment({ proof: f.proof });
      try {
        await Promise.race([probeEntered, new Promise((_, reject) => setTimeout(() => reject(new Error('probe did not start')), 1_000))]);
        if (mutation === 'grant-replaced') currentGrantId = 'replacement-grant';
        else fs.writeFileSync(f.scope.terminalCommands[0][1], 'changed approved script bytes');
        releaseProbe();
        await assert.rejects(Promise.race([probing, new Promise((_, reject) => setTimeout(() => reject(new Error('probe did not settle')), 1_000))]));
        assert.equal(runner.getEnvironmentEvidence(f.plan.planDigest), null, 'stale probe must not enter the readiness cache');
      } finally {
        releaseProbe();
        await probing.catch(() => {});
        await runner.close();
      }
    });
  }
});

test('rejects SDK binary overrides before attestation or loader invocation', async () => {
  const f = fixture();
  const counts = { load: 0, attest: 0 };
  const runner = createOsIsolationRunner({ hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
    loadSdk: async () => { counts.load += 1; return {}; },
    getSdkAttestation: async () => { counts.attest += 1; return { sdkVersion: '1.0.1', nativeBinarySha256: 'a'.repeat(64) }; } });
  const original = new Map(['MXC_FFI_DIR', 'MXC_BIN_DIR'].map((key) => [key, process.env[key]]));
  try {
    for (const key of original.keys()) {
      process.env[key] = path.join(f.root, 'untrusted-sdk-binaries');
      await assert.rejects(runner.probeEnvironment({ proof: f.proof }), /mxc-sdk-binary-override-unsupported/u);
      assert.deepEqual(counts, { load: 0, attest: 0 });
      delete process.env[key];
    }
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('fake SDK contract reports only zero exit as completed and nonzero as failed', async (t) => {
  for (const [result, expectedReason] of [[{ exitCode: 0, timedOut: false }, 'completed'], [{ exitCode: 7, timedOut: false }, 'failed'], [{ exitCode: 1, timedOut: true }, 'timeout']]) {
    await t.test(expectedReason, async () => {
      const f = fixture();
      const handle = processHandle(result);
      const counters = { planDigest: f.plan.planDigest };
      const runner = runnerFor(f, fakeSdk(handle, counters));
      await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
      await runner.prompt({ sessionId: 'session-test', scopeProof: { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() } });
      const events = [];
      for await (const item of runner.follow({ address: { sessionId: 'session-test' }, requestId: 'request-test' })) events.push(item.event);
      const end = events.find((event) => event.type === 'turn/end');
      assert.equal(end.data.reason.kind, expectedReason);
      assert.equal(counters.requests, 1);
      assert.equal(counters.request.process.timeout, 30_000);
    });
  }
});

test('cancel waits for deferred spawn, kills its handle, and never emits completed', async () => {
  const f = fixture();
  let resolveSpawn;
  const handle = processHandle(null);
  const sdk = { spawn: () => new Promise((resolve) => { resolveSpawn = resolve; }),
  };
  const runner = runnerFor(f, sdk);
  await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
  const prompting = runner.prompt({ sessionId: 'session-test', scopeProof: { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() } })
    .then((value) => ({ value }), (error) => ({ error }));
  await waitForReady(() => resolveSpawn, 'deferred spawn');
  const cancelling = runner.cancel({ sessionId: 'session-test', requestId: 'request-test' });
  resolveSpawn(handle);
  await Promise.all([prompting, cancelling]);
  await waitForReady(() => handle.disposeCount === 1, 'late handle cleanup');
  const events = [];
  for await (const item of runner.follow({ address: { sessionId: 'session-test' }, requestId: 'request-test' })) events.push(item.event);
  assert.equal(handle.waitCount, 1);
  assert.equal(events.some((event) => event.type === 'turn/end' && event.data.reason.kind === 'completed'), false);
});

test('close waits for deferred spawn, kills its handle, and settles cleanup', async () => {
  const f = fixture();
  let resolveSpawn;
  const handle = processHandle(null);
  let disposed = 0;
  const sdk = { spawn: () => new Promise((resolve) => { resolveSpawn = resolve; }) };
  handle.dispose = () => { disposed += 1; };
  const runner = runnerFor(f, sdk);
  await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
  const prompting = runner.prompt({ sessionId: 'session-test', scopeProof: { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() } })
    .then((value) => ({ value }), (error) => ({ error }));
  await waitForReady(() => resolveSpawn, 'deferred spawn');
  const closing = runner.close();
  resolveSpawn(handle);
  await Promise.all([prompting, closing]);
  await waitForReady(() => disposed === 1, 'late handle cleanup');
  assert.equal(handle.waitCount, 1);
  assert.ok(disposed >= 1);
});

test('refuses to spawn when SDK loading crosses the grant expiry', async () => {
  const f = fixture();
  const proof = setFixtureExpiry(f, Date.now() + 4_000);
  let spawnCount = 0;
  const runner = createOsIsolationRunner({ hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
    loadSdk: async () => {
      await new Promise((resolve) => setTimeout(resolve, 4_500));
      return { async spawn() { spawnCount += 1; return processHandle(); } };
    }, getEnvironmentEvidence: () => f.environment,
    getTaskPolicyReadback: async () => ({ verified: true }) });
  await runner.create({ sessionId: 'session-test', scopeProof: proof });
  await assert.rejects(runner.prompt({ sessionId: 'session-test', scopeProof: { ...proof, intentId: 'intent', intentAt: new Date().toISOString() } }),
    /os-runner-authorization-expired/u);
  assert.equal(spawnCount, 0);
});

test('revalidates approved command, grant, and environment after deferred SDK loading', async (t) => {
  for (const mutation of ['script', 'grant-revoked', 'environment-expired']) {
    await t.test(mutation, async () => {
      const f = fixture();
      const originalScript = fs.readFileSync(f.scope.terminalCommands[0][1], 'utf8');
      let resolveLoad;
      let loadStarted;
      let loadResolved = false;
      const started = new Promise((resolve) => { loadStarted = resolve; });
      let grantCurrent = true;
      let evidence = { ...f.environment };
      let spawnCount = 0;
      const runner = createOsIsolationRunner({ hostPlatform: 'win32', resolveProjectRoot: async () => {
        if (!grantCurrent) throw new Error('os-runner-approved-grant-revoked');
        return f.root;
      }, loadSdk: () => { loadStarted(); return new Promise((resolve) => { resolveLoad = (value) => { loadResolved = true; resolve(value); }; }); },
      getEnvironmentEvidence: () => evidence,
      getTaskPolicyReadback: async ({ request, plan }) => ({ verified: true, taskInstanceId: request.containerName,
        planDigest: plan.planDigest, policySignature: OS_RUNNER_POLICY_SIGNATURE }) });
      await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
      const prompting = runner.prompt({ sessionId: 'session-test', scopeProof: { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() } })
        .then((value) => ({ value }), (error) => ({ error }));
      try {
        await started;
        await waitForReady(() => resolveLoad, 'deferred SDK load');
        if (mutation === 'script') fs.writeFileSync(f.scope.terminalCommands[0][1], `${originalScript}// changed after approval\n`);
        if (mutation === 'grant-revoked') grantCurrent = false;
        if (mutation === 'environment-expired') evidence = { ...evidence, receiptExpiresAt: Date.now() - 1 };
        resolveLoad({ async spawn() { spawnCount += 1; return processHandle(); } });
        const outcome = await prompting;
        assert.ok(outcome.error, 'changed approved input must reject');
        assert.equal(spawnCount, 0);
      } finally {
        if (!loadResolved) resolveLoad?.({ async spawn() { throw new Error('test-cleanup-no-spawn'); } });
        await prompting;
        fs.writeFileSync(f.scope.terminalCommands[0][1], originalScript);
        await runner.close();
      }
    });
  }
});

test('expiry during deferred spawn kills and settles a late process handle', async () => {
  const f = fixture();
  const proof = setFixtureExpiry(f, Date.now() + 1_500);
  let resolveSpawn;
  let spawnCalled = false;
  const handle = processHandle(null);
  const runner = runnerFor(f, { spawn() { spawnCalled = true; return new Promise((resolve) => { resolveSpawn = resolve; }); } });
  await runner.create({ sessionId: 'session-test', scopeProof: proof });
  const prompting = runner.prompt({ sessionId: 'session-test', scopeProof: { ...proof, intentId: 'intent', intentAt: new Date().toISOString() } })
    .then((value) => ({ value }), (error) => ({ error }));
  await waitForReady(() => resolveSpawn, 'deferred spawn');
  const promptOutcome = await prompting;
  assert.match(promptOutcome.error?.message ?? '', /os-runner-authorization-expired/u);
  assert.equal(spawnCalled, true);
  assert.equal(handle.killCount, 0);
  resolveSpawn(handle);
  await runner.close();
  await waitForReady(() => handle.disposeCount === 1, 'expired late handle cleanup');
  assert.equal(handle.killCount, 1);
  assert.equal(handle.waitCount, 1);
  assert.equal(handle.disposeCount, 1);
  const events = [];
  for await (const item of runner.follow({ address: { sessionId: 'session-test' }, requestId: proof.requestId })) events.push(item.event);
  assert.equal(events.find((event) => event.type === 'turn/end').data.reason.kind, 'timeout');
});

test('running grant expiry uses a capped SDK timeout, kills the handle, and cannot complete', async () => {
  const f = fixture();
  const proof = setFixtureExpiry(f, Date.now() + 1_500);
  const handle = processHandle(null);
  const counters = {};
  const runner = runnerFor(f, fakeSdk(handle, counters));
  await runner.create({ sessionId: 'session-test', scopeProof: proof });
  await runner.prompt({ sessionId: 'session-test', scopeProof: { ...proof, intentId: 'intent', intentAt: new Date().toISOString() } });
  assert.ok(counters.request.process.timeout > 0 && counters.request.process.timeout < 30_000);
  const events = [];
  for await (const item of runner.follow({ address: { sessionId: 'session-test' }, requestId: proof.requestId })) events.push(item.event);
  assert.equal(handle.killCount, 1);
  assert.equal(handle.waitCount, 1);
  assert.equal(handle.disposeCount, 1);
  assert.equal(events.find((event) => event.type === 'turn/end').data.reason.kind, 'timeout');
  assert.equal(events.some((event) => event.type === 'turn/end' && event.data.reason.kind === 'completed'), false);
});

test('output above the local capture limit persists its exact prefix and a truncation marker', async () => {
  const f = fixture();
  const marker = `LOCAL_${'x'.repeat(1024 * 1024 + 32)}`;
  const handle = processHandle();
  handle.standardOutput = Readable.from([Buffer.from(marker)]);
  let receipt;
  const runner = createOsIsolationRunner({ sdk: fakeSdk(handle), hostPlatform: 'win32', resolveProjectRoot: async () => f.root,
    getEnvironmentEvidence: () => f.environment,
    getTaskPolicyReadback: async ({ request, plan }) => ({ verified: true, taskInstanceId: request.containerName,
      planDigest: plan.planDigest, policySignature: OS_RUNNER_POLICY_SIGNATURE }),
    recordLocalReceipt: async (value) => { receipt = value; return { receiptId: 'receipt-test' }; } });
  await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
  await runner.prompt({ sessionId: 'session-test', scopeProof: { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() } });
  const events = [];
  for await (const item of runner.follow({ address: { sessionId: 'session-test' }, requestId: f.proof.requestId })) events.push(item.event);
  assert.equal(receipt.stdout.length, 1024 * 1024 + '\n[truncated after 1048576 bytes]'.length);
  assert.equal(receipt.stdout.startsWith(marker.slice(0, 1024 * 1024)), true);
  assert.equal(receipt.stdout.endsWith('[truncated after 1048576 bytes]'), true);
  assert.equal(JSON.stringify(events).includes(marker.slice(0, 80)), false);
  assert.equal(handle.waitCount, 1);
  assert.equal(handle.disposeCount, 1);
});

test('oversized output remains locally truncated when cancellation stops a non-ending stream', async () => {
  const f = fixture();
  const marker = `LOCAL_${'z'.repeat(1024 * 1024 + 80)}`;
  let pushed = false;
  const output = new Readable({ read() {
    if (pushed) return;
    pushed = true;
    this.push(Buffer.from(marker));
  } });
  const handle = processHandle(null);
  handle.standardOutput = output;
  let receipt;
  const runner = runnerFor(f, fakeSdk(handle), f.environment,
    { recordLocalReceipt: async (value) => { receipt = value; return { receiptId: 'receipt-stream-open' }; } });
  await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
  const proof = { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() };
  await runner.prompt({ sessionId: 'session-test', scopeProof: proof });
  const cancelResult = await runner.cancel({ sessionId: 'session-test', requestId: proof.requestId });
  assert.equal(cancelResult.status, 'cancelled');
  assert.equal(cancelResult.stopped, true);
  assert.equal(receipt.status, 'cancelled');
  assert.equal(receipt.stdout.startsWith(marker.slice(0, 1024 * 1024)), true);
  assert.match(receipt.stdout, /truncated after 1048576 bytes/u);
  assert.match(receipt.stdout, /capture incomplete/u);
  assert.equal(handle.waitCount, 1);
  assert.equal(handle.disposeCount, 1);
  const events = [];
  for await (const item of runner.follow({ address: { sessionId: 'session-test' }, requestId: proof.requestId })) events.push(item.event);
  assert.equal(events.some((event) => JSON.stringify(event).includes(marker.slice(0, 80))), false);
  assert.equal(events.some((event) => event.type === 'turn/end' && event.data.reason.kind === 'completed'), false);
});

test('stream errors during a live fixed-contract process stay observed and end unknown', async () => {
  const f = fixture();
  const output = new Readable({ read() {} });
  const handle = processHandle(null);
  handle.standardOutput = output;
  let receipt;
  const unhandled = [];
  const observe = (error) => { if (error?.message === 'synthetic-stream-error') unhandled.push(error); };
  process.on('unhandledRejection', observe);
  const runner = runnerFor(f, fakeSdk(handle), f.environment,
    { recordLocalReceipt: async (value) => { receipt = value; return { receiptId: 'stream-error-receipt' }; } });
  try {
    await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
    await runner.prompt({ sessionId: 'session-test', scopeProof: { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() } });
    output.destroy(new Error('synthetic-stream-error'));
    await waitForReady(() => handle.killCount === 1, 'stream-error process stop');
    await waitForReady(() => receipt, 'stream-error local receipt');
    assert.equal(receipt.status, 'unknown');
    assert.equal(unhandled.length, 0);
  } finally {
    process.removeListener('unhandledRejection', observe);
    await runner.close();
  }
});

test('cancel reports unknown when process stop cannot be confirmed within the bound', async () => {
  const f = fixture();
  let resolveWait;
  let killCount = 0;
  let disposeCount = 0;
  const handle = { standardOutput: Readable.from([]), standardError: Readable.from([]), warnings: [],
    wait: () => new Promise((resolve) => { resolveWait = resolve; }), kill: () => { killCount += 1; }, dispose: () => { disposeCount += 1; } };
  const runner = runnerFor(f, fakeSdk(handle));
  await runner.create({ sessionId: 'session-test', scopeProof: f.proof });
  const proof = { ...f.proof, intentId: 'intent', intentAt: new Date().toISOString() };
  await runner.prompt({ sessionId: 'session-test', scopeProof: proof });
  let result;
  try {
    result = await Promise.race([runner.cancel({ sessionId: 'session-test', requestId: proof.requestId }),
      new Promise((resolve) => setTimeout(() => resolve(null), 1_500))]);
    assert.ok(result, 'cancel must have a bounded wait');
    assert.equal(result.stopped, false);
    assert.equal(result.status, 'unknown');
    assert.equal(killCount, 1);
    assert.equal(disposeCount, 1);
  } finally {
    resolveWait?.({ exitCode: null, timedOut: false });
  }
});
