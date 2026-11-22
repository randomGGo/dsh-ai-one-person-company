import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createCeoManualOperationsService } from '../src/host/ceo-manual-operations.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { projectProgressFact } from '../src/shared/project-progress.mjs';

const directories = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ceo-manual-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  return { store, stateDir };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('manual CEO operations', () => {
  it('represents missing project progress as null in the shared projection', () => {
    expect(projectProgressFact(null)).toBeNull();
  });

  it('persists read-only patrol state, deduplicates unchanged snapshots, and creates a pending CEO analysis task', async () => {
    const { store, stateDir } = openStore();
    const card = store.getCard('dsh-workbench-default-card-v1-workbench');
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '用于合成巡查测试', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id='synthetic-session',execution_request_id='synthetic-request' WHERE id=?").run(handoff.id);
    const service = createCeoManualOperationsService(store, { getModelRequestStatus: () => ({ active: 1, queued: 2, limit: 1, coverage: 'managed-agent-llm-stream' }) });
    const first = service.runManualPatrol();
    expect(first).toMatchObject({ kind: 'manual_read_only_patrol', counts: { open: 1 },
      runtime: { modelRequests: { active: 1, queued: 2, limit: 1 }, modelExecutionDuration: null } });
    expect(first.items).toContainEqual(expect.objectContaining({ type: 'active_session' }));
    expect(service.runManualPatrol().id).toBe(first.id);
    const review = service.createReviewHandoff(first.id);
    expect(review).toMatchObject({ cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID, execution: { status: 'pending' } });
    expect(service.createReviewHandoff(first.id).id).toBe(review.id);
    expect(service.getReviewHandoff(first.id).id).toBe(review.id);
    expect(store.getHandoff(handoff.id).execution.status).toBe('running');
    expect(review.execution.status).toBe('pending');
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    const restored = createCeoManualOperationsService(reopened);
    expect(restored.getLatest()).toMatchObject({ id: first.id, counts: { open: 1 } });
    expect(restored.getReviewHandoff(first.id).id).toBe(review.id);
  });

  it('counts the Store permission state, includes metadata-only archive queue, and does not self-trigger on its analysis task', async () => {
    const { store } = openStore();
    const card = store.getCard('dsh-workbench-default-card-v1-workbench');
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '权限请求合成目标', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const permission = store.createExecutionPermissionRequest({ handoffId: handoff.id, tools: ['browser'], directories: [],
      domains: ['example.org'], sideEffects: ['contact_external_service'], terminalCommands: [] });
    expect(permission.status).toBe('recorded_unverified');
    const archiveQueue = { ready: true, items: [
      { handoffId: 'checkpoint-task', checkpointVersion: 2, status: 'pending-assessment' },
      { sourceKind: 'goal_workflow', sourceId: 'workflow-task', status: 'awaiting-review' },
    ] };
    const service = createCeoManualOperationsService(store, { getArchiveMaintenanceQueue: () => archiveQueue });
    const first = service.runManualPatrol();
    const second = service.runManualPatrol();
    expect(first.id).toBe(second.id);
    expect(first.counts.pendingExecutionPermission).toBe(1);
    expect(first.archiveMaintenance).toEqual({ status: 'available', scannedCount: 2, scopeLimit: 100, mayBeTruncated: false, items: [
      { sourceKind: 'checkpoint', sourceId: 'checkpoint-task', status: 'pending-assessment' },
      { sourceKind: 'goal_workflow', sourceId: 'workflow-task', status: 'awaiting-review' },
    ] });
    expect(first.analysisHandoffStatus).toBe('pending');
    expect(first.counts.handoffs).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_manual_review_handoffs').get().count).toBe(1);
    expect(() => service.readPatrolForHandoff(handoff.id)).toThrow('ceo-manual-patrol-handoff-unlinked');
    expect(() => service.readPatrolForHandoff(first.analysisHandoffId, { offset: -1 })).toThrow('ceo-manual-patrol-page-invalid');
    store.createExecutionPermissionRequest({ handoffId: first.analysisHandoffId, tools: ['browser'], directories: [],
      domains: ['example.org'], sideEffects: ['contact_external_service'], terminalCommands: [] });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='running-ceo-session',execution_request_id='running-ceo-request' WHERE id=?`)
      .run(first.analysisHandoffId);
    expect(service.runManualPatrol().id).toBe(first.id);
    store.saveUnassignedTarget({ requestId: randomUUID(), goal: '新的业务变化' });
    const changed = service.runManualPatrol();
    expect(changed.id).not.toBe(first.id);
    expect(changed.analysisHandoffId).not.toBe(first.analysisHandoffId);
    expect(store.getHandoff(first.analysisHandoffId).execution.status).toBe('running');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_manual_review_handoffs').get().count).toBe(2);
  });

  it('keeps permission sightings ordered without reading unused scope or grant details', () => {
    const { store } = openStore();
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成巡查权限',
      cardId: 'dsh-workbench-default-card-v1-workbench', agentId: DEFAULT_CEO_AGENT_ID });
    const request = (handoffId, domain) => store.createExecutionPermissionRequest({ handoffId,
      tools: ['browser'], terminalCommands: [], directories: [], domains: [domain], sideEffects: ['contact_external_service'] });
    const first = request(handoff.id, 'older.example.org');
    const second = request(handoff.id, 'tied.example.org');
    const latest = request(handoff.id, 'latest.example.org');
    const setDate = store.db.prepare('UPDATE workbench_execution_permission_requests SET created_at=? WHERE id=?');
    for (const item of [first, second]) setDate.run('2026-11-20T00:00:00.000Z', item.id);
    setDate.run('2026-11-21T00:00:00.000Z', latest.id);
    const digest = 'a'.repeat(64);
    store.db.prepare(`INSERT INTO workbench_execution_permission_grants
      (grant_id,handoff_id,permission_request_id,snapshot_digest,scope_signature,runner_id,policy_signature,
       host_platform,project_root,plan_digest,expires_at,status,created_at)
      SELECT 'fixture-grant',handoff_id,id,?,scope_signature,'fixture-runner',?,'win32','F:/synthetic',?,99,
        'revoked','2026-11-21T00:00:00.000Z' FROM workbench_execution_permission_requests WHERE id=?`)
      .run(digest, digest, digest, latest.id);
    const expected = [latest.id, ...[first.id, second.id].sort()].map((id) => ({
      type: 'pending_execution_permission', requestId: id, handoffId: handoff.id, status: 'recorded_unverified',
    }));
    const detail = store.listExecutionPermissionRequests();
    expect(detail[0]).toMatchObject({ id: latest.id, domains: ['latest.example.org'], grant: { grantId: 'fixture-grant', status: 'revoked' } });

    const service = createCeoManualOperationsService(store);
    const before = service.runManualPatrol();
    expect(before.items.filter((item) => item.type === 'pending_execution_permission')).toEqual(expected);
    const selfRequest = request(before.analysisHandoffId, 'analysis.example.org');
    store.db.prepare('UPDATE workbench_execution_permission_requests SET tools_json=? WHERE id IN (?,?)')
      .run('{unused-scope', latest.id, selfRequest.id);

    const reads = vi.spyOn(store.db, 'prepare');
    try {
      const after = service.runManualPatrol();
      expect(after).toMatchObject({ id: before.id, fingerprint: before.fingerprint, counts: { pendingExecutionPermission: 3 } });
      expect(after.items.filter((item) => item.type === 'pending_execution_permission')).toEqual(expected);
      expect(reads.mock.calls.flat().some((sql) => sql.includes('workbench_execution_permission_grants'))).toBe(false);
    } finally { reads.mockRestore(); }
  });


  it('distinguishes a parked handoff from an interruption with mismatched park evidence', () => {
    const { store } = openStore();
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const create = (goal) => store.createHandoff({ requestId: randomUUID(), goal, cardId, agentId: DEFAULT_CEO_AGENT_ID });
    const parked = create('合成证据已停靠');
    const interrupted = create('合成停靠证据不匹配');
    const at = '2026-11-21T00:00:00.000Z';
    for (const handoff of [parked, interrupted]) {
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',
        execution_session_id=?,execution_request_id='review-request' WHERE id=?`).run(handoff.id, handoff.id);
      store.db.prepare(`INSERT INTO workbench_execution_slot_parks
        (handoff_id,session_id,request_id,terminal_seq,terminal_turn,status,version,created_at,updated_at)
        VALUES(?,?,?,1,'review-turn','parked',2,?,?)`)
        .run(handoff.id, handoff.id, handoff.id === parked.id ? 'review-request' : 'old-request', at, at);
    }
    const result = createCeoManualOperationsService(store).runManualPatrol();
    expect(result.counts).toMatchObject({ open: 2, parkedAwaitingGovernance: 1, unknownInterrupted: 1, activeSessions: 1 });
    expect(result.items).toContainEqual(expect.objectContaining({ handoffId: parked.id, type: 'parked_waiting_governance', parkVersion: 2 }));
    expect(result.items).toContainEqual(expect.objectContaining({ handoffId: interrupted.id, type: 'unknown_interruption' }));
    expect(result.items).not.toContainEqual(expect.objectContaining({ taskId: parked.id, type: 'active_session' }));
  });

  it('counts historical tasks without treating their archived payloads as patrol inputs', () => {
    const { store } = openStore();
    const archived = store.createHandoff({ requestId: randomUUID(), goal: '合成已结束任务',
      cardId: 'dsh-workbench-default-card-v1-workbench', agentId: DEFAULT_CEO_AGENT_ID });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed', execution_session_id='archived-session',
      execution_request_id='archived-request' WHERE id=?`).run(archived.id);
    const service = createCeoManualOperationsService(store);
    const before = service.runManualPatrol();
    store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=?,execution_result_json=?,execution_model_selection_json=? WHERE id=?')
      .run('{unreadable-snapshot', '{unused-result', '{unused-model-selection', archived.id);
    const after = service.runManualPatrol();
    expect(after).toMatchObject({ id: before.id, fingerprint: before.fingerprint, counts: { handoffs: 1, open: 0, activeSessions: 0 } });
  });

  it('reads active workflows and their current evidence while preserving unreadable workflow fingerprints', () => {
    const { store } = openStore();
    const workflow = createGoalWorkflowService(store);
    createContextGovernanceService({ store });
    createGoalWorkflowContinuation({ store, workflow, resolveRoute: vi.fn(), issueNativeAuthorization: vi.fn(), startHandoff: vi.fn() });
    const at = '2026-11-21T00:00:00.000Z';
    const cardId = 'dsh-workbench-default-card-v1-workbench';
    const create = (goal) => store.createHandoff({ requestId: randomUUID(), goal, cardId, agentId: DEFAULT_CEO_AGENT_ID }).id;
    const root = create('在办工作流');
    const closed = create('已归档工作流');
    const malformed = create('无法解析的工作流');
    const nullPlan = create('空的工作流记录');
    const child = create('当前执行任务');
    const review = create('当前审核');
    const oldReview = create('上一轮审核');
    const collection = create('当前归集');
    const closedCollection = create('旧工作流的归集');
    const writePlan = store.db.prepare('INSERT INTO workbench_goal_workflows VALUES (?,?,?,?)');
    writePlan.run(root, '{}', JSON.stringify({ status: 'active', steps: [{ id: 'step', attempt: 2, status: 'submitted', childHandoffId: child }] }), at);
    writePlan.run(closed, '{}', '{"status":"archived","steps":[]}', at);
    writePlan.run(malformed, '{}', '{bad-workflow', at);
    writePlan.run(nullPlan, '{}', 'null', at);
    const writeReview = store.db.prepare(`INSERT INTO workbench_goal_workflow_reviews
      (review_handoff_id,root_handoff_id,step_id,attempt,result_digest,reviewer_agent_id,created_at) VALUES(?,?,'step',?,'digest',?,?)`);
    writeReview.run(review, root, 2, DEFAULT_CEO_AGENT_ID, at);
    writeReview.run(oldReview, root, 1, DEFAULT_CEO_AGENT_ID, at);
    writeReview.run(closed, closed, 2, DEFAULT_CEO_AGENT_ID, at);
    const writeCollection = store.db.prepare(`INSERT INTO workbench_goal_workflow_collections VALUES(?,?,'step',2,'digest',?,?)`);
    writeCollection.run(collection, root, DEFAULT_CEO_AGENT_ID, at);
    writeCollection.run(closedCollection, closed, DEFAULT_CEO_AGENT_ID, at);
    const checkpoint = store.db.prepare(`INSERT OR REPLACE INTO workbench_context_governance VALUES(?,?,?,?)`);
    for (const id of [root, child, review, oldReview, collection, closed, closedCollection]) checkpoint.run(id, 1, '{"stage":"review"}', at);
    for (const id of [root, closed]) {
      store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
        (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,max_model_requests,created_at,updated_at)
        VALUES(?,?,'digest','{}',99,1,1,?,?)`).run(id, id, at, at);
      store.db.prepare(`INSERT INTO workbench_goal_workflow_decisions
        (decision_id,root_handoff_id,grant_id,source_grant_id,plan_digest,step_id,attempt,task_handoff_id,task_request_id,
        source_execution_request_id,source_authorization_id,source_model_request_baseline,session_id,question,options_json,
        recommended_option_id,version,status,created_at,updated_at)
        VALUES(?,?,?,?,'digest','step',2,?,'task-request','execution-request','authorization',0,'session','question','[]','option',
        1,'pending_user',?,?)`).run(id, id, id, id, id, at, at);
    }

    const service = createCeoManualOperationsService(store);
    const prepare = store.db.prepare.bind(store.db);
    const materialized = {};
    const databaseReads = vi.spyOn(store.db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      const table = sql.match(/FROM workbench_(goal_workflows|goal_workflow_reviews|goal_workflow_collections|context_governance|goal_workflow_decisions)\b/)?.[1];
      if (!table) return statement;
      return { all(...args) {
        const rows = statement.all(...args);
        materialized[table] = rows.length;
        return rows;
      } };
    });
    const fingerprint = service.getBusinessFingerprint();
    databaseReads.mockRestore();
    expect(materialized).toEqual({ goal_workflows: 3, goal_workflow_reviews: 2, goal_workflow_collections: 1, context_governance: 4, goal_workflow_decisions: 1 });

    checkpoint.run(oldReview, 2, '{invalid', at);
    checkpoint.run(closed, 2, '{invalid', at);
    store.db.prepare("UPDATE workbench_goal_workflow_decisions SET status='stale' WHERE decision_id=?").run(closed);
    expect(service.getBusinessFingerprint()).toBe(fingerprint);
    for (const id of [root, child, review, collection]) {
      checkpoint.run(id, 2, '{invalid', at);
      expect(service.getBusinessFingerprint()).not.toBe(fingerprint);
      checkpoint.run(id, 1, '{"stage":"review"}', at);
    }
    store.db.prepare("UPDATE workbench_goal_workflow_decisions SET status='stale' WHERE decision_id=?").run(root);
    const decided = service.getBusinessFingerprint();
    expect(decided).not.toBe(fingerprint);
    store.db.prepare('DELETE FROM workbench_goal_workflows WHERE handoff_id=?').run(malformed);
    const withoutMalformed = service.getBusinessFingerprint();
    expect(withoutMalformed).not.toBe(decided);
    store.db.prepare('DELETE FROM workbench_goal_workflows WHERE handoff_id=?').run(nullPlan);
    const withoutNull = service.getBusinessFingerprint();
    expect(withoutNull).not.toBe(withoutMalformed);
    store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?')
      .run('{"status":"active","steps":[]}', closed);
    expect(service.getBusinessFingerprint()).not.toBe(withoutNull);
  });


  it('fingerprints named project progress and only the local check-date due transition', () => {
    const { store } = openStore();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 10, 13, 12));
      const projectName = store.getCard('dsh-workbench-default-card-v1-workbench').projectName;
      const save = (values) => store.saveProjectProgress({ projectName, checkDate: null, lastProgressDate: null,
        lastProgressNote: '', businessStatus: 'normal', statusReason: '', ...values });
      save({ checkDate: '2026-11-14', lastProgressDate: '2026-11-12', lastProgressNote: '首条进展' });
      const service = createCeoManualOperationsService(store);
      const beforeDue = service.runManualPatrol();
      expect(beforeDue.projectProgress).toContainEqual(expect.objectContaining({ projectName,
        checkDate: '2026-11-14', checkDue: false, lastProgressNote: '首条进展', businessStatus: 'normal' }));
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='synthetic-ceo-session',
        execution_request_id='synthetic-ceo-request' WHERE id=?`).run(beforeDue.analysisHandoffId);
      const page = service.readPatrolForHandoff(beforeDue.analysisHandoffId);
      expect(page.projectProgress).toContainEqual(expect.objectContaining({ projectName, checkDate: '2026-11-14', checkDue: false }));

      store.db.prepare('UPDATE workbench_project_progress SET updated_at=? WHERE project_name=?').run('2099-01-01T00:00:00.000Z', projectName);
      expect(service.runManualPatrol().id).toBe(beforeDue.id);

      vi.setSystemTime(new Date(2026, 10, 14, 12));
      const due = service.runManualPatrol();
      expect(due.id).not.toBe(beforeDue.id);
      expect(due.projectProgress).toContainEqual(expect.objectContaining({ projectName, checkDue: true }));
      vi.setSystemTime(new Date(2026, 10, 15, 12));
      expect(service.runManualPatrol().id).toBe(due.id);

      save({ checkDate: '2026-11-14', lastProgressDate: '2026-11-12', lastProgressNote: '进展已更新' });
      const changedProgress = service.runManualPatrol();
      expect(changedProgress.id).not.toBe(due.id);
      expect(service.getLatest().id).toBe(changedProgress.id);
      const progressRow = store.db.prepare('SELECT created_at AS createdAt FROM workbench_ceo_manual_patrols WHERE id=?').get(changedProgress.id);
      expect(service.getReviewHandoff(changedProgress.id)?.id).toBe(changedProgress.analysisHandoffId);
      save({ checkDate: '2026-11-14', lastProgressDate: '2026-11-12', lastProgressNote: '进展已更新',
        businessStatus: 'blocked', statusReason: '等待外部输入' });
      const changedStatus = service.runManualPatrol();
      expect(changedStatus.id).not.toBe(changedProgress.id);
      const statusRow = store.db.prepare('SELECT created_at AS createdAt FROM workbench_ceo_manual_patrols WHERE id=?').get(changedStatus.id);
      expect(statusRow.createdAt).toBe(progressRow.createdAt);
      expect(store.db.prepare('SELECT id FROM workbench_ceo_manual_patrols ORDER BY rowid DESC LIMIT 1').get().id).toBe(changedStatus.id);
      expect(service.getLatest().id).toBe(changedStatus.id);
      expect(changedStatus.analysisHandoffId).not.toBe(changedProgress.analysisHandoffId);
      expect(service.getReviewHandoff(changedStatus.id)?.id).toBe(changedStatus.analysisHandoffId);
      save({ checkDate: '2026-11-20', lastProgressDate: '2026-11-12', lastProgressNote: '进展已更新',
        businessStatus: 'blocked', statusReason: '等待外部输入' });
      const changedDate = service.runManualPatrol();
      expect(changedDate.id).not.toBe(changedStatus.id);
      expect(changedDate.projectProgress).toContainEqual(expect.objectContaining({ projectName,
        checkDate: '2026-11-20', checkDue: false }));
      save({ lastProgressDate: '2026-11-12', lastProgressNote: '进展已更新', businessStatus: 'blocked', statusReason: '等待外部输入' });
      const clearedDate = service.runManualPatrol();
      expect(clearedDate.id).not.toBe(changedDate.id);
      expect(clearedDate.projectProgress).toContainEqual(expect.objectContaining({ projectName,
        checkDate: null, checkDue: false }));
      const patrolRowsBeforeDuplicate = store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_manual_patrols').get().count;
      const reviewRowsBeforeDuplicate = store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_manual_review_handoffs').get().count;
      const duplicate = service.runManualPatrol();
      expect(duplicate.id).toBe(clearedDate.id);
      expect(duplicate.analysisHandoffId).toBe(clearedDate.analysisHandoffId);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_manual_patrols').get().count).toBe(patrolRowsBeforeDuplicate);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_manual_review_handoffs').get().count).toBe(reviewRowsBeforeDuplicate);
    } finally { vi.useRealTimers(); }
  });

  it('reports archive queue as unavailable when the metadata reader is absent', () => {
    const { store } = openStore();
    const absent = createCeoManualOperationsService(store).runManualPatrol();
    expect(absent.archiveMaintenance).toEqual({ status: 'unavailable', scannedCount: null, scopeLimit: 100, mayBeTruncated: null, items: [] });
  });
});
