import { randomUUID } from 'node:crypto';
import { stableJsonString as stableJson } from '../shared/stable-json.mjs';

const MAX_GRANT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const validId = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 120;

const grantColumns = `grant_id AS grantId,handoff_id AS handoffId,employee_id AS employeeId,
      parent_session_id AS parentSessionId,parent_request_id AS parentRequestId,model_selection_json AS modelSelectionJson,
      max_delegations AS maxDelegations,expires_at AS expiresAt,created_at AS createdAt,revoked_at AS revokedAt`;

const schemaSql = `CREATE TABLE IF NOT EXISTS workbench_task_delegation_budget_grants (
  grant_id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  parent_request_id TEXT NOT NULL,
  model_selection_json TEXT NOT NULL,
  max_delegations INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS workbench_task_delegation_budget_grants_current
  ON workbench_task_delegation_budget_grants(handoff_id,revoked_at,created_at DESC);
CREATE TABLE IF NOT EXISTS workbench_task_delegation_budget_reservations (
  delegation_id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES workbench_task_delegation_budget_grants(grant_id),
  authorization_id TEXT NOT NULL UNIQUE,
  employee_id TEXT NOT NULL,
  handoff_id TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  parent_request_id TEXT NOT NULL,
  goal_digest TEXT NOT NULL,
  model_selection_json TEXT NOT NULL,
  reserved_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS workbench_task_delegation_budget_reservations_grant
  ON workbench_task_delegation_budget_reservations(grant_id)`;

