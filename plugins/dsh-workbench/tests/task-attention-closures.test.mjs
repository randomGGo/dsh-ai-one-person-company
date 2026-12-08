import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';

import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createTaskAttentionClosureService } from '../src/host/task-attention-closures.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

test('task alert stays red without a receipt and closes only against a persisted owner decision', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-attention-closures-'));
  let store = new WorkbenchStore(directory);
  ensureDefaultOrganization(store);
  t.onTestFinished(() => { store?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const card = store.saveCard({ title: 'synthetic attention task', projectName: 'Synthetic Attention' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic owner attention', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
  const issue = { issueId: `github-upgrade:${handoff.id}`, kind: 'github-upgrade', handoffId: handoff.id,
    sourceRef: handoff.id, openedAt: new Date('2026-12-09T00:00:00.000Z').toISOString() };

  let actions = createTaskAttentionClosureService({ store });
  assert.deepEqual(actions.syncTaskAttentionRecords({ issues: [issue] }).map(record => record.status), ['open']);
  assert.deepEqual(actions.syncTaskAttentionRecords({ issues: [] }).map(record => record.status), ['open']);

  store.db.prepare(`INSERT INTO workbench_github_release_changes
    (project_name,repository,release_id,tag,baseline_tag,url,published_at,observed_at)
    VALUES(?,?,?,?,?,?,?,?)`).run('Synthetic Attention', 'owner/repo', 1, 'v1', 'v0', 'https://example.test/release',
    '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
  store.db.prepare(`INSERT INTO workbench_github_upgrade_tasks
    (handoff_id,project_name,repository,change_id,is_primary,checklist_json,decision,decided_at)
    VALUES(?,?,?,?,1,'[]','accepted',?)`).run(handoff.id, 'Synthetic Attention', 'owner/repo', 1, '2026-12-09T00:05:00.000Z');
  assert.deepEqual(actions.syncTaskAttentionRecords({ issues: [] }), []);
  assert.deepEqual(actions.listTaskAttentionRecords({ handoffId: handoff.id }).map(record => ({ ...record })), [{ issueId: issue.issueId, kind: issue.kind,
    handoffId: handoff.id, sourceRef: handoff.id, openedAt: issue.openedAt, status: 'resolved',
    processedAt: '2026-12-09T00:05:00.000Z', result: 'accepted', receiptRef: `github-upgrade:${handoff.id}:accepted` }]);

  store.close();
  store = new WorkbenchStore(directory);
  actions = createTaskAttentionClosureService({ store });
  assert.equal(actions.listTaskAttentionRecords({ handoffId: handoff.id })[0].receiptRef, `github-upgrade:${handoff.id}:accepted`);
});

test('task attention issue input is bound to its task and issue kind', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-attention-invalid-'));
  const store = new WorkbenchStore(directory);
  t.onTestFinished(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const actions = createTaskAttentionClosureService({ store });
  assert.throws(() => actions.syncTaskAttentionRecords({ issues: [{ issueId: 'review:fake', kind: 'workflow',
    handoffId: 'missing-task', sourceRef: 'fake', openedAt: new Date().toISOString() }] }), /task-attention-issues-invalid/);
});

test('review, workflow answer, and delivery closures require their source receipts', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-attention-receipts-'));
  const baseStore = new WorkbenchStore(directory);
  ensureDefaultOrganization(baseStore);
  t.onTestFinished(() => { baseStore.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const card = baseStore.saveCard({ title: 'synthetic attention receipts', projectName: 'Synthetic Attention' });
  const handoff = baseStore.createHandoff({ requestId: randomUUID(), goal: 'synthetic owner attention', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
  const decisionId = randomUUID();
  baseStore.db.exec(`CREATE TABLE workbench_goal_workflow_decisions (
    decision_id TEXT PRIMARY KEY, root_handoff_id TEXT NOT NULL, task_handoff_id TEXT NOT NULL,
    status TEXT NOT NULL, updated_at TEXT NOT NULL, answer_json TEXT, result_digest TEXT)`);
  baseStore.db.prepare(`INSERT INTO workbench_goal_workflow_decisions VALUES(?,?,?,?,?,?,?)`)
    .run(decisionId, handoff.id, handoff.id, 'pending_user', '2026-12-09T00:00:00.000Z', null, null);
  let review = { id: 'review-1', handoffId: handoff.id, status: 'pending_user', resultBinding: 'current' };
  const store = Object.create(baseStore);
  store.listReviewRequests = () => [review];
  const delivery = { handoffId: handoff.id, status: 'active', steps: [{ id: 'step-a', attempts: [{ attempt: 1 }] }] };
  const actions = createTaskAttentionClosureService({ store, getWorkflow: () => delivery });
  const issues = [
    { issueId: 'review:review-1', kind: 'review', handoffId: handoff.id, sourceRef: 'review-1', openedAt: '2026-12-09T00:00:00.000Z' },
    { issueId: `decision:${decisionId}`, kind: 'workflow', handoffId: handoff.id, sourceRef: decisionId, openedAt: '2026-12-09T00:00:00.000Z' },
    { issueId: `delivery:${handoff.id}:step-a:1`, kind: 'delivery', handoffId: handoff.id, sourceRef: 'step-a:1', openedAt: '2026-12-09T00:00:00.000Z' },
  ];
  assert.equal(actions.syncTaskAttentionRecords({ issues }).length, 3);
  review = { ...review, status: 'accepted', resultBinding: 'current', decidedAt: '2026-12-09T00:01:00.000Z',
    decidedBy: 'owner', resultDigest: 'a'.repeat(64) };
  baseStore.db.prepare(`UPDATE workbench_goal_workflow_decisions SET status='answered',updated_at=?,answer_json=?,result_digest=? WHERE decision_id=?`)
    .run('2026-12-09T00:02:00.000Z', JSON.stringify({ optionId: 'continue', label: '按原计划继续' }), 'b'.repeat(64), decisionId);
  delivery.steps[0].attempts[0].deliveryAcceptance = { acceptedAt: '2026-12-09T00:03:00.000Z', resultDigest: 'c'.repeat(64) };
  assert.deepEqual(actions.syncTaskAttentionRecords({ issues: [] }), []);
  assert.deepEqual(actions.listTaskAttentionRecords({ handoffId: handoff.id }).map(record => record.result).sort(),
    ['accepted', 'accepted', '按原计划继续']);
});
