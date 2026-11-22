import { describe, expect, it, vi } from 'vitest';
import { createExecutionPlatformPreflightService } from '../src/host/execution-platform-preflight.mjs';
import { executionPermissionScopeSignature, prepareExecutionPermissionScope } from '../src/shared/execution-permissions.mjs';
import { OS_RUNNER_ID, OS_RUNNER_POLICY_SIGNATURE } from '../src/shared/os-execution-evidence.mjs';
import { LOCAL_TEXT_EXECUTION_SCOPE, LOCAL_TEXT_RUNNER_ID } from '../src/preview/local-text-execution.mjs';
import { nativeTextCompletionDisclosure } from '../src/client/actions.mjs';
import os from 'node:os';
import path from 'node:path';

const handoffId = 'preflight-task';
const expiresAt = Date.now() + 60_000;
const scope = prepareExecutionPermissionScope({ handoffId, tools: ['project_files', 'terminal', 'public_network'],
  terminalCommands: [['git', 'status']], directories: ['workspace'], domains: ['docs.example.org'], sideEffects: ['write_project_files'] });
const proof = {
  mode: 'trusted-scope-proof', handoffId, permissionRequestId: 'permission-1', scopeSignature: executionPermissionScopeSignature(scope),
  authorizationRef: 'auth-ref', runnerId: 'native-runner-v1', expiresAt, scope, authorizationVerified: true, isolationApplied: true,
};

function fixture({ permissions = [{ id: 'permission-1', handoffId, status: 'recorded_unverified', tools: proof.scope.tools,
  terminalCommands: proof.scope.terminalCommands, directories: proof.scope.directories, domains: proof.scope.domains, sideEffects: proof.scope.sideEffects }],
  scopeProof = proof, scopeInspector = undefined, platformEvidence = null, hostPlatform = 'win32', runner = { create: vi.fn(), prompt: vi.fn() }, runnerId = proof.runnerId,
  nativeAuthorization = { current: false, status: 'not-authorized' }, nativeReadiness = null,
  nativeGrant, sessionChoice, matchNativeSessionSettings, snapshot, architecture = 'x64', execution = { status: 'pending' }, osReceipt } = {}) {
  const store = {
    getHandoff: (id) => id === handoffId ? { id, agentId: 'agent-synthetic', goal: '合成预检任务', snapshot, execution } : null,
    inspectOsExecutionLocalReceipt: vi.fn(() => osReceipt),
    listExecutionPermissionRequests: () => permissions,
    getNativeTextAuthorizationPreflight: () => nativeAuthorization,
    getNativeTextAuthorization: () => nativeGrant,
    getManagedSessionExecutionChoice: () => sessionChoice,
    assertExecutionIsolation: vi.fn(() => { throw new Error('preflight-must-not-issue-proof'); }),
  };
  const inspectTrustedExecutionScope = scopeInspector === undefined ? vi.fn(async () => scopeProof) : scopeInspector;
  const resolveTrustedPlatformEvidence = platformEvidence === null ? null : vi.fn(async () => ({
    kind: 'native_os_isolation', enforcementLayer: 'operating_system', hostPlatform,
    runnerId: proof.runnerId, permissionRequestId: proof.permissionRequestId, scopeSignature: proof.scopeSignature,
    authorizationRef: proof.authorizationRef, expiresAt, backendId: 'synthetic-os-backend', backendVersion: '2.1',
    minimumVersion: '2.0', minimumVersionVerified: true, componentState: 'available',
    capabilities: ['project_files', 'terminal', 'network'], evidenceRef: 'fixture:os-backend-proof', ...platformEvidence,
  }));
  const service = createExecutionPlatformPreflightService({
    store,
    scopedRunners: { [runnerId]: runner },
    getHostPlatform: () => hostPlatform,
    getHostArchitecture: () => architecture,
    getNativeExecutionReadiness: () => nativeReadiness,
    matchNativeSessionSettings,
    inspectTrustedExecutionScope,
    resolveTrustedPlatformEvidence,
  });
  return { service, store, inspectTrustedExecutionScope, runner };
}

