const ALLOWED_SCOPE_STATES = new Set(['verified', 'not-required']);
const PREFLIGHT_REASONS = {
  'execution-scope-proof-unavailable': '无法核实任务权限范围',
  'trusted-execution-proof-required': '缺少当前任务的可信授权证明',
  'scoped-runner-unavailable': '受控执行入口不可用',
  'permission-tool-capability-unknown': '任务要求的工具能力尚不支持',
  'os-isolation-backend-unverified': '操作系统隔离后端尚未核实',
  'os-isolation-evidence-unavailable': '无法取得系统隔离证明',
  'os-isolation-evidence-mismatch': '系统隔离证明与任务范围不匹配',
  'os-isolation-component-missing': '所需隔离组件缺失',
  'os-isolation-minimum-version-unknown': '隔离组件版本尚未核实',
  'os-isolation-capability-missing': '隔离后端未覆盖任务所需能力',
  'os-prepared-plan-invalid': '准备好的执行计划已失效',
  'host-os-validation-required': '主机隔离环境尚未取得有效验证记录',
  'host-os-unsupported': '当前系统不支持此执行范围',
};
const blockedReason = (preflight) => {
  if (!preflight?.reason) return 'Host预检未通过，当前权限不能用于启动任务。';
  return `Host预检未通过：${PREFLIGHT_REASONS[preflight.reason] ?? '预检条件尚未满足'}。`;
};

export function explainExecutionPermissionDecision(request, preflight, now = Date.now()) {
  const grant = request?.grant ?? null;
  const expiresAt = Number.isSafeInteger(grant?.expiresAt) ? grant.expiresAt : null;
  const grantExpired = grant?.expired === true || (expiresAt !== null && expiresAt <= now);
  const preflightRequestId = preflight?.taskScope?.permissionRequestId
    ?? preflight?.additionalActions?.approvedPermissionRequestId ?? null;
  const requestMatches = typeof preflightRequestId === 'string' && preflightRequestId === request?.id;
  const preflightSignature = preflight?.taskScope?.scopeSignature ?? null;
  const grantSignature = grant?.scopeSignature ?? null;
  const scopeMatch = typeof preflightRequestId !== 'string'
    ? 'unknown'
    : !requestMatches ? 'mismatch'
      : typeof preflightSignature !== 'string' || typeof grantSignature !== 'string' ? 'unknown'
        : preflightSignature === grantSignature ? 'matched' : 'mismatch';

  if (!grant) return {
    status: 'needs_confirmation',
    reason: '当前只有权限范围记录，没有Owner显式审批；记录本身不授予权限。',
    scopeMatch,
    authorizationRef: null,
    expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown',
    technicalReason: preflight?.reason ?? null,
  };
  if (grant.status === 'revoked') return {
    status: 'refused', reason: '现有Owner授权已撤回，当前任务不能使用。', scopeMatch,
    authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight?.reason ?? null,
  };
  if (grantExpired || grant.status === 'expired') return {
    status: 'refused', reason: '现有Owner授权已过期，当前任务不能使用。', scopeMatch,
    authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight?.reason ?? null,
  };
  if (grant.status !== 'active') return {
    status: 'refused', reason: grant.status === 'consumed'
      ? '本次一次性Owner授权已消耗，不能再次启动。' : 'Owner授权状态不可用，当前任务不能启动。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight?.reason ?? null,
  };

  if (expiresAt === null) return {
    status: 'needs_confirmation', reason: '当前授权期限未知，需重新核对，不能据此判断允许。', scopeMatch,
    authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight?.reason ?? null,
  };

  if (scopeMatch === 'mismatch') return {
    status: 'needs_confirmation', reason: 'Host预检与当前权限请求或范围不匹配，需重新核验后才能判断。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight.reason ?? null,
  };
  if (!preflight || scopeMatch !== 'matched') return {
    status: 'needs_confirmation',
    reason: !preflight ? '尚无本任务的Host预检结果；不能据此判断当前授权是否匹配。'
      : !requestMatches ? 'Host预检未匹配到这条权限请求，需重新核对当前范围。'
        : 'Host预检没有提供可核对的范围签名，匹配状态未知。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight?.reason ?? null,
  };
  if (preflight.taskScope?.authorizationRef !== `owner-grant:${grant.grantId}`
    || preflight.taskScope?.authorizationExpiresAt !== expiresAt) return {
    status: 'needs_confirmation', reason: 'Host预检中的授权引用或期限与当前Owner授权不一致，需重新核验。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight?.reason ?? null,
  };

  const planDigest = preflight.taskScope?.planDigest;
  const prepared = ['ready', 'prepared-unverified'].includes(preflight.taskScope?.status);
  if ((prepared || planDigest != null) && (!planDigest || planDigest !== grant.planDigest)) return {
    status: 'needs_confirmation', reason: 'Host预检与当前授权的执行计划未能匹配，需重新核验。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight.isolation?.status ?? 'unknown', technicalReason: preflight.reason ?? null,
  };

  if (preflight.status === 'available' && preflight.taskScope?.status === 'ready'
    && preflight.isolation?.environmentReadiness === 'verified') return {
    status: 'needs_confirmation', reason: '主机隔离环境已核验，实际执行隔离在启动时验证。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight.isolation.status ?? 'unknown', technicalReason: null,
  };

  if (preflight.status === 'available' && ALLOWED_SCOPE_STATES.has(preflight.taskScope?.status)
    && preflight.additionalActions?.approval === 'approved'
    && preflight.isolation?.status === 'verified') return {
    status: 'allowed', reason: 'Owner授权、权限范围和Host隔离预检均匹配并通过；启动时仍会再次核对。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight.isolation.status, technicalReason: null,
  };

  if (['blocked', 'unsupported'].includes(preflight.status)
    || ['blocked', 'unsupported'].includes(preflight.taskScope?.status)
    || ['blocked', 'unsupported'].includes(preflight.additionalActions?.status)
    || preflight.isolation?.status === 'blocked') return {
    status: 'refused', reason: blockedReason(preflight),
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight.reason ?? null,
  };

  return {
    status: 'needs_confirmation', reason: '授权已记录，但Host尚未核验当前范围及所需系统隔离。',
    scopeMatch, authorizationRef: grant.grantId ?? null, expiresAt,
    isolation: preflight?.isolation?.status ?? 'unknown', technicalReason: preflight?.reason ?? null,
  };
}
