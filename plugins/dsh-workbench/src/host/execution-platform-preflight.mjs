import { executionPermissionScopeSignature, prepareExecutionPermissionScope } from '../shared/execution-permissions.mjs';
import { LOCAL_TEXT_EXECUTION_SCOPE, LOCAL_TEXT_RUNNER_ID } from '../preview/local-text-execution.mjs';
import path from 'node:path';
import os from 'node:os';
import { captureOsExecutionEvidence } from '../shared/os-execution-evidence.mjs';

const PLATFORM_STATUS = new Set(['win32', 'darwin', 'linux']);
const CAPABILITY_NAMES = ['project_files', 'terminal', 'network'];

function requiredCapabilities(scope) {
  const tools = new Set(scope.tools ?? []);
  const effects = new Set(scope.sideEffects ?? []);
  return CAPABILITY_NAMES.filter((capability) => {
    if (capability === 'project_files') return tools.has('project_files') || tools.has('terminal') || effects.has('write_project_files');
    if (capability === 'terminal') return tools.has('terminal');
    return tools.has('terminal') || tools.has('browser') || tools.has('public_network')
      || ['contact_external_service', 'publish_or_send', 'purchase_or_payment'].some((effect) => effects.has(effect));
  });
}

function evidenceMatches(evidence, hostPlatform, proof) {
  return evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    && evidence.kind === 'native_os_isolation'
    && evidence.enforcementLayer === 'operating_system'
    && evidence.hostPlatform === hostPlatform
    && evidence.runnerId === proof.runnerId
    && evidence.permissionRequestId === proof.permissionRequestId
    && evidence.scopeSignature === proof.scopeSignature
    && evidence.authorizationRef === proof.authorizationRef
    && Number.isSafeInteger(evidence.expiresAt) && evidence.expiresAt === proof.expiresAt
    && Array.isArray(evidence.capabilities)
    && evidence.capabilities.every((item) => CAPABILITY_NAMES.includes(item))
    && typeof evidence.backendId === 'string' && evidence.backendId.trim().length > 0
    && typeof evidence.evidenceRef === 'string' && evidence.evidenceRef.trim().length > 0
    && typeof evidence.minimumVersion === 'string' && evidence.minimumVersion.trim().length > 0
    && ['available', 'missing', 'unknown'].includes(evidence.componentState);
}

function describeNativeFileScope(store, handoff, authorization, matchSessionSettings) {
  const state = (status, operations = []) => ({ status, operations, enforcement: 'application-constrained' });
  if (handoff.snapshot?.purpose === 'query' || handoff.snapshot?.temporaryAssignment) return state('unavailable-for-task');
  if (!authorization.current) return state('native-authorization-required');
  try {
    const grant = store.getNativeTextAuthorization?.(handoff.id);
    if (!grant) return state('unverified');
    if (grant.allowDshFileTools !== true) return state('file-authorization-required');
    const stage = grant.goalWorkflowStage;
    if (stage && (!stage.fileTools || !['executor', 'reviewer'].includes(stage.role))) return state('unavailable-for-task');
    const choice = store.getManagedSessionExecutionChoice?.(handoff.id);
    if (choice?.nativeSessionSettingsInvalid) return state('workspace-binding-changed');
    const settings = choice?.nativeSessionSettings;
    if (!settings) return state('workspace-selection-required');
    if (choice.handoffId !== handoff.id || choice.employeeId !== handoff.agentId
      || choice.nativeAuthorizationId !== grant.authorizationId || settings.nativeAuthorizationId !== grant.authorizationId
      || typeof settings.workspaceCanonicalPath !== 'string' || !settings.workspaceCanonicalPath) return state('workspace-binding-changed');
    const sandbox = settings.presetSpec?.sandbox;
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) return state('workspace-binding-changed');
    const operations = sandbox === 'read-only' || stage?.role === 'reviewer' ? ['read'] : ['read', 'write', 'edit'];
    if (typeof matchSessionSettings !== 'function') return state('workspace-binding-recorded', operations);
    return matchSessionSettings(settings) === true ? state('workspace-selection-matched', operations) : state('workspace-binding-changed');
  } catch { return state('unverified'); }
}