describe('execution platform preflight', () => {
  it('reads task receipt metadata for the execution identity without implying platform compatibility', async () => {
    const execution = { status: 'interrupted', requestId: 'request-1', sessionId: 'session-1' };
    const osReceipt = { handoffId, requestId: execution.requestId, sessionId: execution.sessionId, status: 'cancelled', receiptId: 'receipt-1' };
    const { service, store, runner } = fixture({ execution, osReceipt, permissions: [], hostPlatform: 'darwin', architecture: 'arm64' });
    expect(await service.getPlatformExecutionPreflight({ handoffId })).toMatchObject({
      hostOs: { platform: 'darwin', architecture: 'arm64', compatibility: 'unverified' },
      currentIsolationBackend: { platform: 'win32', architecture: 'x64', matchesHost: false }, osExecutionReceipt: osReceipt,
    });
    expect(store.inspectOsExecutionLocalReceipt).toHaveBeenCalledWith(handoffId, 'request-1', 'session-1');
    expect(runner.create).not.toHaveBeenCalled();
    expect(runner.prompt).not.toHaveBeenCalled();
  });

  it('omits a previously available receipt if the execution source changes during the preflight', async () => {
    const execution = { status: 'interrupted', requestId: 'request-1', sessionId: 'session-1' };
    const osReceipt = { handoffId, requestId: execution.requestId, sessionId: execution.sessionId, status: 'cancelled', receiptId: 'receipt-1' };
    let finishScopeCheck;
    const scopeInspector = vi.fn(() => new Promise(resolve => { finishScopeCheck = resolve; }));
    const { service, store } = fixture({ execution, osReceipt, scopeInspector });
    const result = service.getPlatformExecutionPreflight({ handoffId });
    expect(scopeInspector).toHaveBeenCalledOnce();
    store.inspectOsExecutionLocalReceipt.mockReturnValue(null);
    finishScopeCheck(null);
    expect(await result).not.toHaveProperty('osExecutionReceipt');
  });

  it('keeps basic plugin features available without an isolation component when no restricted scope was requested', async () => {
    const { service, store, inspectTrustedExecutionScope } = fixture({ permissions: [], platformEvidence: null });
    await expect(service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      status: 'available', basePluginFeatures: 'available', hostOs: { platform: 'win32', status: 'recognized', compatibility: 'unverified' },
      taskScope: { status: 'not-requested', requiredCapabilities: [] },
    });
    expect(store.assertExecutionIsolation).not.toHaveBeenCalled();
    expect(inspectTrustedExecutionScope).not.toHaveBeenCalled();
  });

  it('recognizes only the exact existing local-text runner scope as not requiring OS isolation', async () => {
    const localScope = prepareExecutionPermissionScope({ handoffId, ...LOCAL_TEXT_EXECUTION_SCOPE });
    const localProof = { ...proof, runnerId: LOCAL_TEXT_RUNNER_ID, scope: localScope, scopeSignature: executionPermissionScopeSignature(localScope) };
    const { service, inspectTrustedExecutionScope, runner } = fixture({
      permissions: [{ id: 'permission-1', handoffId, status: 'recorded_unverified', ...LOCAL_TEXT_EXECUTION_SCOPE }],
      scopeProof: localProof, runnerId: LOCAL_TEXT_RUNNER_ID, platformEvidence: null,
    });
    await expect(service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      status: 'available', taskScope: { status: 'not-required-for-local-text', requiredCapabilities: [], runnerId: LOCAL_TEXT_RUNNER_ID }, modelAuthorization: 'separate',
      additionalActions: { approval: 'approved', isolation: 'application-constrained' },
    });
    expect(inspectTrustedExecutionScope).toHaveBeenCalledOnce();
    expect(runner.create).not.toHaveBeenCalled();
    expect(runner.prompt).not.toHaveBeenCalled();
  });

  it('validates the complete OS environment digest only for prepared OS proofs and keeps dispatch blocked', async () => {
    const osScope = prepareExecutionPermissionScope({ handoffId, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, 'C:\\synthetic\\fixed.mjs']], directories: ['workspace'], domains: [], sideEffects: ['read_only'] });
    const osProof = { mode: 'os-prepared-proof', handoffId, permissionRequestId: 'permission-os',
      runnerId: OS_RUNNER_ID, grantId: 'grant-os', scope: osScope, scopeSignature: executionPermissionScopeSignature(osScope),
      planDigest: 'a'.repeat(64), policySignature: OS_RUNNER_POLICY_SIGNATURE, hostPlatform: 'win32',
      hostOsVersion: os.version(), supportedOsVersion: os.version(), projectRoot: path.resolve(process.cwd()),
      authorizationRef: 'owner-grant:grant-os', expiresAt: Date.now() + 60_000,
      authorizationVerified: true, preparedEnforcementPlan: true, isolationApplied: false };
    const evidence = { kind: 'environment_capability_readiness', enforcementLayer: 'host_validation_record+request_probe', status: 'host_validated',
      hostPlatform: 'win32', hostOsVersion: os.version(), hostOsRelease: os.release(), supportedOsVersion: os.version(),
      runnerId: OS_RUNNER_ID, handoffId, grantId: 'grant-os', permissionRequestId: 'permission-os',
      scopeSignature: osProof.scopeSignature, planDigest: osProof.planDigest, policySignature: OS_RUNNER_POLICY_SIGNATURE,
      authorizationRef: osProof.authorizationRef, expiresAt: osProof.expiresAt, receiptExpiresAt: osProof.expiresAt - 1_000,
      backendId: 'mxc-processcontainer', backendVersion: '1.0.1:base-container', sdkVersion: '1.0.1',
      nativeBinarySha256: 'a'.repeat(64), minimumOsVersion: 'unknown', minimumVersion: 'unknown',
      minimumVersionVerified: false, tier: 'base-container',
      needsDaclAugmentation: false, componentState: 'available', capabilities: ['project_files', 'terminal', 'network'],
      evidenceRef: 'fixture:environment', hostValidationScope: 'current-host-fixed-policy', hostValidationRecordId: 'fixture-record',
      hostFingerprint: 'b'.repeat(64), hostValidationEvidenceSha256: 'c'.repeat(64), hostValidationExpiresAt: osProof.expiresAt + 10_000,
      sdkTreeSha256: 'd'.repeat(64), koffiTreeSha256: 'e'.repeat(64), semverTreeSha256: 'f'.repeat(64),
      koffiNativeTreeSha256: '1'.repeat(64), wireRequestSha256: '2'.repeat(64), probeWarnings: [] };
    const { captureOsExecutionEvidence } = await import('../src/shared/os-execution-evidence.mjs');
    osProof.environmentEvidenceDigest = captureOsExecutionEvidence(osProof, evidence,
      { hostPlatform: 'win32', hostOsVersion: os.version() }).digest;
    const ownerRunner = { runnerId: OS_RUNNER_ID, create: vi.fn(), prompt: vi.fn() };
    const permissions = [{ id: 'permission-os', handoffId, status: 'recorded_unverified', tools: osScope.tools,
      terminalCommands: osScope.terminalCommands, directories: osScope.directories, domains: osScope.domains, sideEffects: osScope.sideEffects }];
    const valid = fixture({ permissions, scopeProof: osProof, runner: ownerRunner, runnerId: OS_RUNNER_ID, platformEvidence: evidence });
    const prepared = await valid.service.getPlatformExecutionPreflight({ handoffId });
    expect(prepared).toMatchObject({ status: 'available',
      isolation: { status: 'unknown', environmentReadiness: 'verified', environmentCapabilities: ['project_files', 'terminal', 'network'],
        cancellation: 'host-validation-record' }, taskScope: { status: 'ready',
        authorizationRef: osProof.authorizationRef, authorizationExpiresAt: osProof.expiresAt } });
    expect(ownerRunner.create).not.toHaveBeenCalled();
    expect(ownerRunner.prompt).not.toHaveBeenCalled();

    const forgedProof = { ...osProof, environmentEvidenceDigest: 'b'.repeat(64) };
    const forged = fixture({ permissions, scopeProof: forgedProof, runner: ownerRunner, runnerId: OS_RUNNER_ID, platformEvidence: evidence });
    await expect(forged.service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      status: 'unsupported', reason: 'host-os-validation-required', isolation: { status: 'unknown', environmentReadiness: 'unknown' },
    });
    expect((await forged.service.getPlatformExecutionPreflight({ handoffId })).isolation).not.toHaveProperty('environmentCapabilities');
    expect(ownerRunner.prompt).not.toHaveBeenCalled();
  });

  it('maps a trusted scoped permission to project, terminal, and network requirements and verifies matching OS evidence', async () => {
    const { service, store, inspectTrustedExecutionScope } = fixture({ platformEvidence: {} });
    const result = await service.getPlatformExecutionPreflight({ handoffId });
    expect(result).toMatchObject({
      status: 'available', taskScope: { status: 'verified', requiredCapabilities: ['project_files', 'terminal', 'network'], permissionRequestId: 'permission-1', runnerId: proof.runnerId,
        authorizationRef: proof.authorizationRef, authorizationExpiresAt: proof.expiresAt },
      isolation: { status: 'verified', backendId: 'synthetic-os-backend', backendVersion: '2.1', minimumVersion: '2.0', evidenceRef: 'fixture:os-backend-proof' },
      additionalActions: { approval: 'approved', isolation: 'verified' },
    });
    expect(store.assertExecutionIsolation).not.toHaveBeenCalled();
    expect(inspectTrustedExecutionScope).toHaveBeenCalledOnce();
  });

  it('reports the host OS but leaves restricted work unsupported when no trusted OS backend adapter exists', async () => {
    const { service } = fixture({ platformEvidence: null });
    await expect(service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      status: 'unsupported', basePluginFeatures: 'available', hostOs: { platform: 'win32', compatibility: 'unverified' },
      taskScope: { status: 'unsupported' }, isolation: { status: 'unknown', backendVersion: 'unknown' }, reason: 'os-isolation-backend-unverified',
    });
  });

  it('separates a current Native app route from an unapproved extra scope when OS inspection is unavailable', async () => {
    const { service } = fixture({ nativeAuthorization: { current: true, status: 'active' },
      nativeReadiness: { ready: true }, scopeInspector: null });
    await expect(service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      status: 'available',
      appRoute: { authorization: 'authorized', binding: 'current', readiness: 'ready', isolation: 'application-constrained' },
      additionalActions: { status: 'unsupported', approval: 'needs_approval', isolation: 'required' },
      taskScope: { status: 'unsupported', requiredCapabilities: expect.arrayContaining(['terminal']) },
    });
  });

  it('shows only the current Native file preset and keeps a reviewer read-only even on a write preset', async () => {
    const nativeGrant = { authorizationId: 'native-synthetic', allowDshFileTools: true, goalWorkflowStage: { role: 'reviewer', fileTools: {} } };
    const nativeSessionSettings = { nativeAuthorizationId: nativeGrant.authorizationId, workspaceCanonicalPath: path.resolve('synthetic-workspace'),
      presetSpec: { sandbox: 'workspace-write' } };
    const current = { permissions: [], nativeAuthorization: { current: true, status: 'active' }, nativeGrant,
      sessionChoice: { handoffId, employeeId: 'agent-synthetic', nativeAuthorizationId: nativeGrant.authorizationId,
        nativeSessionSettings }, matchNativeSessionSettings: vi.fn(() => true) };
    await expect(fixture(current).service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      appRoute: { fileTools: { status: 'workspace-selection-matched', operations: ['read'], enforcement: 'application-constrained' } },
      taskScope: { status: 'not-requested' },
    });
    await expect(fixture({ ...current, matchNativeSessionSettings: () => false }).service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      appRoute: { fileTools: { status: 'workspace-binding-changed', operations: [] } },
    });
    await expect(fixture({ ...current, snapshot: { purpose: 'query' } }).service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      appRoute: { fileTools: { status: 'unavailable-for-task', operations: [] } },
    });
  });

  it('discloses that completed Native text with pending actions still needs review', () => {
    const handoff = { id: handoffId, execution: { status: 'completed' } };
    expect(nativeTextCompletionDisclosure(handoff,
      [{ handoffId, status: 'revoked' }], [{ handoffId, status: 'recorded_unverified' }]))
      .toBe('仅文本运行完成；其他动作仍需单独核验，目标待复核');
    expect(nativeTextCompletionDisclosure(handoff, [], [{ handoffId, status: 'recorded_unverified' }])).toBeNull();
    expect(nativeTextCompletionDisclosure(handoff, [{ handoffId, status: 'active' }], [])).toBeNull();
  });

  it('approves only the permission row selected by trusted OS proof', async () => {
    const secondPermission = { id: 'permission-2', handoffId, status: 'recorded_unverified', tools: proof.scope.tools,
      terminalCommands: proof.scope.terminalCommands, directories: ['another-workspace'], domains: proof.scope.domains,
      sideEffects: proof.scope.sideEffects };
    const { service } = fixture({ permissions: [
      { id: 'permission-1', handoffId, status: 'recorded_unverified', tools: proof.scope.tools,
        terminalCommands: proof.scope.terminalCommands, directories: proof.scope.directories, domains: proof.scope.domains, sideEffects: proof.scope.sideEffects },
      secondPermission,
    ], platformEvidence: {} });
    const result = await service.getPlatformExecutionPreflight({ handoffId });
    expect(result.additionalActions).toMatchObject({ approval: 'partially-approved', isolation: 'verified',
      approvedPermissionRequestId: 'permission-1', pendingPermissionRequestIds: ['permission-2'] });
  });

  it('keeps a prepared OS plan separate from applied evidence and retains other pending scopes', async () => {
    const osProof = { ...proof, mode: 'os-prepared-proof', runnerId: 'mxc-os-runner-v1',
      planDigest: 'a'.repeat(64),
      projectRoot: path.resolve('synthetic-project'), preparedEnforcementPlan: true, isolationApplied: false };
    const secondPermission = { id: 'permission-2', handoffId, status: 'recorded_unverified', tools: proof.scope.tools,
      terminalCommands: proof.scope.terminalCommands, directories: ['other-workspace'], domains: proof.scope.domains,
      sideEffects: proof.scope.sideEffects };
    const { service, runner } = fixture({ permissions: [
      { id: 'permission-1', handoffId, status: 'recorded_unverified', tools: proof.scope.tools,
        terminalCommands: proof.scope.terminalCommands, directories: proof.scope.directories, domains: proof.scope.domains, sideEffects: proof.scope.sideEffects },
      secondPermission,
    ], scopeProof: osProof, runnerId: osProof.runnerId,
    runner: { runnerId: osProof.runnerId, create: vi.fn(), prompt: vi.fn() },
    platformEvidence: { kind: 'environment_capability_readiness', status: 'readiness_only' } });
    const result = await service.getPlatformExecutionPreflight({ handoffId });
    expect(result).toMatchObject({ status: 'unsupported', reason: 'host-os-validation-required',
      taskScope: { status: 'prepared-unverified', planDigest: osProof.planDigest },
      isolation: { status: 'unknown', environmentReadiness: 'unknown' },
      additionalActions: { approval: 'partially-approved', approvedPermissionRequestId: 'permission-1', pendingPermissionRequestIds: ['permission-2'] } });
    expect(runner.create).not.toHaveBeenCalled();
    expect(runner.prompt).not.toHaveBeenCalled();
  });

  it('does not accept a synthetic or missing trusted execution proof', async () => {
    const synthetic = fixture({ scopeProof: { ...proof, mode: 'synthetic' }, platformEvidence: {} }).service;
    await expect(synthetic.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'blocked', reason: 'trusted-execution-proof-required' });
    const unavailable = fixture({ scopeProof: null, platformEvidence: {} }).service;
    await expect(unavailable.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'blocked', reason: 'trusted-execution-proof-required' });
  });

  it('does not treat an application guard as OS isolation evidence', async () => {
    const service = fixture({ platformEvidence: { enforcementLayer: 'application' } }).service;
    await expect(service.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'blocked', reason: 'os-isolation-evidence-mismatch' });
  });

  it('keeps missing components and unchecked minimum versions unknown and non-executable', async () => {
    const missing = fixture({ platformEvidence: { componentState: 'missing' } }).service;
    await expect(missing.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'blocked', isolation: { status: 'unknown', backendVersion: '2.1' }, reason: 'os-isolation-component-missing' });
    const unknownVersion = fixture({ platformEvidence: { minimumVersionVerified: false, backendVersion: null } }).service;
    await expect(unknownVersion.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'unsupported', isolation: { status: 'unknown', backendVersion: 'unknown', minimumVersion: '2.0' }, reason: 'os-isolation-minimum-version-unknown' });
  });

  it('blocks proof mismatches, absent runner implementations, and missing required capabilities', async () => {
    const mismatch = fixture({ platformEvidence: { scopeSignature: 'another-scope' } }).service;
    await expect(mismatch.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'blocked', reason: 'os-isolation-evidence-mismatch' });
    const noRunner = fixture({ platformEvidence: {}, runner: null }).service;
    await expect(noRunner.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'blocked', reason: 'scoped-runner-unavailable' });
    const missingCapability = fixture({ platformEvidence: { capabilities: ['project_files'] } }).service;
    await expect(missingCapability.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({ status: 'blocked', reason: 'os-isolation-capability-missing', missingCapabilities: ['terminal', 'network'] });
  });

  it('does not silently downgrade unknown permission tools or unsupported host operating systems', async () => {
    const unknownScope = prepareExecutionPermissionScope({ handoffId, tools: ['other'], directories: ['workspace'], domains: [], sideEffects: ['read_only'], terminalCommands: [] });
    const otherScope = { ...proof, scope: unknownScope, scopeSignature: executionPermissionScopeSignature(unknownScope) };
    const unknownPermission = [{ id: 'permission-1', handoffId, status: 'recorded_unverified', ...unknownScope }];
    await expect(fixture({ permissions: unknownPermission, scopeProof: otherScope, platformEvidence: {} }).service.getPlatformExecutionPreflight({ handoffId }))
      .resolves.toMatchObject({ status: 'unsupported', reason: 'permission-tool-capability-unknown' });
    const unsupportedOs = fixture({ hostPlatform: 'plan9', platformEvidence: {} }).service;
    await expect(unsupportedOs.getPlatformExecutionPreflight({ handoffId })).resolves.toMatchObject({
      status: 'unsupported', basePluginFeatures: 'available', hostOs: { platform: 'plan9', status: 'unsupported', compatibility: 'unverified' }, reason: 'host-os-unsupported',
    });
  });

  it('returns a minimal blocked result for missing handoffs and invalid task identifiers', async () => {
    const service = fixture().service;
    await expect(service.getPlatformExecutionPreflight({ handoffId: 'missing' })).resolves.toMatchObject({ status: 'blocked', reason: 'handoff-not-found' });
    await expect(service.getPlatformExecutionPreflight({ handoffId: ' '.repeat(2) })).resolves.toMatchObject({ status: 'blocked', reason: 'handoff-id-invalid' });
  });
});
