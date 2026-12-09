import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkbenchStore } from '../src/host/store.mjs';

const stores = [];
const stateDirs = [];

function openStore(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-observed-rate-'))) {
  if (!stateDirs.includes(stateDir)) stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return store;
}

function closeStore(store) {
  const index = stores.indexOf(store);
  if (index >= 0) stores.splice(index, 1);
  if (!store.closed) store.close();
}

async function createBoundTask(store) {
  const card = store.saveCard({ title: 'observed rate fixture', projectName: 'synthetic rate project' });
  const agent = await store.createAgent({ name: 'observed rate fixture agent', projectName: 'synthetic rate project' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic observed rate task', cardId: card.id, agentId: agent.id });
  const requestId = randomUUID();
  expect(store.claimHandoffExecution(handoff.id, requestId).claimed).toBe(true);
  store.setHandoffSession(handoff.id, 'synthetic-rate-session');
  return { handoff, requestId };
}

function authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests = 1 } = {}) {
  const authorizationId = 'synthetic-native-rate-authorization';
  const provider = 'synthetic-rate-provider';
  const model = 'synthetic-rate-model';
  store.db.prepare(`INSERT INTO workbench_native_text_authorizations
    (authorization_id,handoff_id,employee_id,snapshot_digest,instructions_digest,model_selection_json,provider_id,model_id,
      archive_scope_digest,allow_archive_excerpts,target_attribution_scope_digest,target_attribution_scope_json,
      max_model_requests,model_requests,expires_at,revoked_at,issued_at)
    VALUES(?,?,?,?,?,?,?,?,NULL,0,NULL,NULL,20,?, ?,NULL,?)`)
    .run(authorizationId, handoff.id, handoff.agentId, 'a'.repeat(64), 'b'.repeat(64),
      JSON.stringify({ source: 'dsh-default', selection: null }), provider, model, modelRequests,
      Date.now() + 60_000, new Date().toISOString());
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_prompt_intent_at=?,
    execution_prompt_intent_authorization_id=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=? WHERE id=?`)
    .run(new Date().toISOString(), authorizationId, 'synthetic-rate-session', requestId, handoff.id);
  return { authorizationId, handoffId: handoff.id, sessionId: 'synthetic-rate-session', requestId, provider, model };
}

function recordAttempt(store, binding, attempt) {
  const { attemptId, modelRequest, usage, finish = 'completed', trackingError = false, observedMilliseconds } = attempt;
  const attemptBinding = { ...binding, modelRequest };
  expect(store.recordNativeModelUsageAttempt({ attemptId, binding: attemptBinding })).toBe(true);
  expect(store.recordNativeModelUsageChunk(attemptId, usage)).toBe(true);
  const result = { finish, trackingError };
  if (Object.hasOwn(attempt, 'observedMilliseconds')) result.observedMilliseconds = observedMilliseconds;
  expect(store.finishNativeModelUsageAttempt(attemptId, result)).toBe(true);
}

function tableColumns(db) {
  return db.prepare('PRAGMA table_info(workbench_native_model_usage_receipts)').all().map((column) => column.name);
}

afterEach(() => {
  for (const store of stores.splice(0)) closeStore(store);
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('Native observed output rate store', () => {
  it('persists completed attempt durations, aggregates rate, and scopes receipts to the current request', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-observed-rate-reopen-'));
    const store = openStore(stateDir);
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests: 2 });
    recordAttempt(store, binding, { attemptId: 'synthetic-rate-attempt-1', modelRequest: 1,
      usage: { inputTokens: 12, outputTokens: 7 }, observedMilliseconds: 1000 });
    expect(store.finishNativeModelUsageAttempt('synthetic-rate-attempt-1', { finish: 'completed', observedMilliseconds: 9000 })).toBe(true);
    recordAttempt(store, binding, { attemptId: 'synthetic-rate-attempt-2', modelRequest: 2,
      usage: { inputTokens: 5, outputTokens: 3 }, observedMilliseconds: 3000 });

    const rawDuration = store.db.prepare('SELECT observed_stream_ms FROM workbench_native_model_usage_receipts WHERE attempt_id=?')
      .get('synthetic-rate-attempt-1').observed_stream_ms;
    expect(rawDuration).toBe(1000);
    const beforeClose = store.getHandoff(handoff.id).execution.telemetry.nativeModelUsage;
    expect(beforeClose).toMatchObject({ status: 'complete', attemptCount: 2, knownAttemptCount: 2,
      usage: { inputTokens: 17, outputTokens: 10 },
      attempts: [
        { finish: 'completed', observedMilliseconds: 1000 },
        { finish: 'completed', observedMilliseconds: 3000 },
      ],
      outputRate: { basis: 'dispatch-to-finish-observed', status: 'complete', attemptCount: 2,
        timedAttemptCount: 2, outputTokens: 10, observedMilliseconds: 4000, tokensPerSecond: 2.5 },
    });
    closeStore(store);

    const reopened = openStore(stateDir);
    expect(reopened.getHandoff(handoff.id).execution.telemetry.nativeModelUsage).toEqual(beforeClose);
    const nextRequestId = randomUUID();
    reopened.db.prepare(`UPDATE workbench_handoffs SET execution_request_id=?,execution_prompt_intent_request_id=? WHERE id=?`)
      .run(nextRequestId, nextRequestId, handoff.id);
    const nextExecution = reopened.getHandoff(handoff.id).execution.telemetry.nativeModelUsage;
    expect(nextExecution).toMatchObject({ status: 'unknown', attemptCount: 0, knownAttemptCount: 0, usage: null });
    expect(nextExecution).not.toHaveProperty('outputRate');
  });

  it('keeps invalid, missing, failed, and tracking-error durations out of partial rates', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const cases = [
      { attemptId: 'rate-valid', usage: { inputTokens: 2, outputTokens: 4 }, finish: 'completed', observedMilliseconds: 1000 },
      { attemptId: 'rate-missing', usage: { inputTokens: 3, outputTokens: 6 }, finish: 'completed' },
      { attemptId: 'rate-error', usage: { inputTokens: 4, outputTokens: 9 }, finish: 'error', observedMilliseconds: 2000 },
      { attemptId: 'rate-tracking-error', usage: { inputTokens: 1, outputTokens: 3 }, finish: 'completed', trackingError: true, observedMilliseconds: 3000 },
      { attemptId: 'rate-zero-placeholder', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'completed', observedMilliseconds: 500 },
      { attemptId: 'rate-zero-output', usage: { inputTokens: 1, outputTokens: 0 }, finish: 'completed', observedMilliseconds: 500 },
      ...[0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '100'].map((observedMilliseconds, index) => ({
        attemptId: `rate-invalid-${index + 1}`, usage: { inputTokens: 1, outputTokens: 1 }, finish: 'completed', observedMilliseconds,
      })),
    ];
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests: cases.length });
    for (const [index, attempt] of cases.entries()) {
      recordAttempt(store, binding, { ...attempt, modelRequest: index + 1 });
    }
    expect(store.finishNativeModelUsageAttempt('rate-valid', { finish: 'completed', observedMilliseconds: 9000 })).toBe(true);

    const rawRows = store.db.prepare(`SELECT attempt_id,usage_status,finish_status,observed_stream_ms
      FROM workbench_native_model_usage_receipts ORDER BY model_request`).all();
    expect(rawRows[0].observed_stream_ms).toBe(1000);
    expect(rawRows.slice(1, 4).every((row) => row.observed_stream_ms === null)).toBe(true);
    expect(rawRows[4].observed_stream_ms).toBe(500);
    expect(rawRows[5].observed_stream_ms).toBe(500);
    expect(rawRows.slice(6).every((row) => row.observed_stream_ms === null)).toBe(true);
    expect(rawRows.find((row) => row.attempt_id === 'rate-tracking-error').usage_status).toBe('recording-error');

    const summary = store.getHandoff(handoff.id).execution.telemetry.nativeModelUsage;
    expect(summary).toMatchObject({ status: 'partial', attemptCount: cases.length, knownAttemptCount: cases.length - 2,
      outputRate: { basis: 'dispatch-to-finish-observed', status: 'partial', attemptCount: cases.length,
        timedAttemptCount: 2, outputTokens: 4, observedMilliseconds: 1500 },
    });
    expect(summary.outputRate.tokensPerSecond).toBeCloseTo(4 * 1000 / 1500);
    expect(summary.attempts[0]).toHaveProperty('observedMilliseconds', 1000);
    expect(summary.attempts[1]).not.toHaveProperty('observedMilliseconds');
    expect(summary.attempts[2]).not.toHaveProperty('observedMilliseconds');
    expect(summary.attempts[3]).not.toHaveProperty('observedMilliseconds');
    expect(summary.attempts[4]).toMatchObject({ usage: null });
    expect(summary.attempts[4]).not.toHaveProperty('observedMilliseconds');
    expect(summary.attempts[5]).toHaveProperty('observedMilliseconds', 500);
    expect(summary.attempts.slice(6).every((attempt) => !Object.hasOwn(attempt, 'observedMilliseconds'))).toBe(true);
  });

  it('omits rates when aggregate token or elapsed-time totals overflow', async () => {
    const tokenStore = openStore();
    const tokenTask = await createBoundTask(tokenStore);
    const tokenBinding = authorizeUsageReceiptFixture(tokenStore, tokenTask.handoff, tokenTask.requestId, { modelRequests: 2 });
    recordAttempt(tokenStore, tokenBinding, { attemptId: 'rate-token-overflow-1', modelRequest: 1,
      usage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 }, observedMilliseconds: 1000 });
    recordAttempt(tokenStore, tokenBinding, { attemptId: 'rate-token-overflow-2', modelRequest: 2,
      usage: { inputTokens: 1, outputTokens: 0 }, observedMilliseconds: 2000 });
    const tokenOverflow = tokenStore.getHandoff(tokenTask.handoff.id).execution.telemetry.nativeModelUsage;
    expect(tokenOverflow).toMatchObject({ status: 'partial', usage: null });
    expect(tokenOverflow).not.toHaveProperty('outputRate');

    const timeStore = openStore();
    const timeTask = await createBoundTask(timeStore);
    const timeBinding = authorizeUsageReceiptFixture(timeStore, timeTask.handoff, timeTask.requestId, { modelRequests: 2 });
    recordAttempt(timeStore, timeBinding, { attemptId: 'rate-time-overflow-1', modelRequest: 1,
      usage: { inputTokens: 1, outputTokens: 0 }, observedMilliseconds: Number.MAX_SAFE_INTEGER });
    recordAttempt(timeStore, timeBinding, { attemptId: 'rate-time-overflow-2', modelRequest: 2,
      usage: { inputTokens: 1, outputTokens: 0 }, observedMilliseconds: Number.MAX_SAFE_INTEGER });
    const timeOverflow = timeStore.getHandoff(timeTask.handoff.id).execution.telemetry.nativeModelUsage;
    expect(timeOverflow).toMatchObject({ status: 'complete', usage: { inputTokens: 2, outputTokens: 0 } });
    expect(timeOverflow).not.toHaveProperty('outputRate');
  });

  it('adds only the observed stream column when migrating an old receipt table and preserves its rows', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-observed-rate-migration-'));
    const store = openStore(stateDir);
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId);
    const cardId = handoff.cardId;
    recordAttempt(store, binding, { attemptId: 'synthetic-legacy-receipt', modelRequest: 1,
      usage: { inputTokens: 4, outputTokens: 2 } });
    const oldReceipt = store.db.prepare(`SELECT attempt_id,usage_status,finish_status,usage_json,created_at,observed_at,finished_at
      FROM workbench_native_model_usage_receipts WHERE attempt_id=?`).get('synthetic-legacy-receipt');
    store.db.exec('ALTER TABLE workbench_native_model_usage_receipts DROP COLUMN observed_stream_ms');
    const oldColumns = tableColumns(store.db);
    expect(oldColumns).not.toContain('observed_stream_ms');
    closeStore(store);

    const migrated = openStore(stateDir);
    const migratedColumns = tableColumns(migrated.db);
    expect(migratedColumns).toEqual([...oldColumns, 'observed_stream_ms']);
    expect(migrated.db.prepare('SELECT attempt_id,usage_status,finish_status,usage_json,created_at,observed_at,finished_at,observed_stream_ms FROM workbench_native_model_usage_receipts WHERE attempt_id=?')
      .get('synthetic-legacy-receipt')).toEqual({ ...oldReceipt, observed_stream_ms: null });
    expect(migrated.getCard(cardId)).toMatchObject({ id: cardId, title: 'observed rate fixture' });
    expect(migrated.getHandoff(handoff.id)).toMatchObject({ id: handoff.id, goal: 'synthetic observed rate task' });
    const legacySummary = migrated.getHandoff(handoff.id).execution.telemetry.nativeModelUsage;
    expect(legacySummary).not.toHaveProperty('outputRate');
    expect(legacySummary.attempts[0]).not.toHaveProperty('observedMilliseconds');
    closeStore(migrated);

    const reopened = openStore(stateDir);
    expect(tableColumns(reopened.db)).toEqual(migratedColumns);
    expect(reopened.getCard(cardId)).toMatchObject({ id: cardId, title: 'observed rate fixture' });
  });
});
