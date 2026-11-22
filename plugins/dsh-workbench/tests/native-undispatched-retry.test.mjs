import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createManagedSessionChoiceService } from '../src/host/managed-session-choice.mjs';
import { createNativeUndispatchedRetry, createUndispatchedTerminalVerifier } from '../src/host/native-undispatched-retry.mjs';

const fixtures = [];
const products = [];
afterEach(async () => {
  for (const product of products.splice(0)) await product.close();
  for (const { store, root } of fixtures.splice(0)) { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
async function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-denied-retry-'));
  const store = new WorkbenchStore(root); fixtures.push({ store, root });
  store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
  const agent = await store.createAgent({ name: 'Synthetic denied task', instructions: 'Synthetic only; no tools' });
  const card = store.saveCard({ title: 'Synthetic fixture', responsibleAgentId: agent.id });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic25', cardId: card.id, agentId: agent.id });
  const p = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: 'synthetic', model: 'synthetic' });
  const grant = store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(), provider: 'synthetic', model: 'synthetic',
    modelSelection: p.modelSelection, expectedPreviewDigest: p.previewDigest({ allowArchiveExcerpts: false }),
    snapshotDigest: p.snapshotDigest, instructionsDigest: p.instructionsDigest, expiresAt: Date.now() + 60000,
    maxModelRequests: 1, allowArchiveExcerpts: false });
  if (!options.active) store.revokeNativeTextAuthorization(handoff.id, grant.authorizationId);
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='failed',execution_session_id='synthetic-session',
    execution_request_id='synthetic-request',execution_error='historic UNKNOWN',execution_diagnostic_json=?,execution_completed_at=? WHERE id=?`)
    .run(JSON.stringify({ code: 'UNKNOWN' }), new Date().toISOString(), handoff.id);
  store.db.prepare(`INSERT INTO workbench_execution_queue(handoff_id,state,requested_at) VALUES (?,'done',?)`).run(handoff.id, new Date().toISOString());
  store.db.prepare(`INSERT INTO workbench_managed_session_execution_choices(handoff_id,employee_id,mode,native_authorization_id,chosen_at,choice_source)
    VALUES (?,?,'new',?,?,'owner')`).run(handoff.id, agent.id, grant.authorizationId, new Date().toISOString());
  store.recordAgentSession({ employeeId: agent.id, taskId: handoff.id, sessionId: 'synthetic-session',
    stage: 'active', scopeDigest: 'b'.repeat(64), modelSelection: { source: 'dsh-default', selection: null } });
  const evidence = { sessionId: 'synthetic-session', requestId: 'synthetic-request', terminalReason: 'error',
    errorCode: 'native-text-model-request-not-authorized', terminalSeq: 12, sourceEvidenceDigest: 'a'.repeat(64) };
  const service = createNativeUndispatchedRetry({ store, isOwnerAction: options.owner ?? (() => true),
    verifyTerminal: options.verify ?? (async () => evidence) });
  return { store, root, handoff, grant, evidence, service };
}

describe('explicit retry preparation after a Native admission denial', () => {
  it('keeps the original task and immutable old failure evidence, and requires a fresh grant before any dispatch', async () => {
    const { store, handoff, grant, service } = await fixture();
    const before = store.getHandoff(handoff.id);
    const preview = await service.preview(handoff.id);
    expect(store.getHandoff(handoff.id)).toEqual(before);
    const input = { handoffId: handoff.id, expectedPreviewDigest: preview.previewDigest, reviewed: true };
    const receipt = await service.prepare(input);
    expect(receipt).toMatchObject({ handoffId: handoff.id, started: false, alreadyPrepared: false });
    const current = store.getHandoff(handoff.id);
    expect(current.id).toBe(before.id);
    expect(current.requestId).toBe(before.requestId);
    expect(current.snapshot).toEqual(before.snapshot);
    expect(current.execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null, queue: null });
    const history = store.db.prepare('SELECT * FROM workbench_native_undispatched_retry_receipts').get();
    expect(JSON.parse(history.previous_execution_json)).toEqual(before.execution);
    expect(JSON.parse(history.terminal_evidence_json)).toEqual(preview.terminalEvidence);
    expect(store.getNativeTextAuthorization(handoff.id)).toMatchObject({ authorizationId: grant.authorizationId, status: 'revoked', modelRequests: 0 });
    expect(() => store.assertExecutionIsolation({ handoffId: handoff.id, phase: 'queue' })).toThrow();
    expect(await service.prepare(input)).toEqual({ receiptId: receipt.receiptId, handoffId: handoff.id, alreadyPrepared: true });
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_handoffs').get().n).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_native_undispatched_retry_receipts').get().n).toBe(1);
  });
  it('requires Owner identity for reads and writes', async () => {
    const { service, handoff } = await fixture({ owner: () => false });
    await expect(service.preview(handoff.id)).rejects.toThrow('owner-required');
    await expect(service.prepare({ handoffId: handoff.id, expectedPreviewDigest: 'a'.repeat(64), reviewed: true })).rejects.toThrow('owner-required');
  });
  it('binds a fresh explicit attempt to a new Session with an increased binding version while preserving the old Session record', async () => {
    const { store, service, handoff } = await fixture();
    const review = await service.preview(handoff.id);
    await service.prepare({ handoffId: handoff.id, expectedPreviewDigest: review.previewDigest, reviewed: true });
    const p = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: 'synthetic', model: 'synthetic' });
    store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(), provider: 'synthetic', model: 'synthetic',
      modelSelection: p.modelSelection, expectedPreviewDigest: p.previewDigest({ allowArchiveExcerpts: false }),
      snapshotDigest: p.snapshotDigest, instructionsDigest: p.instructionsDigest, expiresAt: Date.now() + 60000,
      maxModelRequests: 1, allowArchiveExcerpts: false });
    const choice = createManagedSessionChoiceService({ store, agentRegistry: { get() {} }, getHistoryState() {}, isOwnerAction: () => true });
    expect(() => store.queueHandoffExecution(handoff.id)).toThrow('native-retry-new-session-choice-required');
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'pending', queue: null, sessionId: null });
    await expect(choice.choose({ handoffId: handoff.id, mode: 'reuse', sessionId: 'synthetic-session', grantId: 'old-grant' }))
      .rejects.toThrow('native-retry-new-session-choice-required');
    await choice.choose({ handoffId: handoff.id, mode: 'new' });
    store.queueHandoffExecution(handoff.id);
    const claim = store.claimNextQueuedExecution('synthetic-new-request', 'synthetic-new-session', handoff.id);
    expect(claim.execution.status).toBe('starting');
    store.recordAgentSession({ employeeId: handoff.agentId, taskId: handoff.id, sessionId: 'synthetic-new-session',
      stage: 'active', scopeDigest: 'b'.repeat(64), modelSelection: { source: 'dsh-default', selection: null } });
    const states = store.getAgentSessionState({ taskId: handoff.id });
    expect(states.find((item) => item.sessionId === 'synthetic-new-session')).toMatchObject({ isCurrent: true, bindingVersion: 2 });
    expect(states.find((item) => item.sessionId === 'synthetic-session')).toMatchObject({ isCurrent: false, stage: 'terminal' });
    expect(service.history(handoff.id)[0].previousExecution).toMatchObject({ sessionId: 'synthetic-session', status: 'failed' });
    expect(store.getNativeTextAuthorization(handoff.id).modelRequests).toBe(0);
  });
  it('blocks preparation while any old grant is active', async () => {
    const { service, handoff } = await fixture({ active: true });
    await expect(service.preview(handoff.id)).rejects.toThrow('unused-inactive-grants-required');
  });
  it('pauses a legacy queue entry without claiming a Session and leaves the next valid task runnable', async () => {
    const { store, service, handoff } = await fixture();
    const review = await service.preview(handoff.id);
    await service.prepare({ handoffId: handoff.id, expectedPreviewDigest: review.previewDigest, reviewed: true });
    const other = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic next task', cardId: handoff.cardId, agentId: handoff.agentId });
    for (const task of [handoff, other]) {
      const preview = store.previewNativeTextAuthorization({ handoffId: task.id, provider: 'synthetic', model: 'synthetic' });
      store.issueNativeTextAuthorization({ handoffId: task.id, authorizationId: randomUUID(), provider: 'synthetic', model: 'synthetic',
        modelSelection: preview.modelSelection, expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }),
        snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest, expiresAt: Date.now() + 60_000,
        maxModelRequests: 1, allowArchiveExcerpts: false });
    }
    const oldQueue = vi.spyOn(store, 'hasUndispatchedRetryReceipt').mockReturnValue(false);
    try { store.queueHandoffExecution(handoff.id); } finally { oldQueue.mockRestore(); }
    store.queueHandoffExecution(other.id);

    expect(store.claimNextQueuedExecution('legacy-request', 'legacy-session', handoff.id)).toBeNull();
    expect(store.getHandoff(handoff.id).execution).toMatchObject({ status: 'queued_paused', sessionId: null, requestId: null,
      queue: { state: 'queued_paused', pauseReason: '旧队列中尚未由负责人选择新会话；任务未启动' } });
    expect(store.getNativeTextAuthorization(handoff.id).modelRequests).toBe(0);
    expect(service.history(handoff.id)[0].previousExecution.sessionId).toBe('synthetic-session');
    expect(store.claimNextQueuedExecution('next-request', 'next-session', other.id)?.id).toBe(other.id);
    expect(store.cancelQueuedHandoff(handoff.id).execution).toMatchObject({ status: 'cancelled', sessionId: null, requestId: null });
    expect(service.history(handoff.id)).toHaveLength(1);
  });
  it('does not infer a zero-dispatch failure from a stored UNKNOWN error', async () => {
    const { service, handoff } = await fixture({ verify: async () => ({ errorCode: 'UNKNOWN' }) });
    await expect(service.preview(handoff.id)).rejects.toThrow('explicit-admission-denial-proof-required');
  });
  it('rejects a receipt for another request', async () => {
    const { service, handoff } = await fixture({ verify: async () => ({ sessionId: 'synthetic-session', requestId: 'other',
      terminalReason: 'error', errorCode: 'native-text-model-request-not-authorized', terminalSeq: 12, sourceEvidenceDigest: 'a'.repeat(64) }) });
    await expect(service.preview(handoff.id)).rejects.toThrow('explicit-admission-denial-proof-required');
  });
  it('preserves previously spent request counts and refuses to reset them', async () => {
    const { store, service, handoff } = await fixture();
    store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=1 WHERE handoff_id=?').run(handoff.id);
    await expect(service.preview(handoff.id)).rejects.toThrow('unused-inactive-grants-required');
    expect(store.getNativeTextAuthorization(handoff.id).modelRequests).toBe(1);
    expect(store.getHandoff(handoff.id).execution.status).toBe('failed');
  });
  it.each(['completed', 'running', 'interrupted', 'pending'])('refuses to reset a %s task', async (status) => {
    const { store, service, handoff } = await fixture();
    store.db.prepare('UPDATE workbench_handoffs SET execution_status=? WHERE id=?').run(status, handoff.id);
    await expect(service.preview(handoff.id)).rejects.toThrow('failed-native-task-required');
    expect(store.getHandoff(handoff.id).execution.status).toBe(status);
  });
  it('refuses a reused session and does not alter its assignment', async () => {
    const { store, service, handoff } = await fixture();
    store.db.prepare("UPDATE workbench_managed_session_execution_choices SET mode='reuse' WHERE handoff_id=?").run(handoff.id);
    await expect(service.preview(handoff.id)).rejects.toThrow('reused-session-unsupported');
    expect(store.getManagedSessionExecutionChoice(handoff.id).mode).toBe('reuse');
  });
  it('rejects stale approval without mutating the previous failure', async () => {
    const { store, service, handoff } = await fixture();
    const p = await service.preview(handoff.id);
    store.db.prepare('UPDATE workbench_handoffs SET execution_error=? WHERE id=?').run('new terminal evidence', handoff.id);
    await expect(service.prepare({ handoffId: handoff.id, expectedPreviewDigest: p.previewDigest, reviewed: true })).rejects.toThrow('preview-stale');
    expect(store.getHandoff(handoff.id).execution.error).toBe('new terminal evidence');
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_native_undispatched_retry_receipts').get().n).toBe(0);
  });
  it('exposes Owner-only preparation and history through the installed product action contract', async () => {
    const { store, root, handoff } = await fixture();
    ensureDefaultOrganization(store);
    const events = [
      { seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', source: { kind: 'user', rpcId: 'synthetic-request' } }] } },
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'native-text-model-request-not-authorized' } } } },
    ];
    const product = await createDesktopProduct({ store, stateDir: root, sessionController: {
      async *follow() { yield { type: 'snapshot', cursor: 2, hasMore: false, records: events.map((event) => ({ event })) }; },
    }, getModelCatalog: async () => ({ default: { provider: 'synthetic', model: 'synthetic' }, groups: [] }) });
    products.push(product);
    expect(() => product.actions.listUndispatchedNativeRetryHistory(handoff.id)).toThrow('owner-required');
    const preview = await product.invokeOwnerAction('previewUndispatchedNativeRetry', [handoff.id]);
    const prepared = await product.invokeOwnerAction('prepareUndispatchedNativeRetry', [{ handoffId: handoff.id,
      expectedPreviewDigest: preview.previewDigest, reviewed: true }]);
    expect(prepared.started).toBe(false);
    expect(product.invokeOwnerAction('listUndispatchedNativeRetryHistory', [handoff.id])).toMatchObject([
      { receiptId: prepared.receiptId, handoffId: handoff.id, previewDigest: preview.previewDigest,
        previousExecution: { status: 'failed', error: 'historic UNKNOWN' } },
    ]);
    expect(store.getHandoff(handoff.id).execution.status).toBe('pending');
    expect(store.getNativeTextAuthorization(handoff.id).status).toBe('revoked');
  });
});

describe('read-only SDK terminal proof for an undispatched retry', () => {
  const input = { handoffId: 'synthetic-task', snapshot: {}, execution: { sessionId: 'synthetic-session', requestId: 'synthetic-request' } };
  const events = () => [
    { seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', source: { kind: 'user', rpcId: 'synthetic-request' } }] } },
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'native-text-model-request-not-authorized' } } } },
  ];
  function reader(records, extra = {}) {
    let closed = false;
    const verify = createUndispatchedTerminalVerifier({ sessionController: {
      async *follow(_options, signal) {
        try { yield { type: 'snapshot', cursor: records.length - 1, hasMore: false, records: records.map((event) => ({ event })), ...extra }; }
        finally { closed = signal.aborted; }
      },
    } });
    return { verify, closed: () => closed };
  }
  it('reuses the current collector for an inbox-bound error before user/message and closes the reader', async () => {
    const r = reader(events());
    expect(await r.verify(input)).toMatchObject({ sessionId: 'synthetic-session', requestId: 'synthetic-request', terminalSeq: 2,
      terminalReason: 'error', errorCode: 'native-text-model-request-not-authorized' });
    expect(r.closed()).toBe(true);
  });
  it('rejects partial history, sequence gaps, ambiguous requests and a later event', async () => {
    await expect(reader(events(), { hasMore: true }).verify(input)).rejects.toThrow('complete-short-history-required');
    const gap = events(); gap[1].seq = 8;
    await expect(reader(gap).verify(input)).rejects.toThrow('history-gap-or-duplicate');
    const ambiguous = events(); ambiguous[0].data.inserted.push({ role: 'user', source: { kind: 'user', rpcId: 'another' } });
    await expect(reader(ambiguous).verify(input)).rejects.toThrow('admission-denial-proof-required');
    const later = events(); later.push({ seq: 3, type: 'turn/start', data: { turn: 2 } });
    await expect(reader(later).verify(input)).rejects.toThrow('admission-denial-proof-required');
  });
  it('refuses unrelated failures even when the stored task has no usage', async () => {
    const other = events(); other[2].data.reason.error.message = 'provider timeout';
    await expect(reader(other).verify(input)).rejects.toThrow('admission-denial-proof-required');
    await expect(reader(events()).verify({ ...input, execution: { ...input.execution, requestId: 'other' } })).rejects.toThrow('admission-denial-proof-required');
  });
});
