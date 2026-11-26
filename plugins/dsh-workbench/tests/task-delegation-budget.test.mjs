import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { createTaskDelegationBudgetService } from '../src/host/task-delegation-budget.mjs';
import { WORKBENCH_SCHEMA_DDL } from '../src/host/store-schema.mjs';

const databases = [];
const temporary = [];
const handoffId = 'parent-task';
const employeeId = 'employee-1';
const sessionId = 'parent-session-1';
const requestId = 'parent-request-1';
const modelSelection = { source: 'agent', selection: { provider: 'local', model: 'fixture-model', reasoningEffort: 'medium' } };
const frozenModelSelection = { ...modelSelection, effectiveRoute: modelSelection.selection };
const context = { actorId: employeeId, taskId: handoffId, handoffId, sessionId, requestId };
const goalDigest = 'a'.repeat(64);

function fixture({ clock = { value: 10_000 }, owner = true } = {}) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(WORKBENCH_SCHEMA_DDL);
  let handoff = { id: handoffId, agentId: employeeId, snapshot: { temporaryAssignment: null },
    execution: { status: 'running', sessionId, requestId, modelSelection } };
  let sessions = [{ employeeId, taskId: handoffId, handoffId, sessionId, isCurrent: true,
    bindingVersion: 2, modelSelection }];
  let agents = [{ id: employeeId, status: 'enabled' }];
  const store = {
    db,
    getHandoff(id) { return id === handoffId ? handoff : null; },
    listAgents() { return agents; },
    getAgentSessionState() { return sessions; },
    setHandoff(next) { handoff = next; },
    setSessions(next) { sessions = next; },
    setAgents(next) { agents = next; },
  };
  const service = createTaskDelegationBudgetService({ store, isOwnerAction: () => owner, now: () => clock.value });
  const args = (phase, delegationId, overrides = {}) => ({ phase, delegationId, context, handoff, parentSessionId: sessionId,
    parentRequestId: requestId, goalDigest, modelSelection: frozenModelSelection, ...overrides });
  return { service, store, clock, args };
}

