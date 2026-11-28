import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { digestReviewResult, loadReviewerPublicKeys, independentReviewPayload } from '../src/host/review-verification.mjs';
import { createReviewRequestInput, decideReviewRequestInput, independentReviewInput } from '../src/client/schemas.mjs';
import { todoBadgeCount } from '../src/client/workspace-navigation.mjs';
import { DailyReport, HandoffReviewPanel } from '../src/client/WorkspacePages.jsx';

const temporary = [];
const stores = [];

function openStore(reviewers = new Map()) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-review-queue-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, { reviewers, syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}

function closeStore(store) {
  store.close();
  stores.splice(stores.indexOf(store), 1);
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

async function createCompletedHandoff(store, summary = '已核验业务结果') {
  const card = store.saveCard({ title: '复核测试卡', projectName: '复核测试项目' });
  const agent = await store.createAgent({ name: '复核测试 Agent', projectName: '复核测试项目' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: '生成待复核结果', cardId: card.id, agentId: agent.id });
  const sessionId = `session-${randomUUID()}`;
  store.claimHandoffExecution(handoff.id, `request-${randomUUID()}`);
  store.setHandoffSession(handoff.id, sessionId);
  store.markHandoffRunning(handoff.id);
  const completed = store.completeHandoffExecution(handoff.id, sessionId, { summary, metrics: [] });
  return { card, handoff: completed, sessionId };
}

function signReview(request, input, privateKey) {
  const payload = independentReviewPayload(request, input);
  return sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64url');
}

describe('host review request queue', () => {
  it('rejects an outdated result digest before creating a review and accepts the exact replay', async () => {
    const { store } = openStore();
    const { handoff, sessionId } = await createCompletedHandoff(store);
    const expectedResultDigest = digestReviewResult(handoff.id, sessionId, handoff.execution.result);
    const input = { handoffId: handoff.id, risk: 'important', rationale: 'Original result',
      expectedResultDigest };
    const update = store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?');
    update.run(JSON.stringify({ ...handoff.execution.result, summary: 'New result in the same session' }), handoff.id);
    expect(() => store.createReviewRequest(input)).toThrow('review-result-stale');
    expect(store.listReviewRequests()).toEqual([]);
    update.run(JSON.stringify(handoff.execution.result), handoff.id);
    const request = store.createReviewRequest(input);
    expect(request.resultDigest).toBe(expectedResultDigest);
    expect(store.createReviewRequest(input)).toEqual(request);
  });

  it('reuses an unchanged result digest and rechecks the exact stored result on every summary read', async () => {
    const { store } = openStore();
    const { handoff } = await createCompletedHandoff(store);
    const request = store.createReviewRequest({ handoffId: handoff.id, risk: 'important', rationale: 'Synthetic review' });
    const raw = store.db.prepare('SELECT execution_result_json AS result FROM workbench_handoffs WHERE id=?').get(handoff.id).result;
    const parse = vi.spyOn(JSON, 'parse');
    const summary = () => store.listReviewRequests({ summary: true })[0];
    const parsedOriginal = () => parse.mock.calls.filter(([text]) => text === raw).length;
    const external = new DatabaseSync(store.databasePath);
    try {
      expect(summary()).not.toHaveProperty('resultBinding');
      expect(parsedOriginal()).toBe(1);
      external.prepare('UPDATE workbench_execution_settings SET max_concurrent=2 WHERE singleton=1').run();
      expect(summary()).not.toHaveProperty('resultBinding');
      expect(parsedOriginal()).toBe(1);

      const update = store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?');
      store.db.exec('BEGIN');
      try {
        update.run('{invalid', handoff.id);
        expect(summary()).toMatchObject({ resultBinding: 'stale' });
      } finally { store.db.exec('ROLLBACK'); }
      expect(summary()).not.toHaveProperty('resultBinding');
      expect(parsedOriginal()).toBe(1);

      const changed = JSON.stringify({ summary: 'Changed in another connection', metrics: [] });
      external.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?').run(changed, handoff.id);
      expect(summary()).toMatchObject({ resultBinding: 'stale' });
      expect(() => store.decideReviewRequest({ id: request.id, decision: 'accept', reason: 'Old result' })).toThrow('review-result-stale');
      update.run(raw, handoff.id);
      expect(summary()).not.toHaveProperty('resultBinding');
      expect(parsedOriginal()).toBe(2);
    } finally {
      parse.mockRestore();
      external.close();
    }
  });

  it('keeps global review state readable while limiting full evidence to the selected card', async () => {
    const key = generateKeyPairSync('ed25519');
    const reviewerId = 'reviewer.scope';
    const publicKeyPem = key.publicKey.export({ type: 'spki', format: 'pem' });
    const { store } = openStore(loadReviewerPublicKeys(JSON.stringify([{ reviewerId, publicKeyPem }])));
    const first = await createCompletedHandoff(store, 'Current acceptance');
    const other = await createCompletedHandoff(store, 'Other card signed review');
    const broken = await createCompletedHandoff(store, 'Unreadable saved result');
    const pending = store.createReviewRequest({ handoffId: first.handoff.id, risk: 'important', rationale: 'Owner decision' });
    const draft = store.createReviewRequest({ handoffId: other.handoff.id, risk: 'ordinary', rationale: 'Independent review', authorizationRef: 'fixture' });
    const decision = { reviewerId, decision: 'accept', evidence: 'Signed evidence visible in task details' };
    const signed = store.submitIndependentReview({ id: draft.id, ...decision, signature: signReview(draft, decision, key.privateKey) });
    const stale = store.createReviewRequest({ handoffId: broken.handoff.id, risk: 'important', rationale: 'Legacy outcome' });
    store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?').run('{invalid', broken.handoff.id);
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const Remote = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const remote = new Remote({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    const read = async (method, ...args) => (await remote.invokeProductAction({ method, args })).value;
    const byId = (workspace, id) => workspace.reviewRequests.find(request => request.id === id);

    const overview = await read('getWorkspaceOverview');
    const full = await remote.getWorkspace();
    expect(overview.reviewRequests.map(request => request.id)).toEqual(full.reviewRequests.map(request => request.id));
    expect(todoBadgeCount(overview.overviewHandoffs, overview.reviewRequests)).toBe(1);
    expect(byId(overview, pending.id)).toMatchObject({ status: 'pending_user', rationale: 'Owner decision' });
    expect(byId(overview, stale.id)).toMatchObject({ resultBinding: 'stale', rationale: 'Legacy outcome' });
    expect(byId(overview, signed.id)).toMatchObject({ handoffId: other.handoff.id, status: 'accepted' });
    expect(byId(overview, signed.id)).not.toHaveProperty('reviewEvidence');
    expect(byId(overview, signed.id)).not.toHaveProperty('reviewSignature');
    expect(byId(overview, signed.id)).not.toHaveProperty('reason');
    expect(byId(overview, signed.id)).not.toHaveProperty('resultBinding');
    expect(byId(full, signed.id)).toEqual(signed);
    expect(byId(await remote.invokeBrowserBridge('getWorkspace', []), signed.id)).toEqual(signed);

    const unrelated = await read('getWorkspaceDetail', first.card.id);
    expect(byId(unrelated, pending.id)).toEqual(pending);
    expect(byId(unrelated, signed.id)).toEqual(byId(overview, signed.id));
    const selected = await read('getWorkspaceDetail', other.card.id);
    expect(byId(selected, signed.id)).toEqual(signed);
    expect(byId(await read('getWorkspaceDetail', null), signed.id)).toEqual(byId(overview, signed.id));

    store.db.prepare('UPDATE workbench_handoffs SET execution_session_id=? WHERE id=?').run('different-session', first.handoff.id);
    const changed = await read('getWorkspaceOverview', overview.workspaceRevision);
    expect(byId(changed, pending.id)).toMatchObject({ resultBinding: 'stale' });
    expect(todoBadgeCount(changed.overviewHandoffs, changed.reviewRequests)).toBe(0);
  });

  it('migrates older storage without changing handoffs and keeps review requests across reopen', async () => {
    const { store, stateDir } = openStore();
    const { card, handoff } = await createCompletedHandoff(store);
    closeStore(store);
    const db = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    db.exec('DROP TABLE workbench_review_requests');
    db.close();

    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    expect(migrated.getCard(card.id).title).toBe('复核测试卡');
    expect(migrated.getHandoff(handoff.id).execution.status).toBe('completed');
    expect(migrated.listReviewRequests()).toEqual([]);
    const request = migrated.createReviewRequest({ handoffId: handoff.id, risk: 'important', rationale: '可能影响经营安排', authorizationRef: null });
    expect(request.status).toBe('pending_user');
    closeStore(migrated);

    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.listReviewRequests()).toEqual([request]);
    expect(reopened.getHandoff(handoff.id).execution.status).toBe('completed');
  });

  it('migrates an existing review table without escalation columns and preserves its authorization history', async () => {
    const { store, stateDir } = openStore();
    const completed = await createCompletedHandoff(store);
    const request = store.createReviewRequest({ handoffId: completed.handoff.id, risk: 'ordinary', rationale: '迁移前理由', authorizationRef: 'ticket-before-migration' });
    closeStore(store);
    const db = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    db.exec('ALTER TABLE workbench_review_requests DROP COLUMN escalated_at; ALTER TABLE workbench_review_requests DROP COLUMN escalation_reason');
    db.close();
    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    expect(migrated.listReviewRequests()[0]).toMatchObject({ id: request.id, status: 'pending_review', rationale: '迁移前理由', authorizationRef: 'ticket-before-migration', originalRisk: null, escalationReason: null });
    const upgraded = migrated.createReviewRequest({ handoffId: request.handoffId, risk: 'important', rationale: '迁移后升级原因', escalateRequestId: request.id });
    expect(upgraded).toMatchObject({ id: request.id, status: 'pending_user', originalRisk: 'ordinary', rationale: '迁移前理由', authorizationRef: 'ticket-before-migration', escalationReason: '迁移后升级原因' });
  });

  it('routes risks correctly, requires ordinary authorization basis, and makes identical creation idempotent', async () => {
    const { store } = openStore();
    const ordinaryHandoff = await createCompletedHandoff(store, '普通成果摘要');
    const ordinaryInput = { handoffId: ordinaryHandoff.handoff.id, risk: 'ordinary', rationale: '与既有授权范围一致', authorizationRef: 'ticket-A12' };
    const ordinary = store.createReviewRequest(ordinaryInput);
    expect(ordinary).toMatchObject({ status: 'pending_review', risk: 'ordinary', authorizationRef: 'ticket-A12', sessionId: ordinaryHandoff.sessionId, resultSummary: '普通成果摘要' });
    expect(ordinary.resultDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(store.createReviewRequest(ordinaryInput)).toEqual(ordinary);
    expect(() => store.createReviewRequest({ ...ordinaryInput, risk: 'outside_scope' })).toThrow('review-request-conflict');
    expect(() => store.createReviewRequest({ ...ordinaryInput, authorizationRef: 'different-ref' })).toThrow('review-request-conflict');
    expect(() => store.createReviewRequest({ ...ordinaryInput, authorizationRef: null })).toThrow('review-authorization-required');
    expect(() => store.decideReviewRequest({ id: ordinary.id, decision: 'accept', reason: 'owner decision' })).toThrow('review-independent-review-required');

    for (const risk of ['important', 'irreversible', 'outside_scope']) {
      const completed = await createCompletedHandoff(store, `${risk} summary`);
      const request = store.createReviewRequest({ handoffId: completed.handoff.id, risk, rationale: '需要用户评估影响', authorizationRef: null });
      expect(request.status).toBe('pending_user');
    }
  });

  it('requires a configured Ed25519 reviewer and binds signed evidence to the exact request result', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const rotatedKey = generateKeyPairSync('ed25519');
    const trusted = loadReviewerPublicKeys(JSON.stringify([
      { reviewerId: 'reviewer.alpha', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) },
      { reviewerId: 'reviewer.alpha', publicKeyPem: rotatedKey.publicKey.export({ type: 'spki', format: 'pem' }) },
    ]));
    expect(loadReviewerPublicKeys(undefined).size).toBe(0);
    expect(() => loadReviewerPublicKeys(JSON.stringify([{ reviewerId: 'reviewer.alpha', publicKeyPem: 'not-a-key' }]))).toThrow('invalid-reviewer-key-config');
    expect(() => loadReviewerPublicKeys(JSON.stringify([{ reviewerId: 'reviewer.alpha', publicKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }]))).toThrow('invalid-reviewer-key-config');
    const { store } = openStore(trusted);
    const completed = await createCompletedHandoff(store, '固定结果摘要');
    const request = store.createReviewRequest({ handoffId: completed.handoff.id, risk: 'ordinary', rationale: '已有授权范围内普通结果', authorizationRef: 'ticket-B20' });
    const review = { reviewerId: 'reviewer.alpha', decision: 'accept', evidence: '独立比对已通过' };
    expect(JSON.parse(independentReviewPayload(request, review))).toEqual(['dsh-workbench-independent-review', 1, request.id, request.handoffId, request.sessionId, request.resultDigest, request.authorizationRef, review.reviewerId, review.decision, review.evidence]);
    const input = { id: request.id, ...review, signature: signReview(request, review, privateKey) };
    expect(independentReviewInput().parse(input)).toEqual(input);
    expect(() => store.submitIndependentReview({ ...input, evidence: '内容被篡改' })).toThrow('invalid-review-signature');
    const decided = store.submitIndependentReview(input);
    expect(decided).toMatchObject({ status: 'accepted', decidedBy: 'independent', reviewerId: review.reviewerId, reviewEvidence: review.evidence, reviewSignature: input.signature, reason: review.evidence });
    expect(store.submitIndependentReview(input)).toEqual(decided);
    expect(() => store.submitIndependentReview({ ...input, decision: 'reject' })).toThrow('review-request-conflict');
    expect(decided.reviewerKeyFingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects unknown or wrong keys, stale results, and independent review of non-ordinary risks', async () => {
    const keyA = generateKeyPairSync('ed25519');
    const keyB = generateKeyPairSync('ed25519');
    const trusted = loadReviewerPublicKeys(JSON.stringify([{ reviewerId: 'reviewer.alpha', publicKeyPem: keyA.publicKey.export({ type: 'spki', format: 'pem' }) }]));
    const { store } = openStore(trusted);
    const completed = await createCompletedHandoff(store);
    const ordinary = store.createReviewRequest({ handoffId: completed.handoff.id, risk: 'ordinary', rationale: '普通核对', authorizationRef: 'ticket-C30' });
    const wrongKeyReview = { reviewerId: 'reviewer.alpha', decision: 'reject', evidence: '独立复核结论' };
    expect(() => store.submitIndependentReview({ id: ordinary.id, ...wrongKeyReview, signature: signReview(ordinary, wrongKeyReview, keyB.privateKey) })).toThrow('invalid-review-signature');
    const unknownKeyReview = { ...wrongKeyReview, reviewerId: 'reviewer.unknown' };
    expect(() => store.submitIndependentReview({ id: ordinary.id, ...unknownKeyReview, signature: signReview(ordinary, unknownKeyReview, keyB.privateKey) })).toThrow('reviewer-not-trusted');

    store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?').run(JSON.stringify({ version: 1, summary: '已替换的结果', metrics: [] }), completed.handoff.id);
    expect(() => store.submitIndependentReview({ id: ordinary.id, ...wrongKeyReview, signature: signReview(ordinary, wrongKeyReview, keyA.privateKey) })).toThrow('review-result-stale');
    expect(store.listReviewRequests()[0].status).toBe('pending_review');

    const importantHandoff = await createCompletedHandoff(store);
    const important = store.createReviewRequest({ handoffId: importantHandoff.handoff.id, risk: 'important', rationale: '重要风险必须由用户决定', authorizationRef: null });
    expect(() => store.submitIndependentReview({ id: important.id, ...wrongKeyReview, signature: signReview(important, wrongKeyReview, keyA.privateKey) })).toThrow('review-independent-not-allowed');
    store.db.prepare('UPDATE workbench_handoffs SET execution_session_id=? WHERE id=?').run(`${importantHandoff.sessionId}-changed`, importantHandoff.handoff.id);
    expect(() => store.decideReviewRequest({ id: important.id, decision: 'accept', reason: '需要业务确认' })).toThrow('review-result-stale');
  });

  it('escalates the same pending ordinary request to owner review and invalidates the old signed path', async () => {
    const key = generateKeyPairSync('ed25519');
    const trusted = loadReviewerPublicKeys(JSON.stringify([{ reviewerId: 'reviewer.alpha', publicKeyPem: key.publicKey.export({ type: 'spki', format: 'pem' }) }]));
    const { store } = openStore(trusted);
    const completed = await createCompletedHandoff(store, '升级绑定成果');
    const request = store.createReviewRequest({ handoffId: completed.handoff.id, risk: 'ordinary', rationale: '原普通复核理由', authorizationRef: 'ticket-original' });
    const review = { reviewerId: 'reviewer.alpha', decision: 'accept', evidence: '旧复核凭证' };
    const signature = signReview(request, review, key.privateKey);
    const escalation = { handoffId: completed.handoff.id, risk: 'outside_scope', rationale: '发现结果超出授权，应由用户判断', authorizationRef: request.authorizationRef, escalateRequestId: request.id };
    expect(createReviewRequestInput().parse(escalation)).toEqual(escalation);
    const upgraded = store.createReviewRequest(escalation);
    expect(upgraded).toMatchObject({ id: request.id, handoffId: request.handoffId, sessionId: request.sessionId, resultDigest: request.resultDigest, status: 'pending_user', risk: 'outside_scope', rationale: '原普通复核理由', authorizationRef: 'ticket-original', originalRisk: 'ordinary', originalRationale: '原普通复核理由', escalationReason: escalation.rationale, decidedBy: null, reviewerId: null, reviewEvidence: null, reviewSignature: null, reviewerKeyFingerprint: null });
    expect(store.createReviewRequest(escalation)).toEqual(upgraded);
    expect(() => store.createReviewRequest({ ...escalation, rationale: '改写理由' })).toThrow('review-request-conflict');
    expect(() => store.submitIndependentReview({ id: request.id, ...review, signature })).toThrow('review-independent-not-allowed');
    expect(store.decideReviewRequest({ id: request.id, decision: 'accept', reason: '用户确认后接受该结果' })).toMatchObject({ status: 'accepted', decidedBy: 'owner', originalRisk: 'ordinary', originalRationale: '原普通复核理由', authorizationRef: 'ticket-original', escalationReason: escalation.rationale });
  });

  it('rejects escalation after an ordinary request is terminal or its result becomes stale', async () => {
    const { store } = openStore();
    const completed = await createCompletedHandoff(store);
    const request = store.createReviewRequest({ handoffId: completed.handoff.id, risk: 'ordinary', rationale: '普通复核', authorizationRef: 'ticket-stable' });
    const escalation = { handoffId: completed.handoff.id, risk: 'important', rationale: '升级原因', authorizationRef: request.authorizationRef, escalateRequestId: request.id };
    store.db.prepare("UPDATE workbench_review_requests SET status='accepted',decided_at=?,decided_by='independent',reason='accepted',reviewer_id='reviewer.alpha',review_evidence='evidence',review_signature='signature',reviewer_key_fingerprint='fingerprint' WHERE id=?").run(new Date().toISOString(), request.id);
    expect(() => store.createReviewRequest(escalation)).toThrow('review-request-conflict');
  });

  it('marks same-session changed results stale in Host readback, excludes them from queues, and preserves history', async () => {
    const { store } = openStore();
    const pendingTask = await createCompletedHandoff(store, 'pending 原结果');
    const pendingUser = store.createReviewRequest({ handoffId: pendingTask.handoff.id, risk: 'important', rationale: '待用户决定', authorizationRef: null });
    expect(store.listReviewRequests().find((item) => item.id === pendingUser.id)).not.toHaveProperty('resultBinding');

    const acceptedTask = await createCompletedHandoff(store, 'accepted 原结果');
    const accepted = store.createReviewRequest({ handoffId: acceptedTask.handoff.id, risk: 'important', rationale: '已记录决定', authorizationRef: null });
    store.decideReviewRequest({ id: accepted.id, decision: 'accept', reason: '原结果确认' });

    const ordinaryTask = await createCompletedHandoff(store, 'ordinary 原结果');
    const ordinary = store.createReviewRequest({ handoffId: ordinaryTask.handoff.id, risk: 'ordinary', rationale: '待独立复核', authorizationRef: 'ticket-stable' });

    for (const [task, summary] of [[pendingTask, 'pending 新结果'], [acceptedTask, 'accepted 新结果'], [ordinaryTask, 'ordinary 新结果']]) {
      store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?')
        .run(JSON.stringify({ summary, metrics: [] }), task.handoff.id);
      const current = store.getHandoff(task.handoff.id);
      expect(current.execution.sessionId).toBe(task.sessionId);
    }

    const requests = store.listReviewRequests();
    expect(requests).toHaveLength(3);
    expect(requests.every((item) => item.resultBinding === 'stale')).toBe(true);
    expect(store.listReviewRequests({ handoffIds: [] })).toEqual([]);
    expect(store.listReviewRequests({ handoffIds: [acceptedTask.handoff.id, acceptedTask.handoff.id, 'missing-task'] }))
      .toEqual(requests.filter((item) => item.id === accepted.id));
    expect(requests.find((item) => item.id === pendingUser.id)).toMatchObject({ status: 'pending_user', resultSummary: 'pending 原结果', resultBinding: 'stale' });
    expect(requests.find((item) => item.id === accepted.id)).toMatchObject({ status: 'accepted', resultSummary: 'accepted 原结果', reason: '原结果确认', resultBinding: 'stale' });
    expect(() => store.decideReviewRequest({ id: pendingUser.id, decision: 'reject', reason: '新结果不应复用旧请求' })).toThrow('review-result-stale');
    expect(() => store.decideReviewRequest({ id: accepted.id, decision: 'accept', reason: '原结果确认' })).toThrow('review-result-stale');
    expect(() => store.submitIndependentReview({ id: ordinary.id, reviewerId: 'reviewer.alpha', decision: 'accept', evidence: '旧成果', signature: 'x'.repeat(86) })).toThrow('review-result-stale');
    expect(() => store.createReviewRequest({ handoffId: ordinaryTask.handoff.id, risk: 'important', rationale: '升级旧申请', authorizationRef: 'ticket-stable', escalateRequestId: ordinary.id })).toThrow('review-result-stale');

    const renderDetail = (task, request) => renderToStaticMarkup(React.createElement(HandoffReviewPanel, {
      handoff: store.getHandoff(task.handoff.id), reviewRequests: [request], busy: false, preview: false,
      formatDate: (value) => String(value), onCreate: async () => null, onDecide: async () => null, onSubmitIndependentReview: async () => null,
    }));
    const userDetail = renderDetail(pendingTask, requests.find((item) => item.id === pendingUser.id));
    expect(userDetail).toContain('此请求不可操作');
    expect(userDetail).not.toContain('记录接受此验收请求');
    expect(userDetail).not.toContain('记录驳回此验收请求');
    const ordinaryDetail = renderDetail(ordinaryTask, requests.find((item) => item.id === ordinary.id));
    expect(ordinaryDetail).not.toContain('提交并由 Host 验签');
    expect(ordinaryDetail).not.toContain('转交用户决定');
    const acceptedDetail = renderDetail(acceptedTask, requests.find((item) => item.id === accepted.id));
    expect(acceptedDetail).toContain('已记录接受');
    expect(acceptedDetail).toContain('原申请与既有凭证保留');

    const cards = [pendingTask.card, acceptedTask.card, ordinaryTask.card];
    const handoffs = [pendingTask, acceptedTask, ordinaryTask].map((task) => store.getHandoff(task.handoff.id));
    const report = renderToStaticMarkup(React.createElement(DailyReport, {
      cards, handoffs, reviewRequests: requests, busy: false,
      executionStatus: (status) => status, formatDate: (value) => String(value), onViewHandoff() {},
    }));
    expect(report).not.toContain('待决策');
    expect(report).not.toContain('class="review-queue-row"');
  });

  it('archives a stale request only when a new result digest is explicitly bound', async () => {
    const { store, stateDir } = openStore();
    expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_review_request_history'").get()).toBeUndefined();
    const task = await createCompletedHandoff(store, '首次成果');
    const old = store.createReviewRequest({ handoffId: task.handoff.id, risk: 'ordinary', rationale: '旧成果复核', authorizationRef: 'ticket-old' });
    store.db.prepare(`UPDATE workbench_review_requests SET status='accepted',decided_at=?,decided_by='independent',reason='旧证据',reviewer_id='reviewer.alpha',review_evidence='签名原文',review_signature='签名值',reviewer_key_fingerprint='指纹' WHERE id=?`)
      .run(new Date().toISOString(), old.id);
    store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?')
      .run(JSON.stringify({ summary: '更新成果', metrics: [] }), task.handoff.id);
    const current = store.getHandoff(task.handoff.id);
    const expectedResultDigest = digestReviewResult(task.handoff.id, task.sessionId, current.execution.result);
    expect(() => store.createReviewRequest({ handoffId: task.handoff.id, risk: 'ordinary', rationale: '新成果复核', authorizationRef: 'ticket-new' }))
      .toThrow('review-result-stale');
    const replacement = store.createReviewRequest({ handoffId: task.handoff.id, risk: 'ordinary', rationale: '新成果复核', authorizationRef: 'ticket-new', expectedResultDigest });
    expect(replacement.id).not.toBe(old.id);
    const listed = store.listReviewRequests({ handoffIds: [task.handoff.id] });
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: old.id, status: 'accepted', resultBinding: 'stale', reviewSignature: '签名值', reviewerKeyFingerprint: '指纹' }),
      expect.objectContaining({ id: replacement.id, status: 'pending_review' }),
    ]));
    expect(listed.find((item) => item.id === replacement.id)).not.toHaveProperty('resultBinding');
    expect(() => store.decideReviewRequest({ id: old.id, decision: 'accept', reason: '旧成果' })).toThrow('review-result-stale');
    expect(() => store.submitIndependentReview({ id: old.id, reviewerId: 'reviewer.alpha', decision: 'accept', evidence: '旧证据', signature: '签名值' })).toThrow('review-result-stale');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_review_requests WHERE handoff_id=?').get(task.handoff.id).count).toBe(1);
    closeStore(store);
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.listReviewRequests({ handoffIds: [task.handoff.id] }).find((item) => item.id === old.id))
      .toMatchObject({ resultBinding: 'stale', reviewSignature: '签名值', reviewerKeyFingerprint: '指纹' });
    reopened.db.prepare('DELETE FROM workbench_handoffs WHERE id=?').run(task.handoff.id);
    expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM workbench_review_request_history WHERE handoff_id=?').get(task.handoff.id).count).toBe(0);
  });

  it('allows owner decisions only for pending_user and rejects decision replay', async () => {
    const { store } = openStore();
    const completed = await createCompletedHandoff(store);
    const request = store.createReviewRequest({ handoffId: completed.handoff.id, risk: 'irreversible', rationale: '不可逆变更', authorizationRef: null });
    const decision = { id: request.id, decision: 'reject', reason: '需要业务负责人确认影响' };
    expect(decideReviewRequestInput().parse(decision)).toEqual(decision);
    expect(store.decideReviewRequest(decision)).toMatchObject({ status: 'rejected', decidedBy: 'owner', reason: decision.reason, decidedAt: expect.any(String) });
    const decided = store.decideReviewRequest(decision);
    expect(store.decideReviewRequest(decision)).toEqual(decided);
    expect(() => store.decideReviewRequest({ ...decision, decision: 'accept' })).toThrow('review-request-conflict');
  });

  it('keeps every review write behind owner Remote and exposes persisted receipts in the workspace DTO', async () => {
    const { store } = openStore();
    const completed = await createCompletedHandoff(store);
    const input = { handoffId: completed.handoff.id, risk: 'outside_scope', rationale: '超出授权范围', authorizationRef: null };
    expect(createReviewRequestInput().parse(input)).toEqual(input);
    expect(() => createReviewRequestInput().parse({ ...input, unexpected: true })).toThrow();
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.getWorkspace()).rejects.toThrow('owner-required');
    await expect(guest.createReviewRequest(input)).rejects.toThrow('owner-required');
    await expect(guest.decideReviewRequest({ id: 'missing', decision: 'reject', reason: 'reason' })).rejects.toThrow('owner-required');
    await expect(guest.submitIndependentReview({ id: 'missing', reviewerId: 'reviewer.alpha', decision: 'reject', evidence: 'evidence', signature: 'x'.repeat(86) })).rejects.toThrow('owner-required');
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    const receipt = await owner.createReviewRequest(input);
    expect((await owner.getWorkspace()).reviewRequests).toContainEqual(receipt);
    expect(await owner.decideReviewRequest({ id: receipt.id, decision: 'accept', reason: '用户确认后接受' })).toMatchObject({ status: 'accepted', decidedBy: 'owner' });
  });
});

it('keeps the CEO daily report action and date ahead of optional scheduling', () => {
  const markup = renderToStaticMarkup(React.createElement(DailyReport, {
    handoffs: [], cards: [], onRunManualPatrol() {}, onCreateSchedule() {}, onCreateCEOReview() {},
    onViewHandoff() {}, executionStatus: status => status,
    ceoManualPatrol: { analysisHandoffId: 'review-1', generatedAt: '2026-11-23T08:00:00Z', items: [] },
    ceoManualReviewHandoff: { id: 'review-1', execution: { status: 'pending' } },
  }));
  expect(markup).toMatch(/<details class="daily-report-current"><summary>定时巡查设置/);
  expect(markup.indexOf('日报日期')).toBeLessThan(markup.indexOf('立即巡查'));
  expect(markup.indexOf('日报日期')).toBeLessThan(markup.indexOf('定时巡查设置'));
  expect(markup).toContain('开启后会创建 DSH 定时提醒');
  expect(markup).toContain('创建并启用巡查 Schedule');
  expect(markup).toContain('打开 CEO 分析任务');
  expect(markup).not.toContain('创建 CEO 分析任务');
});