export function createTaskDelegationBudgetService({ store, isOwnerAction = null, resolveFrozenModelSelection = null, now = Date.now } = {}) {
  if (!store?.db?.exec || !store.db.prepare || typeof store.getHandoff !== 'function'
    || typeof store.getAgentSessionState !== 'function' || typeof store.listAgents !== 'function' || typeof now !== 'function'
    || (isOwnerAction !== null && typeof isOwnerAction !== 'function')
    || (resolveFrozenModelSelection !== null && typeof resolveFrozenModelSelection !== 'function')) {
    throw new Error('task-delegation-budget-dependencies-invalid');
  }
  store.db.exec(schemaSql);

  function owner(action) {
    if (typeof isOwnerAction !== 'function' || isOwnerAction({ action }) !== true) throw new Error('task-delegation-budget-owner-required');
  }

  function currentParent(handoffId) {
    if (!validId(handoffId)) throw new Error('task-delegation-budget-handoff-id-invalid');
    const handoff = store.getHandoff(handoffId);
    const execution = handoff?.execution;
    if (!handoff || handoff.snapshot?.temporaryAssignment || execution?.status !== 'running'
      || !validId(execution.sessionId) || !validId(execution.requestId)) throw new Error('task-delegation-budget-parent-not-live');
    const rows = store.getAgentSessionState({ employeeId: handoff.agentId, taskId: handoff.id });
    const sessions = Array.isArray(rows) ? rows : rows ? [rows] : [];
    const current = sessions.filter((item) => item?.isCurrent === true);
    const employee = store.listAgents().find((item) => item.id === handoff.agentId && item.status === 'enabled');
    let effectiveRoute = null;
    try {
      effectiveRoute = current.length === 1 && current[0].modelSelection?.source === 'agent'
        ? current[0].modelSelection.selection
        : resolveFrozenModelSelection?.({ handoff, session: current.length === 1 ? current[0] : null });
    } catch {}
    const routeKeys = effectiveRoute && typeof effectiveRoute === 'object' && !Array.isArray(effectiveRoute) ? Object.keys(effectiveRoute) : [];
    const validRoute = effectiveRoute && typeof effectiveRoute.provider === 'string' && effectiveRoute.provider.trim()
      && typeof effectiveRoute.model === 'string' && effectiveRoute.model.trim()
      && routeKeys.every((key) => ['provider','model','reasoningEffort','maxTokens'].includes(key))
      && (effectiveRoute.reasoningEffort === undefined || typeof effectiveRoute.reasoningEffort === 'string')
      && (effectiveRoute.maxTokens === undefined || (Number.isSafeInteger(effectiveRoute.maxTokens) && effectiveRoute.maxTokens > 0));
    if (!employee || current.length !== 1 || current[0].sessionId !== execution.sessionId
      || current[0].employeeId !== handoff.agentId || current[0].taskId !== handoff.id || current[0].handoffId !== handoff.id
      || !Number.isSafeInteger(current[0].bindingVersion) || !current[0].modelSelection
      || stableJson(execution.modelSelection) !== stableJson(current[0].modelSelection)
      || !['agent', 'dsh-default'].includes(current[0].modelSelection.source) || !validRoute) {
      throw new Error('task-delegation-budget-parent-binding-invalid');
    }
    return { handoff, employeeId: handoff.agentId, parentSessionId: execution.sessionId,
      parentRequestId: execution.requestId, modelSelectionJson: stableJson({ ...current[0].modelSelection, effectiveRoute }) };
  }

  function activeGrant(handoffId) {
    return store.db.prepare(`SELECT ${grantColumns}
      FROM workbench_task_delegation_budget_grants WHERE handoff_id=? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`).get(handoffId) ?? null;
  }

  function inspectRows(rows) {
    if (!rows.length) return [];
    let current = null;
    try { current = currentParent(rows[0].handoffId); } catch {}
    const counts = store.db.prepare(`SELECT a.grant_id AS grantId, COUNT(*) AS used,
      COUNT(CASE WHEN r.status IN ('creating','running') AND r.parent_session_id=? AND r.parent_request_id=? THEN 1 END) AS inProgress,
      COUNT(CASE WHEN r.status IN ('completed','failed','canceled') THEN 1 END) AS finished
      FROM workbench_task_delegation_budget_reservations a LEFT JOIN workbench_agent_subagent_runs r
        ON r.delegation_id=a.delegation_id AND r.authorization_id=a.authorization_id
        AND r.task_id=a.handoff_id AND r.employee_id=a.employee_id
        AND r.parent_session_id=a.parent_session_id AND r.parent_request_id=a.parent_request_id AND r.goal_digest=a.goal_digest
      WHERE a.grant_id IN (SELECT value FROM json_each(?)) GROUP BY a.grant_id`)
      .all(current?.parentSessionId ?? null, current?.parentRequestId ?? null, JSON.stringify(rows.map((row) => row.grantId)));
    const countsByGrant = new Map(counts.map((item) => [item.grantId, item]));
    const at = now();
    return rows.map((row) => {
      const bindingMatches = current !== null && current.employeeId === row.employeeId
        && current.modelSelectionJson === row.modelSelectionJson;
      const counts = countsByGrant.get(row.grantId);
      const used = counts?.used ?? 0;
      const inProgress = bindingMatches ? counts?.inProgress ?? 0 : 0;
      const finished = counts?.finished ?? 0;
      return { grantId: row.grantId, handoffId: row.handoffId, employeeId: row.employeeId,
        parentSessionId: row.parentSessionId, parentRequestId: row.parentRequestId,
        issuedForParentSessionId: row.parentSessionId, issuedForParentRequestId: row.parentRequestId,
        bindingMode: 'task_employee_frozen_model',
        modelSelectionJson: row.modelSelectionJson, maxDelegations: row.maxDelegations,
        usedDelegations: used, remainingDelegations: Math.max(0, row.maxDelegations - used),
        receiptCounts: { inProgress, finished, unconfirmed: used - inProgress - finished },
        expiresAt: row.expiresAt, createdAt: row.createdAt, revokedAt: row.revokedAt,
        status: row.revokedAt !== null ? 'revoked' : at >= row.expiresAt ? 'expired' : !bindingMatches ? 'stale' : 'active' };
    });
  }

  function grantDetails(row) {
    if (!row) return null;
    const { modelSelectionJson, ...fields } = row;
    return { ...fields, modelSelection: JSON.parse(modelSelectionJson) };
  }

  function inspectRow(row) {
    return row ? grantDetails(inspectRows([row])[0]) : null;
  }

  function validateRequest(input) {
    if (!input || Object.keys(input).some((key) => !['phase','delegationId','context','handoff','parentSessionId','parentRequestId','goalDigest','modelSelection'].includes(key))
      || !['reserve', 'validate'].includes(input.phase) || !validId(input.delegationId)
      || input.handoff?.id !== input.context?.handoffId
      || !input.context || !validId(input.context.actorId) || !validId(input.context.taskId)
      || !validId(input.context.handoffId) || !validId(input.context.sessionId) || !validId(input.context.requestId)
      || !validId(input.parentSessionId) || !validId(input.parentRequestId)
      || !/^[a-f0-9]{64}$/.test(input.goalDigest ?? '') || !input.modelSelection) return null;
    return input;
  }

  function authScope(input, parent) {
    return input.context.taskId === parent.handoff.id && input.context.handoffId === parent.handoff.id
      && input.context.actorId === parent.employeeId && input.context.sessionId === parent.parentSessionId
      && input.context.requestId === parent.parentRequestId && input.parentSessionId === parent.parentSessionId
      && input.parentRequestId === parent.parentRequestId && stableJson(input.modelSelection) === parent.modelSelectionJson;
  }

  return Object.freeze({
    issue(input) {
      owner('issue');
      if (!input || Object.keys(input).some((key) => !['handoffId', 'maxDelegations', 'expiresAt'].includes(key))
        || !Number.isSafeInteger(input.maxDelegations) || input.maxDelegations < 1 || !Number.isSafeInteger(input.expiresAt)) {
        throw new Error('task-delegation-budget-grant-invalid');
      }
      const at = now();
      if (input.expiresAt <= at || input.expiresAt - at > MAX_GRANT_LIFETIME_MS) throw new Error('task-delegation-budget-expiry-invalid');
      let parent = currentParent(input.handoffId);
      const grantId = randomUUID();
      store.db.exec('BEGIN IMMEDIATE');
      try {
        const lockedParent = currentParent(input.handoffId);
        if (lockedParent.employeeId !== parent.employeeId || lockedParent.parentSessionId !== parent.parentSessionId
          || lockedParent.parentRequestId !== parent.parentRequestId || lockedParent.modelSelectionJson !== parent.modelSelectionJson) {
          throw new Error('task-delegation-budget-parent-binding-changed');
        }
        parent = lockedParent;
        store.db.prepare('UPDATE workbench_task_delegation_budget_grants SET revoked_at=? WHERE handoff_id=? AND revoked_at IS NULL')
          .run(at, input.handoffId);
        store.db.prepare(`INSERT INTO workbench_task_delegation_budget_grants
          (grant_id,handoff_id,employee_id,parent_session_id,parent_request_id,model_selection_json,max_delegations,expires_at,created_at,revoked_at)
          VALUES(?,?,?,?,?,?,?,?,?,NULL)`).run(grantId, input.handoffId, parent.employeeId, parent.parentSessionId,
          parent.parentRequestId, parent.modelSelectionJson, input.maxDelegations, input.expiresAt, at);
        store.db.exec('COMMIT');
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
      return inspectRow(activeGrant(input.handoffId));
    },
    inspect(input) {
      owner('inspect');
      if (!input || Object.keys(input).some((key) => key !== 'handoffId')) throw new Error('task-delegation-budget-inspect-invalid');
      return inspectRow(activeGrant(input.handoffId));
    },
    getGrant(input) {
      owner('inspect');
      if (!input || Object.keys(input).some((key) => key !== 'handoffId')) throw new Error('task-delegation-budget-inspect-invalid');
      return inspectRow(activeGrant(input.handoffId));
    },
    getOverview(input) {
      owner('inspect');
      if (!input || Object.keys(input).some((key) => key !== 'handoffId') || !validId(input.handoffId)) {
        throw new Error('task-delegation-budget-inspect-invalid');
      }
      const grants = inspectRows(store.db.prepare(`SELECT ${grantColumns} FROM workbench_task_delegation_budget_grants
        WHERE handoff_id=? ORDER BY created_at DESC,rowid DESC`).all(input.handoffId));
      const previous = grants.filter((grant) => grant.revokedAt !== null)
        .map(({ grantId, createdAt, revokedAt, maxDelegations, usedDelegations, receiptCounts }) =>
          ({ grantId, createdAt, revokedAt, maxDelegations, usedDelegations, receiptCounts }));
      return { current: grantDetails(grants.find((grant) => grant.revokedAt === null)), previous };
    },
    revoke(input) {
      owner('revoke');
      if (!input || Object.keys(input).some((key) => !['handoffId', 'grantId'].includes(key)) || !validId(input.grantId)) {
        throw new Error('task-delegation-budget-revoke-invalid');
      }
      const row = activeGrant(input.handoffId);
      if (!row || row.grantId !== input.grantId) throw new Error('task-delegation-budget-grant-not-current');
      const revokedAt = now();
      const update = store.db.prepare('UPDATE workbench_task_delegation_budget_grants SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL')
        .run(revokedAt, row.grantId);
      if (Number(update.changes) !== 1) throw new Error('task-delegation-budget-grant-not-current');
      return inspectRow(store.db.prepare(`SELECT ${grantColumns}
        FROM workbench_task_delegation_budget_grants WHERE grant_id=?`).get(row.grantId));
    },
    authorizeSubagentDelegation(input) {
      const args = validateRequest(input);
      if (!args) return { authorized: false, reason: 'delegation-budget-input-invalid' };
      let parent;
      try { parent = currentParent(args.context.handoffId); } catch { return { authorized: false, reason: 'delegation-budget-parent-binding-invalid' }; }
      if (!authScope(args, parent)) return { authorized: false, reason: 'delegation-budget-parent-binding-changed' };
      const grant = activeGrant(parent.handoff.id);
      if (!grant || grant.employeeId !== parent.employeeId || grant.modelSelectionJson !== parent.modelSelectionJson
        || now() >= grant.expiresAt) return { authorized: false, reason: 'delegation-budget-not-authorized' };
      store.db.exec('BEGIN IMMEDIATE');
      try {
        let lockedParent;
        try { lockedParent = currentParent(args.context.handoffId); } catch {
          store.db.exec('ROLLBACK'); return { authorized: false, reason: 'delegation-budget-parent-binding-invalid' };
        }
        const lockedGrant = store.db.prepare(`SELECT grant_id AS grantId,employee_id AS employeeId,parent_session_id AS parentSessionId,
          parent_request_id AS parentRequestId,model_selection_json AS modelSelectionJson,max_delegations AS maxDelegations,expires_at AS expiresAt
          FROM workbench_task_delegation_budget_grants WHERE grant_id=? AND revoked_at IS NULL`).get(grant.grantId);
        if (!authScope(args, lockedParent) || !lockedGrant || lockedGrant.employeeId !== lockedParent.employeeId
          || lockedGrant.modelSelectionJson !== lockedParent.modelSelectionJson || now() >= lockedGrant.expiresAt) {
          store.db.exec('ROLLBACK'); return { authorized: false, reason: 'delegation-budget-authorization-changed' };
        }
        const prior = store.db.prepare(`SELECT grant_id AS grantId,authorization_id AS authorizationId,employee_id AS employeeId,
          handoff_id AS handoffId,parent_session_id AS parentSessionId,parent_request_id AS parentRequestId,
          goal_digest AS goalDigest,model_selection_json AS modelSelectionJson FROM workbench_task_delegation_budget_reservations
          WHERE delegation_id=?`).get(args.delegationId);
        if (prior) {
          const matches = prior.grantId === grant.grantId && prior.employeeId === parent.employeeId && prior.handoffId === parent.handoff.id
            && prior.parentSessionId === parent.parentSessionId && prior.parentRequestId === parent.parentRequestId
            && prior.goalDigest === args.goalDigest && prior.modelSelectionJson === parent.modelSelectionJson;
          if (!matches) { store.db.exec('ROLLBACK'); return { authorized: false, reason: 'delegation-budget-idempotency-conflict' }; }
          store.db.exec('COMMIT');
          return { authorized: true, authorizationId: prior.authorizationId };
        }
        if (args.phase === 'validate') { store.db.exec('ROLLBACK'); return { authorized: false, reason: 'delegation-budget-reservation-missing' }; }
        const used = store.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_delegation_budget_reservations WHERE grant_id=?').get(grant.grantId).count;
        if (used >= lockedGrant.maxDelegations) { store.db.exec('ROLLBACK'); return { authorized: false, reason: 'delegation-budget-exhausted' }; }
        const authorizationId = randomUUID();
        store.db.prepare(`INSERT INTO workbench_task_delegation_budget_reservations
          (delegation_id,grant_id,authorization_id,employee_id,handoff_id,parent_session_id,parent_request_id,goal_digest,model_selection_json,reserved_at)
          VALUES(?,?,?,?,?,?,?,?,?,?)`).run(args.delegationId, grant.grantId, authorizationId, parent.employeeId,
          parent.handoff.id, parent.parentSessionId, parent.parentRequestId, args.goalDigest, parent.modelSelectionJson, now());
        store.db.exec('COMMIT');
        return { authorized: true, authorizationId };
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    },
  });
}