function grant(f, maxDelegations = 2, expiresAt = f.clock.value + 60_000) {
  return f.service.issue({ handoffId, maxDelegations, expiresAt });
}

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of temporary.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe('task delegation attempt budget', () => {
  it('requires trusted Owner entry and derives employee, session, request, and frozen model from the live Store binding', () => {
    const f = fixture({ owner: false });
    expect(() => grant(f)).toThrow('task-delegation-budget-owner-required');
    expect(() => f.service.getOverview({ handoffId })).toThrow('task-delegation-budget-owner-required');
    const owner = fixture();
    const issued = grant(owner, 3);
    expect(issued).toMatchObject({ status: 'active', handoffId, employeeId, parentSessionId: sessionId,
      parentRequestId: requestId, issuedForParentSessionId: sessionId, issuedForParentRequestId: requestId,
      bindingMode: 'task_employee_frozen_model', modelSelection, maxDelegations: 3, usedDelegations: 0, remainingDelegations: 3 });
    expect(() => owner.service.issue({ handoffId, employeeId, maxDelegations: 3, expiresAt: owner.clock.value + 1000 }))
      .toThrow('task-delegation-budget-grant-invalid');
  });

  it('reports a changed parent binding while keeping the previous grant intact', () => {
    const f = fixture();
    const issued = grant(f);
    const readHandoff = f.store.getHandoff;
    f.store.getHandoff = (id) => {
      const handoff = readHandoff(id);
      if (!f.store.db.isTransaction) return handoff;
      return { ...handoff, execution: { ...handoff.execution, requestId: 'parent-request-rotated' } };
    };
    expect(() => grant(f, 3)).toThrow('task-delegation-budget-parent-binding-changed');
    expect(f.store.db.isTransaction).toBe(false);
    expect(f.service.getGrant({ handoffId })).toMatchObject({
      grantId: issued.grantId, status: 'active', maxDelegations: 2,
    });
    expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_delegation_budget_grants').get().count).toBe(1);
  });

  it('reserves once by delegationId, validates without charging again, and never refunds an unknown attempt', () => {
    const f = fixture();
    const issued = grant(f, 2);
    const reserved = f.service.authorizeSubagentDelegation(f.args('reserve', 'delegation-1'));
    expect(reserved.authorized).toBe(true);
    expect(f.service.authorizeSubagentDelegation(f.args('reserve', 'delegation-1'))).toEqual(reserved);
    expect(f.service.authorizeSubagentDelegation(f.args('validate', 'delegation-1'))).toEqual(reserved);
    expect(f.service.getGrant({ handoffId })).toMatchObject({ grantId: issued.grantId, usedDelegations: 1, remainingDelegations: 1 });
    expect(f.service.authorizeSubagentDelegation(f.args('validate', 'missing-reservation')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-reservation-missing' });
    expect(f.service.authorizeSubagentDelegation(f.args('reserve', 'delegation-2')).authorized).toBe(true);
    expect(f.service.authorizeSubagentDelegation(f.args('reserve', 'delegation-3')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-exhausted' });
    expect(f.service.getGrant({ handoffId })).toMatchObject({ usedDelegations: 2, remainingDelegations: 0 });
  });

  it('rejects reused identifiers with changed scope and SQLite concurrent writers cannot exceed the configured count', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'delegation-budget-'));
    temporary.push(directory);
    const dbPath = path.join(directory, 'budget.sqlite3');
    const db = new DatabaseSync(dbPath);
    databases.push(db);
    db.exec(WORKBENCH_SCHEMA_DDL);
    db.exec('PRAGMA busy_timeout=5000');
    const handoff = { id: handoffId, agentId: employeeId, snapshot: { temporaryAssignment: null },
      execution: { status: 'running', sessionId, requestId, modelSelection } };
    const store = { db, getHandoff: () => handoff, listAgents: () => [{ id: employeeId, status: 'enabled' }],
      getAgentSessionState: () => [{ employeeId, taskId: handoffId, handoffId, sessionId, isCurrent: true, bindingVersion: 2, modelSelection }] };
    const service = createTaskDelegationBudgetService({ store, isOwnerAction: () => true, now: () => 10_000 });
    const issued = service.issue({ handoffId, maxDelegations: 2, expiresAt: 70_000 });
    const reserveArgs = (delegationId, digest = goalDigest) => ({ phase: 'reserve', delegationId, context, handoff,
      parentSessionId: sessionId, parentRequestId: requestId, goalDigest: digest, modelSelection: frozenModelSelection });
    const first = service.authorizeSubagentDelegation(reserveArgs('same-id'));
    expect(service.authorizeSubagentDelegation(reserveArgs('same-id', 'b'.repeat(64))))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-idempotency-conflict' });
    const workerSource = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      (async () => {
        const { createTaskDelegationBudgetService } = await import(workerData.moduleUrl);
        const db = new DatabaseSync(workerData.dbPath);
        db.exec('PRAGMA busy_timeout=5000');
        const handoff = workerData.handoff;
        const store = { db, getHandoff: () => handoff, listAgents: () => [{ id: workerData.employeeId, status: 'enabled' }],
          getAgentSessionState: () => [{ employeeId: workerData.employeeId, taskId: handoff.id, handoffId: handoff.id,
            sessionId: workerData.sessionId, isCurrent: true, bindingVersion: 2, modelSelection: workerData.modelSelection }] };
        const service = createTaskDelegationBudgetService({ store, now: () => 10000 });
        parentPort.postMessage({ ready: true });
        parentPort.once('message', (args) => {
          try { parentPort.postMessage(service.authorizeSubagentDelegation(args)); }
          finally { db.close(); }
        });
      })().catch((error) => parentPort.postMessage({ error: error.message }));
    `;
    const workerArgs = (delegationId) => ({ ...reserveArgs(delegationId), handoff,
      context: { ...context }, modelSelection: { ...frozenModelSelection, selection: { ...modelSelection.selection }, effectiveRoute: { ...modelSelection.selection } } });
    const runWorker = (delegationId) => new Promise((resolve, reject) => {
      const worker = new Worker(workerSource, { eval: true, workerData: {
        moduleUrl: new URL('../src/host/task-delegation-budget.mjs', import.meta.url).href,
        dbPath, handoff, employeeId, sessionId, modelSelection,
      } });
      worker.once('error', reject);
      worker.on('message', (message) => {
        if (message?.ready) { worker.postMessage(workerArgs(delegationId)); return; }
        worker.terminate().finally(() => message?.error ? reject(new Error(message.error)) : resolve(message));
      });
    });
    const results = await Promise.all([runWorker('concurrent-1'), runWorker('concurrent-2')]);
    expect(first.authorized).toBe(true);
    expect(results.filter((item) => item.authorized)).toHaveLength(1);
    expect(service.getGrant({ handoffId })).toMatchObject({ grantId: issued.grantId, usedDelegations: 2, remainingDelegations: 0 });

    db.close();
    databases.splice(databases.indexOf(db), 1);
    const reopened = new DatabaseSync(dbPath);
    databases.push(reopened);
    const restored = createTaskDelegationBudgetService({
      store: { ...store, db: reopened }, isOwnerAction: () => true, now: () => 10_000,
    });
    expect(restored.getGrant({ handoffId })).toMatchObject({ grantId: issued.grantId, usedDelegations: 2, remainingDelegations: 0 });
    expect(restored.authorizeSubagentDelegation(reserveArgs('same-id'))).toEqual(first);
    expect(restored.authorizeSubagentDelegation(reserveArgs('after-reopen')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-exhausted' });
  });

  it('blocks revoked, expired, stale parent request/session, and changed frozen model bindings', () => {
    const revoked = fixture();
    const revokedGrant = grant(revoked, 2);
    expect(revoked.service.authorizeSubagentDelegation(revoked.args('reserve', 'reserved-before-revoke')).authorized).toBe(true);
    expect(revoked.service.revoke({ handoffId, grantId: revokedGrant.grantId })).toMatchObject({ status: 'revoked', usedDelegations: 1 });
    expect(revoked.service.authorizeSubagentDelegation(revoked.args('validate', 'reserved-before-revoke')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-not-authorized' });

    const expired = fixture();
    grant(expired, 1, expired.clock.value + 10);
    expired.clock.value += 10;
    expect(expired.service.authorizeSubagentDelegation(expired.args('reserve', 'after-expiry')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-not-authorized' });

    const changedRequest = fixture();
    grant(changedRequest);
    const requestHandoff = { ...changedRequest.store.getHandoff(handoffId), execution: { ...changedRequest.store.getHandoff(handoffId).execution, requestId: 'new-request' } };
    changedRequest.store.setHandoff(requestHandoff);
    expect(changedRequest.service.authorizeSubagentDelegation(changedRequest.args('reserve', 'request-changed')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-parent-binding-changed' });

    const changedModel = fixture();
    grant(changedModel);
    const newModel = { source: 'agent', selection: { provider: 'local', model: 'different-model' } };
    const modelHandoff = { ...changedModel.store.getHandoff(handoffId), execution: { ...changedModel.store.getHandoff(handoffId).execution, modelSelection: newModel } };
    changedModel.store.setHandoff(modelHandoff);
    changedModel.store.setSessions([{ employeeId, taskId: handoffId, handoffId, sessionId, isCurrent: true, bindingVersion: 3, modelSelection: newModel }]);
    expect(changedModel.service.authorizeSubagentDelegation(changedModel.args('validate', 'old-model-attempt', { modelSelection: { ...newModel, effectiveRoute: newModel.selection } })))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-not-authorized' });
  });

  it('preserves task-scoped remaining attempts after a legal same-employee, same-model session rotation', () => {
    const f = fixture();
    const issued = grant(f, 3);
    const first = f.service.authorizeSubagentDelegation(f.args('reserve', 'before-rotation'));
    expect(first.authorized).toBe(true);
    const nextSessionId = 'parent-session-rotated';
    const nextRequestId = 'parent-request-rotated';
    const currentHandoff = { ...f.store.getHandoff(handoffId), execution: { ...f.store.getHandoff(handoffId).execution,
      sessionId: nextSessionId, requestId: nextRequestId } };
    f.store.setHandoff(currentHandoff);
    f.store.setSessions([{ employeeId, taskId: handoffId, handoffId, sessionId: nextSessionId, isCurrent: true,
      bindingVersion: 3, modelSelection }]);
    expect(f.service.getGrant({ handoffId })).toMatchObject({ grantId: issued.grantId, status: 'active',
      issuedForParentSessionId: sessionId, issuedForParentRequestId: requestId, usedDelegations: 1, remainingDelegations: 2 });
    expect(f.service.authorizeSubagentDelegation(f.args('validate', 'before-rotation')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-parent-binding-changed' });
    const currentArgs = { ...f.args('reserve', 'after-rotation'), handoff: currentHandoff,
      context: { ...context, sessionId: nextSessionId, requestId: nextRequestId }, parentSessionId: nextSessionId, parentRequestId: nextRequestId };
    expect(f.service.authorizeSubagentDelegation(currentArgs)).toMatchObject({ authorized: true, authorizationId: expect.any(String) });
    expect(f.service.getGrant({ handoffId })).toMatchObject({ grantId: issued.grantId, status: 'active', usedDelegations: 2, remainingDelegations: 1 });
    const borrowed = { ...currentArgs, delegationId: 'borrowed-session', context: { ...currentArgs.context, sessionId }, parentSessionId: sessionId };
    expect(f.service.authorizeSubagentDelegation(borrowed)).toMatchObject({ authorized: false, reason: 'delegation-budget-parent-binding-changed' });
    const otherEmployee = 'different-employee';
    const reassigned = { ...currentHandoff, agentId: otherEmployee };
    f.store.setHandoff(reassigned);
    f.store.setAgents([{ id: otherEmployee, status: 'enabled' }]);
    f.store.setSessions([{ employeeId: otherEmployee, taskId: handoffId, handoffId, sessionId: nextSessionId, isCurrent: true,
      bindingVersion: 4, modelSelection }]);
    const reassignedArgs = { ...currentArgs, delegationId: 'borrowed-employee', handoff: reassigned,
      context: { ...currentArgs.context, actorId: otherEmployee } };
    expect(f.service.authorizeSubagentDelegation(reassignedArgs)).toMatchObject({ authorized: false, reason: 'delegation-budget-not-authorized' });
  });

  it('requires one current managed parent session and an enabled employee', () => {
    const stale = fixture();
    grant(stale);
    stale.store.setSessions([...stale.store.getAgentSessionState(), { ...stale.store.getAgentSessionState()[0], sessionId: 'other-current-session' }]);
    expect(stale.service.authorizeSubagentDelegation(stale.args('reserve', 'ambiguous')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-parent-binding-invalid' });
    const ended = fixture();
    grant(ended);
    ended.store.setHandoff({ ...ended.store.getHandoff(handoffId), execution: { ...ended.store.getHandoff(handoffId).execution, status: 'completed' } });
    expect(ended.service.authorizeSubagentDelegation(ended.args('reserve', 'ended')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-parent-binding-invalid' });
    const disabled = fixture();
    grant(disabled);
    disabled.store.setAgents([{ id: employeeId, status: 'disabled' }]);
    expect(disabled.service.authorizeSubagentDelegation(disabled.args('reserve', 'disabled')))
      .toMatchObject({ authorized: false, reason: 'delegation-budget-parent-binding-invalid' });
  });

  it('requires a trusted effective route for dsh-default model selection', () => {
    const f = fixture();
    const baseSelection = { source: 'dsh-default', selection: null };
    const route = { provider: 'dsh-provider', model: 'frozen-default', maxTokens: 512 };
    const handoff = { ...f.store.getHandoff(handoffId), execution: { ...f.store.getHandoff(handoffId).execution, modelSelection: baseSelection } };
    f.store.setHandoff(handoff);
    f.store.setSessions([{ employeeId, taskId: handoffId, handoffId, sessionId, isCurrent: true, bindingVersion: 3, modelSelection: baseSelection }]);
    expect(() => f.service.issue({ handoffId, maxDelegations: 1, expiresAt: f.clock.value + 10_000 }))
      .toThrow('task-delegation-budget-parent-binding-invalid');
    const trustedService = createTaskDelegationBudgetService({ store: f.store, isOwnerAction: () => true,
      resolveFrozenModelSelection: () => route, now: () => f.clock.value });
    trustedService.issue({ handoffId, maxDelegations: 1, expiresAt: f.clock.value + 10_000 });
    expect(trustedService.authorizeSubagentDelegation(f.args('reserve', 'default-route', {
      modelSelection: { ...baseSelection, effectiveRoute: route },
    }))).toMatchObject({ authorized: true, authorizationId: expect.any(String) });
  });
});