export function createExecutionPlatformPreflightService({
  store,
  scopedRunners = Object.create(null),
  getHostPlatform = () => process.platform,
  getHostArchitecture = () => process.arch,
  getNativeExecutionReadiness = () => null,
  getNativeTextAuthorizationPreflight = null,
  matchNativeSessionSettings = null,
  inspectTrustedExecutionScope = null,
  resolveTrustedPlatformEvidence = null,
} = {}) {
  if (typeof store?.getHandoff !== 'function' || typeof store?.listExecutionPermissionRequests !== 'function'
    || typeof getHostPlatform !== 'function' || typeof getHostArchitecture !== 'function'
    || !scopedRunners || typeof scopedRunners !== 'object' || Array.isArray(scopedRunners)) {
    throw new Error('execution-platform-preflight-dependencies-invalid');
  }

  return Object.freeze({
    async getPlatformExecutionPreflight({ handoffId = null } = {}) {
      const platform = getHostPlatform();
      const architecture = getHostArchitecture();
      const osSupported = PLATFORM_STATUS.has(platform);
      const base = {
        handoffId,
        hostOs: { platform, architecture, status: osSupported ? 'recognized' : 'unsupported', compatibility: 'unverified' },
        basePluginFeatures: 'available',
        currentIsolationBackend: { platform: 'win32', architecture: 'x64', kind: 'mxc-candidate',
          matchesHost: platform === 'win32' && architecture === 'x64' },
        status: osSupported ? 'available' : 'unsupported',
        taskScope: { status: 'not-evaluated', requiredCapabilities: [] },
      };
      if (handoffId === null) return base;
      if (typeof handoffId !== 'string' || !handoffId.trim() || handoffId.length > 120) {
        return { ...base, status: 'blocked', taskScope: { status: 'blocked', requiredCapabilities: [] }, reason: 'handoff-id-invalid' };
      }
      const handoff = store.getHandoff(handoffId);
      if (!handoff) return { ...base, status: 'blocked', taskScope: { status: 'blocked', requiredCapabilities: [] }, reason: 'handoff-not-found' };
      const permissionRequests = store.listExecutionPermissionRequests({ handoffId }).filter((item) => item.handoffId === handoffId);
      let nativeAuthorization = { current: false, status: 'not-authorized' };
      try {
        nativeAuthorization = typeof getNativeTextAuthorizationPreflight === 'function'
          ? await getNativeTextAuthorizationPreflight(handoffId)
          : store.getNativeTextAuthorizationPreflight?.(handoffId) ?? nativeAuthorization;
      } catch { nativeAuthorization = { current: false, status: 'changed' }; }
      let nativeReadiness = null;
      try { if (nativeAuthorization.current) nativeReadiness = getNativeExecutionReadiness(handoffId); } catch {}
      const appRoute = {
        authorization: nativeAuthorization.current ? 'authorized' : nativeAuthorization.status,
        readiness: !nativeAuthorization.current ? 'not-applicable'
          : nativeReadiness?.ready === true ? 'ready' : nativeReadiness?.ready === false ? 'not-ready' : 'unknown',
        binding: nativeAuthorization.current ? 'current' : nativeAuthorization.status === 'not-authorized' ? 'not-applicable' : 'changed',
        isolation: 'application-constrained',
        fileTools: describeNativeFileScope(store, handoff, nativeAuthorization, matchNativeSessionSettings),
      };
      const additionalActions = {
        approval: permissionRequests.length === 0 ? 'not-requested'
          : permissionRequests.every((item) => item.status === 'recorded_unverified') ? 'needs_approval' : 'review-required',
        isolation: permissionRequests.length === 0 ? 'not-requested' : 'required',
        approvedPermissionRequestId: null,
        pendingPermissionRequestIds: permissionRequests.map((item) => item.id),
      };
      const withOverallStatus = (result) => {
        // Recheck the original identity after any asynchronous capability checks.
        try {
          const osReceipt = store.inspectOsExecutionLocalReceipt?.(handoffId, handoff.execution?.requestId, handoff.execution?.sessionId);
          if (osReceipt) result.osExecutionReceipt = osReceipt;
        } catch { /* Receipt storage is observational. Keep the capability preflight available. */ }
        const appRouteReady = appRoute.authorization === 'authorized' && appRoute.readiness === 'ready';
        return { ...result, status: appRouteReady ? 'available' : result.status,
          additionalActions: { ...result.additionalActions, status: result.status } };
      };
      if (!permissionRequests.length) {
        return withOverallStatus({ ...base, appRoute, additionalActions, taskScope: { status: 'not-requested', requiredCapabilities: [] } });
      }
      const requestedCapabilities = [...new Set(permissionRequests.flatMap((item) => requiredCapabilities(item)))]
        .sort((a, b) => CAPABILITY_NAMES.indexOf(a) - CAPABILITY_NAMES.indexOf(b));
      const requestedUnknownTools = [...new Set(permissionRequests.flatMap((item) => (item.tools ?? [])
        .filter((tool) => !['project_files', 'terminal', 'browser', 'public_network'].includes(tool))))];

      if (typeof inspectTrustedExecutionScope !== 'function') {
        return withOverallStatus({ ...base, appRoute, additionalActions, status: 'unsupported', taskScope: { status: 'unsupported', requiredCapabilities: [...requestedCapabilities, ...requestedUnknownTools] }, reason: 'readonly-execution-scope-inspector-unavailable' });
      }
      let proof;
      try { proof = await inspectTrustedExecutionScope({ handoffId, handoff, permissionRequests }); }
      catch {
        return withOverallStatus({ ...base, appRoute, additionalActions, status: 'unsupported', taskScope: { status: 'unsupported', requiredCapabilities: [...requestedCapabilities, ...requestedUnknownTools] }, reason: 'execution-scope-proof-unavailable' });
      }
      const permission = permissionRequests.find((item) => item.id === proof?.permissionRequestId);
      let persistedScope;
      try {
        persistedScope = permission && prepareExecutionPermissionScope({ handoffId: permission.handoffId, tools: permission.tools,
          terminalCommands: permission.terminalCommands ?? [], directories: permission.directories, domains: permission.domains, sideEffects: permission.sideEffects });
      } catch {}
      if (proof?.mode === 'os-prepared-proof') {
        const runner = Object.hasOwn(scopedRunners, proof.runnerId) ? scopedRunners[proof.runnerId] : null;
        const validPreparedPlan = permission && proof.handoffId === handoffId
          && permission.status === 'recorded_unverified'
          && proof.runnerId === runner?.runnerId
          && proof.authorizationVerified === true && proof.preparedEnforcementPlan === true
          && proof.isolationApplied === false
          && proof.scopeSignature === executionPermissionScopeSignature(persistedScope ?? {})
          && JSON.stringify(proof.scope) === JSON.stringify(persistedScope)
          && Number.isSafeInteger(proof.expiresAt) && proof.expiresAt > Date.now()
          && typeof proof.planDigest === 'string' && /^[a-f0-9]{64}$/u.test(proof.planDigest)
          && typeof proof.projectRoot === 'string' && path.isAbsolute(proof.projectRoot);
        if (!validPreparedPlan) {
          return withOverallStatus({ ...base, appRoute, additionalActions: { ...additionalActions, isolation: 'blocked' },
            status: 'blocked', taskScope: { status: 'blocked', requiredCapabilities: requestedCapabilities }, reason: 'os-prepared-plan-invalid' });
        }
        let readiness = null;
        try { readiness = await resolveTrustedPlatformEvidence?.({ hostPlatform: platform, handoff, permission, proof, runner }); } catch {}
        let environmentEvidenceValid = false;
        if (readiness?.kind === 'environment_capability_readiness') {
          try {
            const identity = captureOsExecutionEvidence(proof, readiness,
              { hostPlatform: platform, hostOsVersion: os.version() });
            environmentEvidenceValid = identity.digest === proof.environmentEvidenceDigest;
            if (!environmentEvidenceValid) readiness = null;
          } catch { readiness = null; }
        }
        const otherPermissions = permissionRequests.filter((item) => item.id !== permission.id);
        return withOverallStatus({ ...base, appRoute,
          additionalActions: { approval: otherPermissions.length ? 'partially-approved' : 'approved', isolation: 'not-verified',
            approvedPermissionRequestId: permission.id, pendingPermissionRequestIds: otherPermissions.map((item) => item.id) },
          status: environmentEvidenceValid ? 'available' : 'unsupported', taskScope: { status: environmentEvidenceValid ? 'ready' : 'prepared-unverified', permissionRequestId: permission.id,
            scopeSignature: proof.scopeSignature, runnerId: proof.runnerId, authorizationRef: proof.authorizationRef,
            authorizationExpiresAt: proof.expiresAt, planDigest: proof.planDigest,
            requiredCapabilities: requestedCapabilities, boundCapabilities: requiredCapabilities(persistedScope) },
          isolation: { status: 'unknown', environmentReadiness: environmentEvidenceValid ? 'verified'
            : readiness?.kind === 'environment_capability_readiness' ? readiness.status : 'unknown',
            backendId: readiness?.backendId ?? 'unknown', backendVersion: readiness?.backendVersion ?? 'unknown',
            ...(environmentEvidenceValid ? { environmentCapabilities: [...readiness.capabilities],
              evidenceRef: readiness.evidenceRef, expiresAt: readiness.receiptExpiresAt,
              cancellation: 'host-validation-record' } : {}) },
          ...(environmentEvidenceValid ? {} : { reason: 'host-os-validation-required' }) });
      }
      if (!permission || proof?.mode !== 'trusted-scope-proof' || permission.status !== 'recorded_unverified'
        || proof.handoffId !== handoffId || proof.scopeSignature !== executionPermissionScopeSignature(persistedScope ?? {})
        || JSON.stringify(proof.scope) !== JSON.stringify(persistedScope)
        || proof.authorizationVerified !== true || proof.isolationApplied !== true
        || typeof proof.authorizationRef !== 'string' || !proof.authorizationRef.trim()
        || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= Date.now()) {
        return withOverallStatus({ ...base, appRoute, additionalActions, status: 'blocked', taskScope: { status: 'blocked', requiredCapabilities: [...requestedCapabilities, ...requestedUnknownTools] }, reason: 'trusted-execution-proof-required' });
      }
      const required = requiredCapabilities(proof.scope ?? {});
      const unknownTools = (proof.scope?.tools ?? []).filter((tool) => !['project_files', 'terminal', 'browser', 'public_network'].includes(tool));
      const taskScope = {
        status: 'not-evaluated',
        requiredCapabilities: [...required, ...unknownTools],
        permissionRequestId: permission.id,
        scopeSignature: proof.scopeSignature,
        runnerId: proof.runnerId,
        authorizationRef: proof.authorizationRef,
        authorizationExpiresAt: proof.expiresAt,
      };
      let localTextScope = null;
      try {
        localTextScope = prepareExecutionPermissionScope({ handoffId, ...LOCAL_TEXT_EXECUTION_SCOPE });
      } catch {}
      if (proof.runnerId === LOCAL_TEXT_RUNNER_ID && persistedScope
        && executionPermissionScopeSignature(persistedScope) === executionPermissionScopeSignature(localTextScope ?? {})
        && JSON.stringify(persistedScope) === JSON.stringify(localTextScope)
        && scopedRunners[LOCAL_TEXT_RUNNER_ID]?.create && scopedRunners[LOCAL_TEXT_RUNNER_ID]?.prompt) {
        const otherPermissions = permissionRequests.filter((item) => item.id !== permission.id);
        return withOverallStatus({ ...base, appRoute, additionalActions: { approval: otherPermissions.length ? 'partially-approved' : 'approved',
          isolation: 'application-constrained', approvedPermissionRequestId: permission.id,
          pendingPermissionRequestIds: otherPermissions.map((item) => item.id) },
          taskScope: { ...taskScope, status: 'not-required-for-local-text', requiredCapabilities: [] }, modelAuthorization: 'separate' });
      }
      if (!required.length && !unknownTools.length) return withOverallStatus({ ...base, appRoute, additionalActions, taskScope: { ...taskScope, status: 'not-required' } });
      if (!osSupported) return withOverallStatus({ ...base, appRoute, additionalActions, status: 'unsupported', taskScope: { ...taskScope, status: 'unsupported' }, reason: 'host-os-unsupported' });
      const runner = Object.hasOwn(scopedRunners, proof.runnerId) ? scopedRunners[proof.runnerId] : null;
      const otherPermissions = permissionRequests.filter((item) => item.id !== permission.id);
      const approvedActions = { approval: otherPermissions.length ? 'partially-approved' : 'approved', isolation: 'not-verified',
        approvedPermissionRequestId: permission.id, pendingPermissionRequestIds: otherPermissions.map((item) => item.id) };
      if (!runner || typeof runner.create !== 'function' || typeof runner.prompt !== 'function') {
        return withOverallStatus({ ...base, appRoute, additionalActions: approvedActions, status: 'blocked', taskScope: { ...taskScope, status: 'blocked' }, reason: 'scoped-runner-unavailable' });
      }
      if (unknownTools.length) return withOverallStatus({ ...base, appRoute, additionalActions: approvedActions, status: 'unsupported', taskScope: { ...taskScope, status: 'unsupported' }, reason: 'permission-tool-capability-unknown' });
      if (typeof resolveTrustedPlatformEvidence !== 'function') {
        return withOverallStatus({ ...base, appRoute, additionalActions: approvedActions, status: 'unsupported', taskScope: { ...taskScope, status: 'unsupported' }, isolation: { status: 'unknown', backendVersion: 'unknown' }, reason: 'os-isolation-backend-unverified' });
      }
      let evidence;
      try { evidence = await resolveTrustedPlatformEvidence({ hostPlatform: platform, handoff, permission, proof, runner }); }
      catch {
        return withOverallStatus({ ...base, appRoute, additionalActions: approvedActions, status: 'blocked', taskScope: { ...taskScope, status: 'blocked' }, isolation: { status: 'unknown', backendVersion: 'unknown' }, reason: 'os-isolation-evidence-unavailable' });
      }
      if (!evidenceMatches(evidence, platform, proof)) {
        return withOverallStatus({ ...base, appRoute, additionalActions: { ...approvedActions, isolation: 'blocked' }, status: 'blocked', taskScope: { ...taskScope, status: 'blocked' }, isolation: { status: 'blocked', backendVersion: 'unknown' }, reason: 'os-isolation-evidence-mismatch' });
      }
      const backendVersion = typeof evidence.backendVersion === 'string' && evidence.backendVersion.trim() ? evidence.backendVersion : 'unknown';
      if (evidence.componentState !== 'available' || evidence.minimumVersionVerified !== true || backendVersion === 'unknown') {
        const state = evidence.componentState === 'missing' ? 'blocked' : 'unsupported';
        return withOverallStatus({ ...base, appRoute, additionalActions: { ...approvedActions, isolation: state }, status: state, taskScope: { ...taskScope, status: state }, isolation: { status: 'unknown', backendId: evidence.backendId, backendVersion, minimumVersion: evidence.minimumVersion }, reason: evidence.componentState === 'missing' ? 'os-isolation-component-missing' : 'os-isolation-minimum-version-unknown' });
      }
      const missing = required.filter((capability) => !evidence.capabilities.includes(capability));
      if (missing.length) return withOverallStatus({ ...base, appRoute, additionalActions: { ...approvedActions, isolation: 'blocked' }, status: 'blocked', taskScope: { ...taskScope, status: 'blocked' }, isolation: { status: 'blocked', backendId: evidence.backendId, backendVersion }, reason: 'os-isolation-capability-missing', missingCapabilities: missing });
      return withOverallStatus({
        ...base,
        appRoute,
        additionalActions: { ...approvedActions, isolation: 'verified' },
        taskScope: { ...taskScope, status: 'verified' },
        isolation: { status: 'verified', backendId: evidence.backendId, backendVersion, minimumVersion: evidence.minimumVersion,
          expiresAt: evidence.expiresAt, evidenceRef: evidence.evidenceRef, verifiedCapabilities: [...evidence.capabilities] },
      });
    },
  });
}
