import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createOsIsolationRunner, OS_RUNNER_ID, OS_RUNNER_POLICY_SIGNATURE, resolveOsExecutionPlan, resolveOwnerGrantedProjectRoot } from '../src/host/os-isolation-runner.mjs';
import { createMxcFixedContractProvider } from '../src/host/mxc-fixed-contract-provider.mjs';
import { prepareExecutionPermissionScope } from '../src/shared/execution-permissions.mjs';
import { stageRoots } from './support/mxc-fixed-provider-fixture.mjs';

const stores = [];
const temporary = [];

function fixture() {
  const stateDir = fs.mkdtempSync(path.join(process.cwd(), '.os-execution-store-'));
  const projectRoot = fs.mkdtempSync(path.join(process.cwd(), '.os-execution-project-'));
  temporary.push(stateDir, projectRoot);
  fs.mkdirSync(path.join(projectRoot, 'work'));
  const script = path.join(projectRoot, 'work', 'fixed.mjs');
  fs.writeFileSync(script, 'console.log("synthetic");\n');
  const store = new WorkbenchStore(stateDir, { osExecutionPlanResolver: (scope, root) => resolveOsExecutionPlan(scope, { projectRoot: root, hostPlatform: 'win32' }) });
  stores.push(store);
  return { store, stateDir, projectRoot, script };
}

async function createHandoff(store) {
  const card = store.saveCard({ title: '合成OS权限卡片', projectName: '合成OS测试', description: '不包含业务数据' });
  const agent = await store.createAgent({ name: '合成OS执行员', description: '仅用于OS runner集成测试', projectName: '合成OS测试' });
  return store.createHandoff({ requestId: randomUUID(), goal: '运行固定合成脚本', cardId: card.id, agentId: agent.id });
}

function issueNativeGrant(store, handoff) {
  const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: 'synthetic-provider', model: 'synthetic-model' });
  return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
    provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null },
    expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: preview.snapshotDigest,
    instructionsDigest: preview.instructionsDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 1,
    allowArchiveExcerpts: false, archiveBindingId: null, archiveScopeDigest: null });
}

function syntheticEnvironment(store, handoff, permission) {
  const current = store.getExecutionPermissionGrant(handoff.id, permission.id);
  return { kind: 'native_os_isolation', enforcementLayer: 'operating_system', status: 'verified',
    hostPlatform: 'win32', hostOsVersion: os.version(), hostOsRelease: os.release(), supportedOsVersion: os.version(),
    runnerId: OS_RUNNER_ID, handoffId: handoff.id, grantId: current.grantId, permissionRequestId: permission.id,
    scopeSignature: current.scopeSignature, planDigest: current.planDigest, policySignature: OS_RUNNER_POLICY_SIGNATURE,
    authorizationRef: `owner-grant:${current.grantId}`, expiresAt: current.expiresAt, receiptExpiresAt: current.expiresAt,
    backendId: 'mxc-processcontainer', backendVersion: '1.0.1:base-container', sdkVersion: '1.0.1',
    nativeBinarySha256: createHash('sha256').update('test-only').digest('hex'), tier: 'base-container',
    needsDaclAugmentation: false, minimumOsVersion: 'test-only:known-minimum', minimumVersion: 'test-only:sdk-minimum',
    minimumVersionVerified: true, minimumVersionEvidenceRef: 'test-only-fixture-version-receipt',
    componentState: 'available', capabilities: ['project_files', 'terminal', 'network'], evidenceRef: 'test-only:environment-evidence' };
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  const allowedRoot = `${path.resolve(process.cwd())}${path.sep}`;
  for (const directory of temporary.splice(0)) {
    const resolved = path.resolve(directory);
    if (resolved.startsWith(allowedRoot)) fs.rmSync(resolved, { recursive: true, force: true });
  }
});

