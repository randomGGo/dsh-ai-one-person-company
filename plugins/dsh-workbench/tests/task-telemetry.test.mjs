import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkbenchStore } from '../src/host/store.mjs';
import { projectMobileStatusSnapshot } from '../src/host/mobile-status-projection.mjs';
import { createEventCollector } from '../src/host/execution.mjs';
import { TaskTelemetryPanel } from '../src/client/TaskTelemetryPanel.jsx';
import { buildTaskDiagnostics } from '../src/client/TaskDiagnosticsPanel.jsx';
import { elapsedMilliseconds, normalizeDshStreamUsage, normalizeLocalTextUsage } from '../src/shared/task-telemetry.mjs';

const stores = [];
const stateDirs = [];

function openStore(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-task-telemetry-'))) {
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return store;
}

async function createBoundTask(store) {
  const card = store.saveCard({ title: 'telemetry fixture', projectName: 'synthetic project' });
  const agent = await store.createAgent({ name: 'telemetry fixture agent', projectName: 'synthetic project' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic goal', cardId: card.id, agentId: agent.id });
  const requestId = randomUUID();
  expect(store.claimHandoffExecution(handoff.id, requestId).claimed).toBe(true);
  store.setHandoffSession(handoff.id, 'synthetic-session');
  return { handoff, requestId };
}

function authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests = 1 } = {}) {
  const authorizationId = 'synthetic-native-authorization';
  const provider = 'synthetic-provider';
  const model = 'synthetic-model';
  store.db.prepare(`INSERT INTO workbench_native_text_authorizations
    (authorization_id,handoff_id,employee_id,snapshot_digest,instructions_digest,model_selection_json,provider_id,model_id,
      archive_scope_digest,allow_archive_excerpts,target_attribution_scope_digest,target_attribution_scope_json,
      max_model_requests,model_requests,expires_at,revoked_at,issued_at)
    VALUES(?,?,?,?,?,?,?,?,NULL,0,NULL,NULL,10,?, ?,NULL,?)`)
    .run(authorizationId, handoff.id, handoff.agentId, 'a'.repeat(64), 'b'.repeat(64),
      JSON.stringify({ source: 'dsh-default', selection: null }), provider, model, modelRequests,
      Date.now() + 60_000, new Date().toISOString());
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_prompt_intent_at=?,
    execution_prompt_intent_authorization_id=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=? WHERE id=?`)
    .run(new Date().toISOString(), authorizationId, 'synthetic-session', requestId, handoff.id);
  return { authorizationId, handoffId: handoff.id, sessionId: 'synthetic-session', requestId, provider, model };
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('task telemetry', () => {
  it('renders execution duration for a query without a queue record', () => {
    const markup = renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: { execution: {
      status: 'completed', startedAt: '2026-11-15T01:00:02.000Z', completedAt: '2026-11-15T01:00:05.000Z',
    } } }));
    expect(markup).toContain('本次执行耗时');
    expect(markup).toContain('3.0 秒');
    expect(markup).not.toContain('含排队');
  });

  it('splits a finished task into queue wait and execution, while retaining elapsed time from admission', () => {
    const markup = renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: { id: 'task', execution: {
      status: 'completed', queue: { requestedAt: '2026-11-15T01:00:00.000Z' },
      startedAt: '2026-11-15T01:01:30.000Z', completedAt: '2026-11-15T01:01:38.000Z',
    } } }));
    expect(markup).toContain('<dt>任务排队</dt><dd>1 分 30.0 秒</dd>');
    expect(markup).toContain('<dt>本次执行耗时</dt><dd>8.0 秒</dd>');
    expect(markup).toContain('<dt>任务总耗时（含排队）</dt><dd>1 分 38.0 秒</dd>');
  });

  it('does not present the cancellation row for a never-started task as queue admission', async () => {
    const store = openStore();
    const card = store.saveCard({ title: '未启动取消合成卡' });
    const agent = await store.createAgent({ name: '取消流程合成 Agent' });
    const pending = store.createHandoff({ requestId: randomUUID(), goal: '未排队即取消', cardId: card.id, agentId: agent.id });
    expect(pending.execution.queue).toBeNull();
    const handoff = store.cancelQueuedHandoff(pending.id);
    expect(handoff.execution).toMatchObject({ status: 'cancelled', startedAt: null, queue: { requestedAt: expect.any(String) } });
    expect(buildTaskDiagnostics({ handoff }).queueEvidence).toBeNull();
    const markup = renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff }));
    expect(markup).toContain('<dt>任务排队</dt><dd>启动前已取消，时长未记录</dd>');
    expect(markup).not.toContain('任务总耗时（含排队）');
  });

  it('keeps request timing when the full execution duration cannot be established', () => {
    const markup = renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: { id: 'old-task', execution: {
      status: 'completed', telemetry: { requestStartedAt: '2026-11-15T01:01:32.000Z' }, completedAt: '2026-11-15T01:01:38.000Z',
    } } }));
    expect(markup).toContain('<dt>本次执行耗时</dt><dd>未记录</dd>');
    expect(markup).toContain('<dt>请求到终态（未记录可见回复）</dt><dd>6.0 秒</dd>');
  });

  it('shows the long request phase when execution ends without visible output', () => {
    const execution = {
      status: 'failed', queue: { requestedAt: '2026-11-15T01:00:00.000Z' }, startedAt: '2026-11-15T01:00:02.000Z',
      telemetry: { requestStartedAt: '2026-11-15T01:00:04.000Z', firstVisibleAt: null }, completedAt: '2026-11-15T01:02:04.000Z',
    };
    const render = (record) => renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: { id: 'task', execution: record } }));
    expect(render(execution)).toContain('耗时最长的已记录阶段 · 请求到终态（未记录可见回复） · 2 分 0.0 秒');
    expect(render({ ...execution, status: 'interrupted' })).toContain('耗时最长的已记录阶段 · 请求到中断记录（未记录可见回复）');
    expect(render({ status: 'cancelled', queue: execution.queue })).not.toContain('等待执行');
  });

  it('does not attribute another user message in the target turn to this task', async () => {
    const firstVisible = vi.fn();
    const complete = vi.fn();
    const interrupt = vi.fn();
    const collect = createEventCollector({ requestId: 'target-request', snapshot: {}, firstVisible, complete, interrupt, fail: vi.fn() });
    await collect({ type: 'turn/start', data: { turn: 4 } });
    await collect({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'target-request' } } });
    await collect({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'foreign-request' } } });
    await collect({ type: 'assistant/message', data: { turn: 4, message: { content: [{ type: 'text', text: 'foreign reply' }] } } });
    await collect({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } });
    expect(firstVisible).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
  it('accepts only explicit OpenAI-compatible usage counters and does not infer counts', () => {
    expect(normalizeLocalTextUsage({ usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } }))
      .toEqual({ source: 'openai-compatible-local', inputTokens: 12, outputTokens: 7, totalTokens: 19 });
    expect(normalizeLocalTextUsage({ choices: [{ message: { content: 'many words' } }] })).toBeNull();
    expect(normalizeLocalTextUsage({ usage: { prompt_tokens: 12, completion_tokens: '7', total_tokens: 19 } })).toBeNull();
  });

  it('normalizes only the DSH counters declared by the standard usage chunk', () => {
    expect(normalizeDshStreamUsage({ inputTokens: 12, outputTokens: 7, totalTokens: 19, cacheReadTokens: 2,
      reasoningTokens: 4, providerExtra: 100 })).toEqual({ inputTokens: 12, outputTokens: 7, totalTokens: 19,
      cacheReadTokens: 2, reasoningTokens: 4 });
    expect(normalizeDshStreamUsage({ inputTokens: 12, outputTokens: '7' })).toBeNull();
    expect(normalizeDshStreamUsage({ inputTokens: 12, outputTokens: 7, cacheWriteTokens: -1 })).toBeNull();
    expect(normalizeDshStreamUsage({ inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 7 })).toBeNull();
    expect(normalizeDshStreamUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })).toBeNull();
    expect(normalizeDshStreamUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 7 }))
      .toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 7 });
  });

  it('persists current-request Native attempts, keeps duplicate usage ambiguous, and exposes partial subtotals', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId);
    const first = { ...binding, modelRequest: 1 };
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-attempt-1', binding: first, modelQueueMilliseconds: 125 })).toBe(true);
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-attempt-1', binding: first, modelQueueMilliseconds: 900 })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-attempt-1', { inputTokens: 12, outputTokens: 7, totalTokens: 19 })).toBe(true);
    expect(store.finishNativeModelUsageAttempt('synthetic-attempt-1', { finish: 'completed' })).toBe(true);
    store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=2 WHERE authorization_id=?')
      .run(binding.authorizationId);
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-attempt-2', binding: { ...binding, modelRequest: 2 } })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-attempt-2', { inputTokens: 5, outputTokens: 3, totalTokens: 8 })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-attempt-2', { inputTokens: 5, outputTokens: 3, totalTokens: 8 })).toBe(true);
    expect(store.finishNativeModelUsageAttempt('synthetic-attempt-2', { finish: 'completed' })).toBe(true);
    const saved = store.getHandoff(handoff.id).execution.telemetry;
    const grouped = store.getNativeTaskTokenUsage([handoff.id, handoff.id]);
    expect(grouped.total).toEqual(grouped.byTask.get(handoff.id));
    expect(grouped.total).toMatchObject({ requests: 2, knownRequests: 1, status: 'partial',
      usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 } });
    expect(saved).toMatchObject({ sessionId: 'synthetic-session', requestId });
    expect(saved.nativeModelUsage).toMatchObject({ source: 'dsh-native-llm-stream',
      scope: 'current-execution-recorded-native-dispatches', status: 'partial', attemptCount: 2, knownAttemptCount: 1,
      usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 },
      attempts: [{ attemptIndex: 1, modelRequest: 1, status: 'reported', finish: 'completed' },
        { attemptIndex: 2, modelRequest: 2, status: 'ambiguous', finish: 'completed', usage: null }] });
    const listed = store.listHandoffs().find((task) => task.id === handoff.id);
    const html = renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: listed }));
    expect(html).toContain('1/2 有有效回执');
    expect(html).toContain('125 毫秒（1/2 次有记录）');
    const newest = store.listTaskModelRequestReceipts({ handoffId: handoff.id, limit: 1 });
    expect(newest.items).toMatchObject([{ requestId, modelRequest: 2, status: 'ambiguous', usage: null, modelQueueMilliseconds: null }]);
    const older = store.listTaskModelRequestReceipts({ handoffId: handoff.id, beforeSeq: newest.nextBeforeSeq });
    expect(older).toMatchObject({ nextBeforeSeq: null, items: [{ requestId, modelRequest: 1, modelQueueMilliseconds: 125 }] });
    expect(html).toContain('已知回执小计输入 token</dt><dd>12');
    const mobile = projectMobileStatusSnapshot({ handoffs: [listed] }, { asOf: new Date().toISOString() });
    expect(mobile.tasks[0].usage).toMatchObject({ status: 'partial', attemptCount: 2, knownAttemptCount: 1,
      inputTokens: 12, outputTokens: 7, totalTokens: 19 });
    expect(JSON.stringify(mobile)).not.toContain('synthetic-session');
    expect(JSON.stringify(mobile)).not.toContain(binding.authorizationId);
    expect(JSON.stringify(mobile)).not.toContain(binding.provider);
    const sharing = store.getMobileSharingPreview();
    expect(sharing.snapshot.tasks[0].usage).toMatchObject({ status: 'partial', attemptCount: 2,
      knownAttemptCount: 1, inputTokens: 12, outputTokens: 7, totalTokens: 19 });
    expect(JSON.stringify(sharing)).not.toContain(binding.provider);
    expect(JSON.stringify(sharing)).not.toContain(binding.authorizationId);
  });

  it('persists complete two-request receipts across reopen and sums only reported counters', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-usage-complete-'));
    const store = openStore(stateDir);
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests: 2 });
    const receipts = [
      { inputTokens: 12, outputTokens: 7, totalTokens: 19, cacheReadTokens: 2, cacheWriteTokens: 1, reasoningTokens: 4 },
      { inputTokens: 5, outputTokens: 3, totalTokens: 8, cacheReadTokens: 1, cacheWriteTokens: 2, reasoningTokens: 2 },
    ];
    for (const [index, usage] of receipts.entries()) {
      const attemptId = `synthetic-complete-attempt-${index + 1}`;
      const attemptBinding = { ...binding, modelRequest: index + 1 };
      expect(store.recordNativeModelUsageAttempt({ attemptId, binding: attemptBinding })).toBe(true);
      expect(store.recordNativeModelUsageAttempt({ attemptId, binding: attemptBinding })).toBe(true);
      expect(store.recordNativeModelUsageChunk(attemptId, usage)).toBe(true);
      expect(store.finishNativeModelUsageAttempt(attemptId, { finish: 'completed' })).toBe(true);
    }
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-foreign-attempt',
      binding: { ...binding, requestId: 'foreign-request', modelRequest: 2 } })).toBe(false);
    const beforeClose = store.getHandoff(handoff.id).execution.telemetry.nativeModelUsage;
    expect(beforeClose).toMatchObject({ status: 'complete', attemptCount: 2, knownAttemptCount: 2,
      usage: { inputTokens: 17, outputTokens: 10, totalTokens: 27, cacheReadTokens: 3,
        cacheWriteTokens: 3, reasoningTokens: 6 } });
    store.close();

    const reopened = openStore(stateDir);
    const detail = reopened.getHandoff(handoff.id);
    expect(detail.execution.telemetry.nativeModelUsage).toEqual(beforeClose);
    expect(reopened.listHandoffs()).toEqual([detail]);
  });

  it('does not derive optional total tokens from input and output counters', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId);
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-no-total-attempt', binding: { ...binding, modelRequest: 1 } })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-no-total-attempt', { inputTokens: 12, outputTokens: 7 })).toBe(true);
    expect(store.finishNativeModelUsageAttempt('synthetic-no-total-attempt', { finish: 'completed' })).toBe(true);
    expect(store.getHandoff(handoff.id).execution.telemetry.nativeModelUsage)
      .toMatchObject({ status: 'complete', knownAttemptCount: 1, usage: { inputTokens: 12, outputTokens: 7 } });
    expect(store.getHandoff(handoff.id).execution.telemetry.nativeModelUsage.usage).not.toHaveProperty('totalTokens');
  });

  it('does not call the recorded requests complete when a tail authorization receipt was not saved', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests: 2 });
    expect(store.getHandoff(handoff.id).execution.telemetry.nativeModelUsage).toMatchObject({ status: 'unknown', attemptCount: 0,
      authorizationCoverage: { usedRequests: 2, maxRequests: 10, recordedReceipts: 0 } });
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-attempt-1', binding: { ...binding, modelRequest: 1 } })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-attempt-1', { inputTokens: 12, outputTokens: 7 })).toBe(true);
    expect(store.finishNativeModelUsageAttempt('synthetic-attempt-1', { finish: 'completed' })).toBe(true);
    const detail = store.getHandoff(handoff.id);
    expect(detail.execution.telemetry.nativeModelUsage).toMatchObject({ status: 'partial', attemptCount: 1, knownAttemptCount: 1,
      authorizationCoverage: { usedRequests: 2, maxRequests: 10, recordedReceipts: 1 } });
    const markup = renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: detail }));
    expect(markup).toContain('本次执行绑定的授权已计 2/10 次请求');
    expect(markup).toContain('尚有 1 次缺少本机回执，具体轮次待核对');
    expect(JSON.stringify(store.getMobileSharingPreview())).not.toContain('authorizationCoverage');
  });

  it('does not expose a complete summary when safe-integer receipt sums overflow', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests: 2 });
    for (const [index, inputTokens] of [Number.MAX_SAFE_INTEGER, 1].entries()) {
      const attemptId = `synthetic-attempt-${index + 1}`;
      expect(store.recordNativeModelUsageAttempt({ attemptId, binding: { ...binding, modelRequest: index + 1 } })).toBe(true);
      expect(store.recordNativeModelUsageChunk(attemptId, { inputTokens, outputTokens: 1 })).toBe(true);
      expect(store.finishNativeModelUsageAttempt(attemptId, { finish: 'completed' })).toBe(true);
    }
    expect(store.getHandoff(handoff.id).execution.telemetry.nativeModelUsage)
      .toMatchObject({ status: 'partial', attemptCount: 2, knownAttemptCount: 2, usage: null });
  });

  it('returns unknown telemetry for a new execution request without reusing old request receipts', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId);
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-attempt-1', binding: { ...binding, modelRequest: 1 } })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-attempt-1', { inputTokens: 12, outputTokens: 7 })).toBe(true);
    expect(store.finishNativeModelUsageAttempt('synthetic-attempt-1', { finish: 'completed' })).toBe(true);
    const nextRequestId = 'synthetic-next-request';
    store.db.prepare(`UPDATE workbench_handoffs SET execution_request_id=?,execution_prompt_intent_request_id=? WHERE id=?`)
      .run(nextRequestId, nextRequestId, handoff.id);
    expect(store.getHandoff(handoff.id).execution.telemetry).toMatchObject({
      sessionId: 'synthetic-session', requestId: nextRequestId,
      nativeModelUsage: { status: 'unknown', attemptCount: 0, knownAttemptCount: 0, usage: null, attempts: [] },
    });
  });

  it('keeps handoff and workspace reads available when the observational receipt read fails', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    authorizeUsageReceiptFixture(store, handoff, requestId);
    store.db.exec('DROP TABLE workbench_native_model_usage_receipts');
    const detail = store.getHandoff(handoff.id);
    expect(detail).toMatchObject({ id: handoff.id, execution: { status: 'running', requestId } });
    expect(detail.execution.telemetry.nativeModelUsage)
      .toMatchObject({ status: 'unknown', attemptCount: 0, knownAttemptCount: 0, usage: null });
    expect(store.listHandoffs()).toEqual([detail]);
  });

  it('isolates a malformed stored receipt from other receipts and preserves the known subtotal', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const binding = authorizeUsageReceiptFixture(store, handoff, requestId, { modelRequests: 2 });
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-attempt-1', binding: { ...binding, modelRequest: 1 } })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-attempt-1', { inputTokens: 12, outputTokens: 7 })).toBe(true);
    expect(store.finishNativeModelUsageAttempt('synthetic-attempt-1', { finish: 'completed' })).toBe(true);
    store.db.prepare(`UPDATE workbench_native_model_usage_receipts SET usage_json='{' WHERE attempt_id=?`)
      .run('synthetic-attempt-1');
    expect(store.recordNativeModelUsageAttempt({ attemptId: 'synthetic-attempt-2', binding: { ...binding, modelRequest: 2 } })).toBe(true);
    expect(store.recordNativeModelUsageChunk('synthetic-attempt-2', { inputTokens: 3, outputTokens: 4 })).toBe(true);
    expect(store.finishNativeModelUsageAttempt('synthetic-attempt-2', { finish: 'completed' })).toBe(true);
    const detail = store.getHandoff(handoff.id);
    expect(detail).toMatchObject({ id: handoff.id, execution: { status: 'running', requestId } });
    expect(detail.execution.telemetry.nativeModelUsage).toMatchObject({ status: 'partial', attemptCount: 2, knownAttemptCount: 1,
      usage: { inputTokens: 3, outputTokens: 4 }, attempts: [{ status: 'invalid', usage: null }, { status: 'reported' }],
      authorizationCoverage: { usedRequests: 2, maxRequests: 10, recordedReceipts: 2 } });
    expect(store.listTaskModelRequestReceipts({ handoffId: handoff.id }).items).toMatchObject([
      { modelRequest: 2, status: 'reported' }, { modelRequest: 1, status: 'invalid', usage: null },
    ]);
    expect(store.listHandoffs()).toEqual([detail]);
  });

  it('stores timing and usage only on the exact task session/request and projects it after readback', async () => {
    const store = openStore();
    const { handoff, requestId } = await createBoundTask(store);
    const start = '2026-11-15T01:00:00.000Z';
    const first = '2026-11-15T01:00:02.000Z';
    expect(store.recordHandoffTelemetry(handoff.id, 'foreign-session', requestId, { requestStartedAt: start })).toBe(false);
    expect(store.recordHandoffTelemetry(handoff.id, 'synthetic-session', 'foreign-request', { requestStartedAt: start })).toBe(false);
    expect(store.recordHandoffTelemetry(handoff.id, 'synthetic-session', requestId, { requestStartedAt: start })).toBe(true);
    expect(store.recordHandoffTelemetry(handoff.id, 'synthetic-session', requestId, { firstVisibleAt: first,
      tokenUsage: { source: 'openai-compatible-local', inputTokens: 12, outputTokens: 7, totalTokens: 19 } })).toBe(true);
    expect(store.recordHandoffTelemetry(handoff.id, 'synthetic-session', requestId, { firstVisibleAt: '2026-11-15T01:00:03.000Z' })).toBe(true);
    expect(store.getHandoff(handoff.id).execution.telemetry).toEqual({ version: 1, sessionId: 'synthetic-session', requestId,
      requestStartedAt: start, firstVisibleAt: first,
      tokenUsage: { source: 'openai-compatible-local', inputTokens: 12, outputTokens: 7, totalTokens: 19 } });
    expect(() => store.recordHandoffTelemetry(handoff.id, 'synthetic-session', requestId, {
      tokenUsage: { source: 'openai-compatible-local', inputTokens: -1, outputTokens: 7, totalTokens: 6 },
    })).toThrow('invalid-execution-token-usage');
  });

  it('adds the nullable telemetry column to an old store without changing existing handoff fields', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-task-telemetry-migration-'));
    stateDirs.push(stateDir);
    const oldStore = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(oldStore);
    const card = oldStore.saveCard({ title: 'legacy fixture', projectName: 'synthetic project' });
    const agent = await oldStore.createAgent({ name: 'legacy fixture agent', projectName: 'synthetic project' });
    const handoff = oldStore.createHandoff({ requestId: randomUUID(), goal: 'legacy task', cardId: card.id, agentId: agent.id });
    const before = oldStore.db.prepare('SELECT id,goal,status,created_at FROM workbench_handoffs WHERE id=?').get(handoff.id);
    oldStore.db.exec('ALTER TABLE workbench_handoffs DROP COLUMN execution_telemetry_json');
    oldStore.close();

    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    const columns = migrated.db.prepare('PRAGMA table_info(workbench_handoffs)').all().map((column) => column.name);
    expect(columns).toContain('execution_telemetry_json');
    expect(migrated.db.prepare('SELECT id,goal,status,created_at FROM workbench_handoffs WHERE id=?').get(handoff.id)).toEqual(before);
    expect(migrated.getHandoff(handoff.id).execution.telemetry).toBeNull();
    migrated.close();
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.getHandoff(handoff.id).execution.telemetry).toBeNull();
  });

  it('records only the first visible non-empty message in the bound DSH turn', async () => {
    const firstVisible = vi.fn();
    const complete = vi.fn();
    const collect = createEventCollector({ requestId: 'request-fixture', snapshot: {}, firstVisible, complete,
      fail: vi.fn(), interrupt: vi.fn() });
    await collect({ type: 'turn/start', data: { turn: 3 } });
    await collect({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'other-request' } } });
    await collect({ type: 'turn/end', data: { turn: 3 } });
    await collect({ type: 'turn/start', data: { turn: 4 } });
    await collect({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'request-fixture' } } });
    await collect({ type: 'assistant/message', data: { turn: 4, message: { content: [{ type: 'text', text: '  ' }] } } });
    const answer = JSON.stringify({ version: 1, summary: 'first', metrics: [] });
    await collect({ type: 'assistant/message', data: { turn: 4, message: { content: [{ type: 'text', text: answer }] } } });
    await collect({ type: 'assistant/message', data: { turn: 4, message: { content: [{ type: 'text', text: answer }] } } });
    expect(firstVisible).toHaveBeenCalledTimes(1);
    await collect({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('renders unknown values clearly and keeps queue time out of token speed', () => {
    const start = '2026-11-15T01:00:00.000Z';
    expect(elapsedMilliseconds(start, '2026-11-15T01:00:03.500Z')).toBe(3500);
    expect(elapsedMilliseconds('not-a-time', start)).toBeNull();
    const markup = renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: { execution: {
      status: 'completed', queue: { requestedAt: start }, startedAt: '2026-11-15T01:00:02.000Z', completedAt: '2026-11-15T01:00:05.000Z',
      telemetry: { sessionId: 's', requestId: 'r', requestStartedAt: '2026-11-15T01:00:02.000Z',
        firstVisibleAt: '2026-11-15T01:00:03.000Z', tokenUsage: null },
    } } }));
    expect(markup).toContain('2.0 秒');
    expect(markup).toContain('1.0 秒');
    expect(markup).toContain('5.0 秒');
    expect(markup).toContain('未提供');
    expect(markup).toContain('未测');
  });
});
