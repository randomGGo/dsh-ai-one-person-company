import { describe, expect, it } from 'vitest';
import { explainExecutionPermissionDecision } from '../src/shared/execution-permission-explanation.mjs';

const request = {
  id: 'permission-1',
  grant: { grantId: 'grant-1', status: 'active', expiresAt: 10_000, expired: false, scopeSignature: 'scope-1' },
};
const passingPreflight = {
  status: 'available',
  taskScope: { status: 'verified', permissionRequestId: 'permission-1', scopeSignature: 'scope-1',
    authorizationRef: 'owner-grant:grant-1', authorizationExpiresAt: 10_000 },
  additionalActions: { approval: 'approved', status: 'available' },
  isolation: { status: 'verified' },
};

describe('execution permission explanation', () => {
  it('does not allow an active grant with an unknown expiry even when the preflight also omits it', () => {
    expect(explainExecutionPermissionDecision({ ...request, grant: { ...request.grant, expiresAt: null } },
      { ...passingPreflight, taskScope: { ...passingPreflight.taskScope, authorizationExpiresAt: null } }, 1).status).toBe('needs_confirmation');
  });
  it('allows only a current approval with matching scope and verified isolation', () => {
    expect(explainExecutionPermissionDecision(request, passingPreflight, 1)).toMatchObject({
      status: 'allowed', scopeMatch: 'matched', authorizationRef: 'grant-1', expiresAt: 10_000,
    });
  });

  it('requires confirmation when only a scope request exists', () => {
    expect(explainExecutionPermissionDecision({ id: 'permission-1' }, passingPreflight, 1)).toMatchObject({
      status: 'needs_confirmation', authorizationRef: null, expiresAt: null,
    });
  });

  it('refuses revoked, consumed, and expired grants', () => {
    for (const grant of [
      { ...request.grant, status: 'revoked' },
      { ...request.grant, status: 'consumed' },
      { ...request.grant, expired: true },
    ]) expect(explainExecutionPermissionDecision({ ...request, grant }, passingPreflight, 1).status).toBe('refused');
  });

  it('requires confirmation when the preflight is absent or does not match the request', () => {
    expect(explainExecutionPermissionDecision(request, null, 1)).toMatchObject({ status: 'needs_confirmation', scopeMatch: 'unknown' });
    expect(explainExecutionPermissionDecision(request, { ...passingPreflight,
      taskScope: { ...passingPreflight.taskScope, permissionRequestId: 'another-request' } }, 1))
      .toMatchObject({ status: 'needs_confirmation', scopeMatch: 'mismatch' });
    expect(explainExecutionPermissionDecision(request, { ...passingPreflight, taskScope: { status: 'not-evaluated' } }, 1))
      .toMatchObject({ status: 'needs_confirmation', scopeMatch: 'unknown' });
  });

  it('distinguishes host environment readiness from applied isolation and rechecks the prepared plan', () => {
    const approved = { ...request, grant: { ...request.grant, planDigest: 'current-plan' } };
    const prepared = { ...passingPreflight, taskScope: { ...passingPreflight.taskScope, status: 'ready', planDigest: 'current-plan' },
      isolation: { status: 'unknown', environmentReadiness: 'verified' } };
    expect(explainExecutionPermissionDecision(approved, prepared, 1)).toMatchObject({ status: 'needs_confirmation',
      scopeMatch: 'matched', isolation: 'unknown', reason: '主机隔离环境已核验，实际执行隔离在启动时验证。' });
    const stale = { ...prepared, taskScope: { ...prepared.taskScope, planDigest: 'previous-plan' } };
    expect(explainExecutionPermissionDecision(approved, stale, 1).reason).toContain('执行计划未能匹配');
    const unverified = { ...prepared, status: 'unsupported', reason: 'host-os-validation-required',
      taskScope: { ...prepared.taskScope, status: 'prepared-unverified' }, isolation: { status: 'unknown' } };
    expect(explainExecutionPermissionDecision(approved, unverified, 1)).toMatchObject({ status: 'refused',
      reason: expect.stringContaining('主机隔离环境尚未取得有效验证记录') });
  });

  it('requires a fresh preflight when its authorization reference or expiry is stale', () => {
    expect(explainExecutionPermissionDecision(request, { ...passingPreflight, taskScope: {
      ...passingPreflight.taskScope, authorizationRef: 'owner-grant:old-grant',
    } }, 1)).toMatchObject({ status: 'needs_confirmation', scopeMatch: 'matched' });
    expect(explainExecutionPermissionDecision(request, { ...passingPreflight, taskScope: {
      ...passingPreflight.taskScope, authorizationExpiresAt: 9_999,
    } }, 1)).toMatchObject({ status: 'needs_confirmation', scopeMatch: 'matched' });
  });

  it('refuses when the matching Host preflight is blocked', () => {
    expect(explainExecutionPermissionDecision(request, { ...passingPreflight, status: 'blocked', reason: 'os-isolation-capability-missing' }, 1))
      .toMatchObject({ status: 'refused', technicalReason: 'os-isolation-capability-missing' });
  });

  it('does not report missing grant references or expiry as known values', () => {
    const result = explainExecutionPermissionDecision({ id: 'permission-1', grant: { status: 'active' } }, null, 1);
    expect(result).toMatchObject({ status: 'needs_confirmation', authorizationRef: null, expiresAt: null, scopeMatch: 'unknown' });
  });
});