describe('OS execution Owner approval and Executor path', () => {
  it('leaves a one-shot OS grant unclaimed when the real provider has no Host validation record', async () => {
    const { store, stateDir, projectRoot, script } = fixture();
    const handoff = await createHandoff(store);
    const scope = prepareExecutionPermissionScope({ handoffId: handoff.id, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
    const permission = store.createExecutionPermissionRequest(scope);
    const preview = store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id,
      permissionRequestId: permission.id, projectRoot });
    fs.writeFileSync(script, 'console.log("changed after preview");\n');
    expect(() => store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permission.id,
      projectRoot, expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 15 * 60_000, confirmed: true }))
      .toThrow('execution-permission-approval-preview-stale');
    fs.writeFileSync(script, 'console.log("synthetic");\n');
    const expiresAt = Date.now() + 15 * 60_000;
    const grant = store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permission.id,
      projectRoot, expectedPreviewDigest: preview.previewDigest, expiresAt, confirmed: true });
    const ownerPlanWithoutReceipt = store.getOsExecutionPreparedPlan(handoff.id);
    expect(ownerPlanWithoutReceipt).toMatchObject({ mode: 'os-prepared-proof', grantId: grant.grantId,
      preparedEnforcementPlan: true, isolationApplied: false });
    expect(ownerPlanWithoutReceipt.environmentEvidenceDigest).toBeUndefined();
    expect(store.listExecutionPermissionRequests().find((item) => item.id === permission.id).status).toBe('recorded_unverified');
    let prepared = store.getOsExecutionPreparedPlan(handoff.id);
    expect(prepared).toMatchObject({ mode: 'os-prepared-proof', grantId: grant.grantId,
      projectRoot, preparedEnforcementPlan: true, isolationApplied: false });
    fs.writeFileSync(script, 'console.log("changed after grant");\n');
    expect(store.getOsExecutionPreparedPlan(handoff.id)).toBeNull();
    fs.writeFileSync(script, 'console.log("synthetic");\n');
    const changedCommands = [[process.execPath, script, 'changed-argv']];
    store.db.prepare('UPDATE workbench_execution_permission_requests SET terminal_commands_json=? WHERE id=?')
      .run(JSON.stringify(changedCommands), permission.id);
    expect(store.getOsExecutionPreparedPlan(handoff.id)).toBeNull();
    store.db.prepare('UPDATE workbench_execution_permission_requests SET terminal_commands_json=? WHERE id=?')
      .run(JSON.stringify(scope.terminalCommands), permission.id);
    prepared = store.getOsExecutionPreparedPlan(handoff.id);
    expect(resolveOwnerGrantedProjectRoot(store, handoff.id, prepared)).toBe(projectRoot);
    expect(resolveOwnerGrantedProjectRoot(store, handoff.id, { ...prepared, grantId: 'client-forged' })).toBeNull();

    const providerCalls = { imports: 0 };
    const provider = createMxcFixedContractProvider({ runtimeDir: stateDir, stateDir,
      runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE,
      runtime: { platform: 'win32', arch: 'x64', version: '24.21.1' },
      getHostFacts: async () => ({ platform: 'win32', arch: 'x64', version: os.version(), release: os.release(),
        hostname: 'synthetic', username: 'synthetic', runtimePath: process.execPath, runtimeVersion: '24.21.1',
        runtimeBinarySha256: 'e'.repeat(64) }),
      resolvePackageRootForTest: async () => stageRoots(process.env.B03_MXC_STAGE_PACKAGE),
      importModule: async () => { providerCalls.imports += 1; throw new Error('must-not-import'); } });
    const runner = createOsIsolationRunner({ hostPlatform: 'win32', provider,
      resolveProjectRoot: async (handoffId, _directories, proof) => resolveOwnerGrantedProjectRoot(store, handoffId, proof),
      assertCurrentAuthorization: (context) => context?.phase === 'probe'
        ? store.getOsExecutionPreparedPlan(context.handoffId) : store.assertExecutionIsolation(context) });
    const executor = new HandoffExecutor({ store, sessionController: {}, scopedRunners: { [OS_RUNNER_ID]: runner }, cwd: projectRoot });
    await expect(executor.start(handoff.id)).rejects.toThrow('mxc-host-validation-record-unavailable');
    const consumed = store.getExecutionPermissionGrant(handoff.id, permission.id);
    expect(consumed.status).toBe('active');
    expect(consumed.requestId).toBeNull();
    expect(consumed.promptIntentAt).toBeNull();
    expect(providerCalls.imports).toBe(0);
    expect(store.getHandoff(handoff.id).execution.status).toBe('pending');
    await executor.dispose();
  });

  it('refuses to attach a separate OS grant to a currently Native-authorized handoff', async () => {
    const { store, projectRoot, script } = fixture();
    const handoff = await createHandoff(store);
    const scope = prepareExecutionPermissionScope({ handoffId: handoff.id, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
    const permission = store.createExecutionPermissionRequest(scope);
    store.getNativeTextAuthorizationPreflight = () => ({ current: true, status: 'active' });
    expect(() => store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id,
      permissionRequestId: permission.id, projectRoot })).toThrow('os-execution-on-native-authorized-handoff-unsupported');
    expect(store.listExecutionPermissionRequests().find((item) => item.id === permission.id).grant).toBeNull();
  });

  it('refuses expired grants and makes a revoked grant unavailable for prepared plans', async () => {
    const { store, projectRoot, script } = fixture();
    const handoff = await createHandoff(store);
    const scope = prepareExecutionPermissionScope({ handoffId: handoff.id, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
    const permission = store.createExecutionPermissionRequest(scope);
    const preview = store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id,
      permissionRequestId: permission.id, projectRoot });
    const grant = store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permission.id,
      projectRoot, expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 15 * 60_000, confirmed: true });
    store.getOsExecutionEnvironmentEvidence = () => syntheticEnvironment(store, handoff, permission);
    expect(store.getOsExecutionPreparedPlan(handoff.id)?.grantId).toBe(grant.grantId);
    store.db.prepare('UPDATE workbench_execution_permission_grants SET expires_at=? WHERE grant_id=?').run(Date.now() - 1, grant.grantId);
    expect(store.getOsExecutionPreparedPlan(handoff.id)).toBeNull();
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'claim', requestId: randomUUID(), sessionId: randomUUID() })).toThrow();
    const revocation = { handoffId: handoff.id, permissionRequestId: permission.id, grantId: grant.grantId, confirmed: true };
    const revoked = store.revokeExecutionPermissionGrant(revocation);
    expect(revoked.revoked).toBe(true);
    expect(store.revokeExecutionPermissionGrant(revocation)).toMatchObject({
      revoked: true, alreadyRevoked: true, grant: { grantId: grant.grantId, revokedAt: revoked.grant.revokedAt },
    });
    expect(store.getExecutionPermissionGrant(handoff.id, permission.id).status).toBe('revoked');
    expect(store.getOsExecutionPreparedPlan(handoff.id)).toBeNull();
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'claim', requestId: randomUUID(), sessionId: randomUUID() })).toThrow();
  });

  it('rejects unknown minimum OS and missing receipt TTL before consuming a grant or writing prompt intent', async () => {
    for (const invalid of [{ minimumOsVersion: 'unknown' }, { receiptExpiresAt: undefined }]) {
      const { store, projectRoot, script } = fixture();
      const handoff = await createHandoff(store);
      const scope = prepareExecutionPermissionScope({ handoffId: handoff.id, tools: ['project_files', 'terminal'],
        terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
      const permission = store.createExecutionPermissionRequest(scope);
      const preview = store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id,
        permissionRequestId: permission.id, projectRoot });
      const grant = store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permission.id,
        projectRoot, expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 15 * 60_000, confirmed: true });
      store.getOsExecutionEnvironmentEvidence = () => ({ kind: 'native_os_isolation', enforcementLayer: 'operating_system', status: 'verified',
        hostPlatform: 'win32', hostOsVersion: os.version(), hostOsRelease: os.release(), runnerId: OS_RUNNER_ID,
        handoffId: handoff.id, grantId: grant.grantId,
        permissionRequestId: permission.id, scopeSignature: grant.scopeSignature, planDigest: grant.planDigest,
        policySignature: OS_RUNNER_POLICY_SIGNATURE, authorizationRef: `owner-grant:${grant.grantId}`,
        expiresAt: grant.expiresAt, receiptExpiresAt: Date.now() + 60_000, backendId: 'mxc-processcontainer',
        backendVersion: '1.0.1:base-container', sdkVersion: '1.0.1', nativeBinarySha256: createHash('sha256').update('test-only').digest('hex'),
        tier: 'base-container', needsDaclAugmentation: false, minimumOsVersion: 'test-only:known-minimum',
        minimumVersion: 'test-only:sdk-minimum', minimumVersionVerified: true, supportedOsVersion: os.version(),
        minimumVersionEvidenceRef: 'test-only-fixture-version-receipt', componentState: 'available',
        capabilities: ['project_files', 'terminal', 'network'], evidenceRef: 'test-only:environment-evidence',
        ...invalid });
      for (const phase of ['queue', 'claim', 'create', 'prompt']) {
        expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase, requestId: randomUUID(), sessionId: randomUUID() }))
          .toThrow('execution-isolation-unverified');
      }
      const current = store.getExecutionPermissionGrant(handoff.id, permission.id);
      expect(current.status).toBe('active');
      expect(current.requestId).toBeNull();
      expect(current.promptIntentAt).toBeNull();
    }
  });

  it('keeps one explicit active OS grant per handoff until the Owner revokes it', async () => {
    const { store, projectRoot, script } = fixture();
    const handoff = await createHandoff(store);
    const scopeA = prepareExecutionPermissionScope({ handoffId: handoff.id, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
    const permissionA = store.createExecutionPermissionRequest(scopeA);
    const previewA = store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id,
      permissionRequestId: permissionA.id, projectRoot });
    const grantA = store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permissionA.id,
      projectRoot, expectedPreviewDigest: previewA.previewDigest, expiresAt: Date.now() + 15 * 60_000, confirmed: true });

    const secondScript = path.join(projectRoot, 'work', 'second.mjs');
    fs.writeFileSync(secondScript, 'console.log("second synthetic command");\n');
    const scopeB = prepareExecutionPermissionScope({ handoffId: handoff.id, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, secondScript]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
    const permissionB = store.createExecutionPermissionRequest(scopeB);
    const previewB = store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id,
      permissionRequestId: permissionB.id, projectRoot });
    expect(() => store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permissionB.id,
      projectRoot, expectedPreviewDigest: previewB.previewDigest, expiresAt: Date.now() + 15 * 60_000, confirmed: true }))
      .toThrow('execution-permission-handoff-grant-already-active');
    expect(store.getExecutionPermissionGrant(handoff.id, permissionA.id)).toMatchObject({ grantId: grantA.grantId, status: 'active' });
    expect(store.getExecutionPermissionGrant(handoff.id, permissionB.id)).toBeNull();

    expect(store.revokeExecutionPermissionGrant({ handoffId: handoff.id, permissionRequestId: permissionA.id,
      grantId: grantA.grantId, confirmed: true }).revoked).toBe(true);
    const grantB = store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permissionB.id,
      projectRoot, expectedPreviewDigest: previewB.previewDigest, expiresAt: Date.now() + 15 * 60_000, confirmed: true });
    expect(grantB).toMatchObject({ permissionRequestId: permissionB.id, status: 'active' });
    expect(store.getExecutionPermissionGrant(handoff.id, permissionA.id).status).toBe('revoked');
  });

  it('blocks queued or claimed mixed Native and OS history, while a revoked Native row allows the OS proof', async () => {
    const { store, stateDir, projectRoot, script } = fixture();
    const handoff = await createHandoff(store);
    ensureDefaultOrganization(store);
    const nativeProduct = await createDesktopProduct({ store, stateDir, resolveRuntimePackage: async () => ({}),
      getModelCatalog: async () => ({ default: { provider: 'synthetic-provider', model: 'synthetic-model' }, groups: [] }) });
    const native = issueNativeGrant(store, handoff);
    store.revokeNativeTextAuthorization(handoff.id, native.authorizationId);
    await nativeProduct.close();

    const scope = prepareExecutionPermissionScope({ handoffId: handoff.id, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
    const permission = store.createExecutionPermissionRequest(scope);
    const preview = store.getExecutionPermissionApprovalPreview({ handoffId: handoff.id,
      permissionRequestId: permission.id, projectRoot });
    const expiresAt = Date.now() + 60_000;
    const grant = store.approveExecutionPermissionRequest({ handoffId: handoff.id, permissionRequestId: permission.id,
      projectRoot, expectedPreviewDigest: preview.previewDigest, expiresAt, confirmed: true });
    store.getOsExecutionEnvironmentEvidence = () => ({ kind: 'environment_capability_readiness',
      enforcementLayer: 'host_validation_record+request_probe', status: 'host_validated', hostPlatform: 'win32',
      hostOsVersion: os.version(), hostOsRelease: os.release(), supportedOsVersion: os.version(), runnerId: OS_RUNNER_ID,
      handoffId: handoff.id, grantId: grant.grantId, permissionRequestId: permission.id,
      scopeSignature: grant.scopeSignature, planDigest: grant.planDigest, policySignature: OS_RUNNER_POLICY_SIGNATURE,
      authorizationRef: `owner-grant:${grant.grantId}`, expiresAt, receiptExpiresAt: expiresAt - 1_000,
      backendId: 'mxc-processcontainer', backendVersion: '1.0.1:base-container', sdkVersion: '1.0.1',
      nativeBinarySha256: createHash('sha256').update('synthetic-native').digest('hex'),
      minimumOsVersion: 'unknown', minimumVersion: 'unknown', minimumVersionVerified: false,
      tier: 'base-container', needsDaclAugmentation: false, componentState: 'available',
      capabilities: ['project_files', 'terminal', 'network'], evidenceRef: 'synthetic:revoked-native-os-proof',
      hostValidationScope: 'current-host-fixed-policy', hostValidationRecordId: 'synthetic-record',
      hostFingerprint: 'a'.repeat(64), hostValidationEvidenceSha256: 'b'.repeat(64), hostValidationExpiresAt: expiresAt,
      wireRequestSha256: 'c'.repeat(64), probeWarnings: [], sdkTreeSha256: 'd'.repeat(64),
      koffiTreeSha256: 'e'.repeat(64), semverTreeSha256: 'f'.repeat(64), koffiNativeTreeSha256: '1'.repeat(64) });

    expect(store.getOsExecutionPreparedPlan(handoff.id)).toMatchObject({ mode: 'os-prepared-proof', grantId: grant.grantId });
    store.queueHandoffExecution(handoff.id);
    expect(store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'claim', requestId: randomUUID(), sessionId: randomUUID() }))
      .toMatchObject({ mode: 'os-prepared-proof', grantId: grant.grantId });

    store.db.prepare('UPDATE workbench_native_text_authorizations SET revoked_at=NULL,expires_at=? WHERE authorization_id=?')
      .run(Date.now() + 60_000, native.authorizationId);
    expect(store.getNativeTextAuthorizationPreflight(handoff.id).current).toBe(true);
    for (const phase of ['queue', 'claim']) {
      expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase, requestId: randomUUID(), sessionId: randomUUID() }))
        .toThrow('os-execution-native-authorization-conflict');
    }
    expect(store.claimNextQueuedExecution(randomUUID(), randomUUID(), handoff.id)).toBeNull();
    const blocked = store.getHandoff(handoff.id);
    expect(store.db.prepare('SELECT execution_status FROM workbench_handoffs WHERE id=?').get(handoff.id).execution_status).toBe('pending');
    expect(blocked.execution.status).toBe('queued_paused');
    expect(blocked.execution.queue.state).toBe('queued_paused');
  });

  it('requires an Owner principal and rejects client-supplied approval fields', async () => {
    const { store, stateDir } = fixture();
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO agents (id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at)
      VALUES (?,?,?,NULL,NULL,NULL,?,'enabled',?,?)`).run('dsh-workbench-default-org-v1-ceo', '合成负责人', '测试负责人', '默认组织负责人', now, now);
    const product = await createDesktopProduct({ store, stateDir, resolveRuntimePackage: async () => ({}), getModelCatalog: async () => [] });
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const payload = { method: 'approveExecutionPermissionRequest', args: [{ handoffId: 'h', permissionRequestId: 'p', selectionId: 's',
      expectedPreviewDigest: 'd', expiresAt: Date.now() + 60_000, confirmed: true, approved: true }] };
    const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    await expect(guest.invokeProductAction(payload)).rejects.toThrow('owner-required');
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    await expect(owner.invokeProductAction(payload)).rejects.toThrow('invalid-execution-permission-approval');
    await product.close();
  });
});
