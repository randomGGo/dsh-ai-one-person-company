import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../src/shared/default-organization.mjs';

const databases = [];
const HANDOFF = 'synthetic-handoff';

function fixture({ archiveMaintenance = null, context = null, governanceEvents = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  const handoff = { id: HANDOFF, agentId: context?.actorId ?? 'executor', cardId: 'synthetic-card', execution: { status: 'running', requestId: 'request-1', sessionId: 'session-1', result: null }, snapshot: { card: { projectName: 'synthetic' } } };
  const store = {
    db,
    getHandoff(id) { return id === HANDOFF ? handoff : null; },
    getAgentSessionState({ employeeId, taskId }) { return [{ employeeId, taskId, handoffId: taskId, sessionId: 'session-1', stage: 'running', isCurrent: true, bindingVersion: 1, scopeDigest: 'a'.repeat(64) }]; },
    getAgentSessionGovernanceEvents({ taskId, status }) { return governanceEvents.filter((event) => event.taskId === taskId && event.status === status); },
    listAgents() { return [{ id: context?.actorId ?? 'executor', status: 'enabled' }]; },
  };
  return { store, handoff, service: createContextGovernanceService({ store, archiveMaintenance, resolveAgentContext: () => context }) };
}

afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe('context governance', () => {
  it('reuses an unchanged verified packet and creates a new version when execution binding changes', async () => {
    const { service, store, handoff } = fixture();
    const checkpoint = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'analysis',
      progress: '合成恢复检查点', blockers: [], nextStep: '完成剩余验证', archiveDisposition: 'no-content-change' });
    const first = await service.prepareRotation(HANDOFF, checkpoint.version);
    expect(first.status).toBe('ready');
    expect(await service.prepareRotation(HANDOFF, checkpoint.version)).toEqual(first);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_context_rotation_packets').get().count).toBe(1);
    handoff.execution.requestId = 'changed-request';
    const changed = await service.prepareRotation(HANDOFF, checkpoint.version);
    expect(changed.packetVersion).toBe(first.packetVersion + 1);
    expect(changed.summaryDigest).not.toBe(first.summaryDigest);
    expect(await service.readResumePacket(HANDOFF, first.packetVersion, checkpoint.version)).toMatchObject({ status: 'blocked', blockedReason: 'handoff-changed' });
    expect(await service.readResumePacket(HANDOFF, changed.packetVersion, checkpoint.version)).toMatchObject({ status: 'ready' });
  });

  it('persists checkpoints with compare-and-swap and rejects stale versions', () => {
    const { service } = fixture();
    const checkpoint = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'review', progress: '合成检查点', blockers: ['等待治理'], nextStep: '继续验证', archiveDisposition: 'required' });
    expect(service.get(HANDOFF)).toMatchObject({ version: 1, progress: '合成检查点', blockers: ['等待治理'] });
    expect(() => service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'x', progress: '', blockers: [], nextStep: '', archiveDisposition: 'required' })).toThrow('context-governance-version-conflict');
    expect(checkpoint.version).toBe(1);
  });

  it('keeps ordinary failed checkpoints unavailable when continuation tables are absent', () => {
    const { service, store, handoff } = fixture();
    const checkpoint = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'analysis',
      progress: '普通失败结果', blockers: [], nextStep: 'Owner复核', archiveDisposition: 'required' });
    handoff.execution.status = 'failed';
    expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_decisions'").get()).toBeUndefined();
    expect(() => service.getCheckpointArchiveSource(HANDOFF, checkpoint.version))
      .toThrow('context-governance-checkpoint-source-not-live');
  });

  it('derives required maintenance work from checkpoints without depending on a separate inbox message', () => {
    const { service } = fixture({ context: { actorId: 'executor', sessionId: 'session-1', taskId: HANDOFF, handoffId: HANDOFF, role: 'executor' } });
    const checkpoint = service.saveCheckpointAsAgent({ handoffId: HANDOFF, expectedVersion: 0, stage: 'handoff', progress: '已保存待治理阶段', blockers: ['档案岗需要检查'], nextStep: '档案岗检查阶段记录', archiveDisposition: 'required' });
    const queue = service.scanRequiredMaintenanceQueue();
    expect(queue).toMatchObject({ ready: true, items: [{ handoffId: HANDOFF, checkpointVersion: checkpoint.version, projectName: 'synthetic', taskStatus: 'running', status: 'pending-assessment' }] });
    expect(queue.items[0]).not.toHaveProperty('progress');
    expect(queue.items[0].sourceDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('derives outcome maintenance for accepted results and failed/interrupted changes, without treating unaccepted work as accepted', async () => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    const target = { id: 'outcome-task', agentId: 'executor', cardId: 'outcome-card', snapshot: { card: { projectName: 'synthetic' } }, createdAt: '2026-11-11T00:00:00.000Z', execution: { status: 'completed', sessionId: 'worker-session', requestId: 'worker-request', completedAt: '2026-11-11T01:00:00.000Z', result: { summary: '合成结果' } } };
    const otherCompleted = { ...target, id: 'other-completed-task', execution: { status: 'completed' } };
    const reviewReads = [];
    const archiveTask = { id: 'archive-task', agentId: DEFAULT_ARCHIVE_AGENT_ID, execution: { status: 'running' }, snapshot: { card: { projectName: 'synthetic' } } };
    let acceptedSource = null;
    let acceptedWorkflowSource = null;
    const store = {
      db,
      getHandoff(id) { return id === target.id ? target : id === archiveTask.id ? archiveTask : null; },
      listHandoffs() { return [target, otherCompleted]; },
      listReviewRequests(options) {
        reviewReads.push(options);
        return [{ handoffId: target.id, status: acceptedSource ? 'accepted' : 'pending_review' }];
      },
      listAgents() { return [{ id: DEFAULT_ARCHIVE_AGENT_ID, status: 'enabled' }]; },
      getAgentSessionState({ employeeId, taskId }) { return [{ employeeId, taskId, handoffId: taskId, sessionId: 'archive-session', isCurrent: true, bindingVersion: 2 }]; },
    };
    const archiveMaintenance = {
      getOwnerView() {},
      getAcceptedMaintenanceSource() { return acceptedSource ?? acceptedWorkflowSource; },
      getAcceptedHandoffMaintenanceSource(task) { return task.id === target.id ? acceptedSource : null; },
      getAcceptedGoalWorkflowSource(id) { return id === target.id ? acceptedWorkflowSource : null; },
      listForSource() { return []; },
    };
    const service = createContextGovernanceService({ store, archiveMaintenance,
      resolveAgentContext: () => ({ actorId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id, handoffId: archiveTask.id, sessionId: 'archive-session' }),
      resolveArchiveAssignment: () => ({ assignmentId: 'archive-assignment', targetTaskId: target.id, projectName: 'synthetic', queueStatus: 'acknowledged' }),
    });
    const waiting = service.scanRequiredMaintenanceQueue();
    expect(reviewReads).toEqual([{ handoffIds: [target.id, otherCompleted.id] }]);
    expect(waiting.items).toMatchObject([{ sourceKind: 'handoff_result', sourceId: target.id, taskStatus: 'completed', status: 'awaiting-review' }]);
    await expect(service.assessMaintenanceOutcomeAsArchive({ sourceKind: 'handoff_result', sourceId: target.id,
      sourceDigest: waiting.items[0].sourceDigest, disposition: 'no-content-change', note: '不可绕过成果验收' }))
      .rejects.toThrow('context-governance-outcome-assessment-invalid');

    const resultDigest = 'a'.repeat(64);
    acceptedSource = { kind: 'handoff', id: target.id, digest: resultDigest, projectName: 'synthetic' };
    const required = service.scanRequiredMaintenanceQueue().items[0];
    expect(required).toMatchObject({ sourceKind: 'handoff', sourceId: target.id, sourceDigest: resultDigest, status: 'pending-assessment' });
    const assessment = await service.assessMaintenanceOutcomeAsArchive({ sourceKind: 'handoff', sourceId: target.id, sourceDigest: resultDigest,
      disposition: 'no-content-change', note: '已检查合成验收成果，当前无需修改档案' });
    expect(assessment).toMatchObject({ archiveEmployeeId: DEFAULT_ARCHIVE_AGENT_ID, assignmentId: 'archive-assignment', disposition: 'no-content-change' });
    expect(service.scanRequiredMaintenanceQueue().items[0]).toMatchObject({ status: 'assessed-no-content-change', sourceDigest: resultDigest });

    acceptedWorkflowSource = { kind: 'goal_workflow', id: target.id, digest: 'c'.repeat(64), projectName: 'synthetic' };
    expect(service.scanRequiredMaintenanceQueue().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: 'goal_workflow', sourceId: target.id, sourceDigest: 'c'.repeat(64), status: 'pending-assessment' }),
    ]));
    await service.assessMaintenanceOutcomeAsArchive({ sourceKind: 'goal_workflow', sourceId: target.id, sourceDigest: 'c'.repeat(64),
      disposition: 'no-content-change', note: '合成workflow成果已独立检查' });

    acceptedSource = { ...acceptedSource, digest: 'b'.repeat(64) };
    expect(service.scanRequiredMaintenanceQueue().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: 'handoff', sourceDigest: 'b'.repeat(64), status: 'assessment-stale' }),
    ]));
    acceptedSource = null;
    expect(service.scanRequiredMaintenanceQueue().items.map(({ sourceKind }) => sourceKind))
      .toEqual(['goal_workflow', 'handoff_result']);
    target.execution = { ...target.execution, status: 'interrupted', error: 'synthetic known interruption' };
    acceptedSource = null;
    acceptedWorkflowSource = null;
    expect(service.scanRequiredMaintenanceQueue().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: 'handoff_runtime', taskStatus: 'interrupted', status: 'pending-assessment' }),
    ]));
  });

  it('reads only the exact assigned checkpoint or accepted result summary and rechecks source digest', () => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    const target = { id: 'readable-source', agentId: 'executor', cardId: 'source-card', snapshot: { card: { projectName: 'synthetic' } },
      execution: { status: 'running', sessionId: 'worker-session', requestId: 'worker-request', result: null } };
    const archiveTask = { id: 'archive-reader', agentId: DEFAULT_ARCHIVE_AGENT_ID, snapshot: { card: { projectName: 'synthetic' } },
      execution: { status: 'running', sessionId: 'archive-session', requestId: 'archive-request' } };
    let acceptedSource = null;
    let acceptedWorkflowSource = null;
    let assignmentStatus = 'acknowledged';
    const sessions = [
      { employeeId: 'executor', taskId: target.id, handoffId: target.id, sessionId: 'worker-session', isCurrent: true, bindingVersion: 1 },
      { employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id, handoffId: archiveTask.id, sessionId: 'archive-session', isCurrent: true, bindingVersion: 2 },
    ];
    const store = { db,
      getHandoff(id) { return id === target.id ? target : id === archiveTask.id ? archiveTask : null; },
      getAgentSessionState({ employeeId, taskId }) { return sessions.filter((row) => row.employeeId === employeeId && row.taskId === taskId); },
      listAgents() { return [{ id: 'executor', status: 'enabled' }, { id: DEFAULT_ARCHIVE_AGENT_ID, status: 'enabled' }]; },
      listReviewRequests() { return acceptedSource ? [{ handoffId: target.id, status: 'accepted', resultBinding: 'current', resultDigest: acceptedSource.digest, resultSummary: '已验收的合成结果摘要' }] : []; },
    };
    const archiveMaintenance = { getOwnerView() {}, getAcceptedMaintenanceSource() { return acceptedSource; },
      getAcceptedGoalWorkflowSource() { return acceptedWorkflowSource; }, getAcceptedGoalWorkflowSummary() { return '已接受的合成workflow结果摘要'; } };
    const service = createContextGovernanceService({ store, archiveMaintenance,
      resolveAgentContext: () => ({ actorId: DEFAULT_ARCHIVE_AGENT_ID, role: 'archive_governance', taskId: archiveTask.id,
        handoffId: archiveTask.id, sessionId: 'archive-session' }),
      resolveArchiveAssignment: () => ({ assignmentId: 'assignment-read', targetTaskId: target.id, projectName: 'synthetic', queueStatus: assignmentStatus }),
    });
    const checkpoint = service.saveCheckpoint({ handoffId: target.id, expectedVersion: 0, stage: 'review', progress: '合成已保存阶段',
      blockers: ['等待治理'], nextStep: '检查阶段', archiveDisposition: 'required' });
    const checkpointSource = service.getCheckpointArchiveSource(target.id, checkpoint.version);
    expect(service.readAssignedMaintenanceSource({ sourceKind: 'checkpoint', sourceId: target.id, sourceDigest: checkpointSource.summaryDigest,
      checkpointVersion: checkpoint.version })).toMatchObject({ sourceKind: 'checkpoint', assignmentId: 'assignment-read',
        summary: { stage: 'review', progress: '合成已保存阶段', blockers: ['等待治理'], nextStep: '检查阶段' } });
    expect(() => service.readAssignedMaintenanceSource({ sourceKind: 'checkpoint', sourceId: target.id, sourceDigest: 'f'.repeat(64), checkpointVersion: checkpoint.version }))
      .toThrow('context-governance-maintenance-source-not-current');
    assignmentStatus = 'pending';
    expect(() => service.readAssignedMaintenanceSource({ sourceKind: 'checkpoint', sourceId: target.id, sourceDigest: checkpointSource.summaryDigest, checkpointVersion: checkpoint.version }))
      .toThrow('context-governance-archive-assignment-invalid');
    assignmentStatus = 'acknowledged';
    target.execution = { ...target.execution, status: 'completed', result: { summary: '已验收的合成结果摘要' } };
    acceptedSource = { kind: 'handoff', id: target.id, digest: 'd'.repeat(64), projectName: 'synthetic' };
    expect(service.readAssignedMaintenanceSource({ sourceKind: 'handoff', sourceId: target.id, sourceDigest: acceptedSource.digest }))
      .toMatchObject({ sourceKind: 'handoff', sourceDigest: acceptedSource.digest, summary: { resultSummary: '已验收的合成结果摘要' } });
    acceptedSource = { ...acceptedSource, digest: 'e'.repeat(64) };
    expect(() => service.readAssignedMaintenanceSource({ sourceKind: 'handoff', sourceId: target.id, sourceDigest: 'd'.repeat(64) }))
      .toThrow('context-governance-maintenance-source-not-currently-accepted');
    acceptedWorkflowSource = { kind: 'goal_workflow', id: target.id, digest: 'c'.repeat(64), projectName: 'synthetic' };
    expect(service.readAssignedMaintenanceSource({ sourceKind: 'goal_workflow', sourceId: target.id, sourceDigest: acceptedWorkflowSource.digest }))
      .toMatchObject({ sourceKind: 'goal_workflow', summary: { resultSummary: '已接受的合成workflow结果摘要' } });
    target.execution = { ...target.execution, status: 'interrupted', error: '合成中断', diagnostic: { summary: '合成诊断摘要' } };
    const runtimeDigest = createHash('sha256').update(JSON.stringify({ id: target.id, status: 'interrupted', sessionId: 'worker-session', requestId: 'worker-request',
      error: '合成中断', diagnostic: { summary: '合成诊断摘要' }, result: target.execution.result ?? null }), 'utf8').digest('hex');
    expect(service.readAssignedMaintenanceSource({ sourceKind: 'handoff_runtime', sourceId: target.id, sourceDigest: runtimeDigest }))
      .toMatchObject({ sourceKind: 'handoff_runtime', summary: { status: 'interrupted', error: '合成中断', diagnosticSummary: '合成诊断摘要' } });
  });

  it('preserves a checkpoint source binding while the original task is interrupted for archive governance', () => {
    const { service, handoff } = fixture();
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'post-compaction', progress: '保留已有阶段记录', blockers: ['需档案岗评估'], nextStep: '核对目标session历史', archiveDisposition: 'required' });
    handoff.execution = { ...handoff.execution, status: 'interrupted' };
    expect(service.getCheckpointArchiveSource(HANDOFF, saved.version)).toMatchObject({
      kind: 'checkpoint', id: HANDOFF, checkpointVersion: saved.version, projectName: 'synthetic',
    });
  });

  it('blocks untrusted Agent no-content decisions and labels Owner judgment', () => {
    const executor = fixture({ context: { actorId: 'executor', sessionId: 's1', taskId: HANDOFF, handoffId: HANDOFF, role: 'executor' } });
    expect(() => executor.service.saveCheckpointAsAgent({ handoffId: HANDOFF, expectedVersion: 0, stage: '', progress: '', blockers: [], nextStep: '', archiveDisposition: 'no-content-change' })).toThrow('context-governance-archive-disposition-forbidden');
    const owner = fixture();
    const saved = owner.service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'done', progress: '保存了运行状态', blockers: [], nextStep: '接续', archiveDisposition: 'no-content-change' });
    expect(saved).toMatchObject({ archiveStatus: 'manual_no_content_change', archiveNote: '无需正式内容变更（人工判断）' });
  });

  it('checks archive receipt on prepare and rechecks both state and checkpoint on resume', async () => {
    let status = 'written';
    let currentMatchesProposal = true;
    let archiveAgent;
    const reviews = [
      { reviewType: 'owner', decision: 'approved' },
      { reviewType: 'independent_agent', decision: 'approved' },
    ];
    const currentSource = () => archiveAgent.service.getCheckpointArchiveSource(HANDOFF, 1);
    const archiveMaintenance = {
      getSummary(id) { const source = currentSource(); return { id, sourceId: HANDOFF, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: source.summaryDigest }; },
      async getOwnerView(id) { const source = currentSource(); return { id, status, currentMatchesProposal, proposalDigest: 'digest', sourceId: HANDOFF, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: source.summaryDigest, reviews }; },
    };
    archiveAgent = fixture({ archiveMaintenance });
    const readyCheckpoint = archiveAgent.service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'stage', progress: 'done', blockers: [], nextStep: 'resume', archiveDisposition: 'required' });
    await archiveAgent.service.attachArchiveProposal(HANDOFF, readyCheckpoint.version, 'proposal');
    const packet = await archiveAgent.service.prepareRotation(HANDOFF, readyCheckpoint.version);
    expect(packet.status).toBe('ready');
    status = 'stale';
    expect(await archiveAgent.service.readResumePacket(HANDOFF, packet.packetVersion, readyCheckpoint.version)).toMatchObject({ status: 'blocked', blockedReason: 'archive-stale' });
    status = 'written';
    currentMatchesProposal = true;
    const newer = archiveAgent.service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 1, stage: 'stage 2', progress: 'changed', blockers: [], nextStep: 'continue', archiveDisposition: 'required' });
    expect(await archiveAgent.service.readResumePacket(HANDOFF, packet.packetVersion, newer.version)).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-changed' });
  });

  it('returns the packet version after a successful read and on later stale reads', async () => {
    const { service } = fixture();
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'stage', progress: 'done', blockers: [], nextStep: 'resume', archiveDisposition: 'no-content-change' });
    const packet = await service.prepareRotation(HANDOFF, saved.version);
    const firstRead = await service.readResumePacket(HANDOFF, packet.packetVersion, saved.version);
    expect(firstRead).toMatchObject({ status: 'ready', packetVersion: packet.packetVersion });
    service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: saved.version, stage: 'changed', progress: 'updated', blockers: [], nextStep: 'continue', archiveDisposition: 'no-content-change' });
    const secondRead = await service.readResumePacket(HANDOFF, firstRead.packetVersion, saved.version);
    expect(secondRead).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-changed', packetVersion: packet.packetVersion });
    expect(secondRead).not.toHaveProperty('checkpoint');
  });

  it('allows only the trusted archive governance role to choose no-content-change', () => {
    const trusted = fixture({ context: { actorId: DEFAULT_ARCHIVE_AGENT_ID, sessionId: 's2', taskId: HANDOFF, handoffId: HANDOFF, role: 'archive_governance' } });
    expect(trusted.service.saveCheckpointAsAgent({ handoffId: HANDOFF, expectedVersion: 0, stage: '', progress: '', blockers: [], nextStep: '', archiveDisposition: 'no-content-change' })).toMatchObject({ archiveStatus: 'governance_no_content_change' });
  });

  it('blocks incomplete checkpoints and does not return stale context as a resume packet', async () => {
    const { service } = fixture();
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: '', progress: 'progress', blockers: [], nextStep: '', archiveDisposition: 'no-content-change' });
    const packet = await service.prepareRotation(HANDOFF, saved.version);
    expect(packet).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-incomplete' });
    expect(await service.readResumePacket(HANDOFF, packet.packetVersion, saved.version)).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-incomplete' });
  });

  it('keeps a previously ready packet blocked when its task has a blocked governance event', async () => {
    const governanceEvents = [];
    const { service } = fixture({ governanceEvents });
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'review', progress: '摘要', blockers: [], nextStep: '继续', archiveDisposition: 'no-content-change' });
    const packet = await service.prepareRotation(HANDOFF, saved.version);
    expect(packet.status).toBe('ready');
    governanceEvents.push({ eventId: 'blocked-event', taskId: HANDOFF, handoffId: HANDOFF, status: 'blocked' });
    expect(await service.verifyResumePacketForTransition(HANDOFF, packet.packetVersion, saved.version)).toMatchObject({ status: 'blocked', blockedReason: 'session-governance-event-blocked' });
  });

  it('rejects a proposal belonging to another task', async () => {
    const archiveMaintenance = { getSummary: () => ({ sourceId: 'other-task', sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: 'd'.repeat(64) }), async getOwnerView() { return {}; } };
    const { service } = fixture({ archiveMaintenance });
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'stage', progress: 'progress', blockers: [], nextStep: 'next', archiveDisposition: 'required' });
    await expect(service.attachArchiveProposal(HANDOFF, saved.version, 'foreign-proposal')).rejects.toThrow('context-governance-proposal-binding-mismatch');
  });

  it('rechecks the checkpoint after asynchronous archive inspection', async () => {
    let resolveView;
    let service;
    const archiveMaintenance = {
      getSummary(id) { const source = service.getCheckpointArchiveSource(HANDOFF, 1); return { id, sourceId: HANDOFF, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: source.summaryDigest }; },
      getOwnerView: () => new Promise((resolve) => { resolveView = resolve; }),
    };
    const testFixture = fixture({ archiveMaintenance });
    service = testFixture.service;
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'stage', progress: 'progress', blockers: [], nextStep: 'next', archiveDisposition: 'required' });
    await service.attachArchiveProposal(HANDOFF, saved.version, 'proposal');
    const sourceDigest = service.getCheckpointArchiveSource(HANDOFF, saved.version).summaryDigest;
    const preparing = service.prepareRotation(HANDOFF, saved.version);
    service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: saved.version, stage: 'changed', progress: 'changed', blockers: [], nextStep: 'next', archiveDisposition: 'required' });
    resolveView({ id: 'proposal', status: 'written', currentMatchesProposal: true, proposalDigest: 'digest', sourceId: HANDOFF, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest, reviews: [{ reviewType: 'owner', decision: 'approved' }, { reviewType: 'independent_agent', decision: 'approved' }] });
    await expect(preparing).rejects.toThrow('context-governance-version-conflict');
  });

  it('records host-observed lifecycle separately and preserves it across checkpoint edits', () => {
    const { service } = fixture();
    const hostState = service.recordRuntimeStatus(HANDOFF, { stage: 'running', sessionId: 'dsh-session-1', progress: 'DSH session is running', blockers: [], nextStep: 'observe terminal status', evidenceRefs: ['session:dsh-session-1'] });
    expect(hostState).toMatchObject({ version: 1, stage: '', progress: '', archiveStatus: 'pending', runtimeSessions: [{ stage: 'running', sessionId: 'dsh-session-1' }] });
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 1, stage: 'review', progress: '人工进展', blockers: [], nextStep: '整理结果', evidenceRefs: ['review:1'], archiveDisposition: 'required' });
    expect(saved).toMatchObject({ version: 2, progress: '人工进展', evidenceRefs: ['review:1'], runtimeSessions: [{ stage: 'running', sessionId: 'dsh-session-1', evidenceRefs: ['session:dsh-session-1'] }] });
  });

  it('keeps database version authoritative after runtime updates and invalidates old packets', async () => {
    const { service } = fixture();
    const first = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'review', progress: '人工摘要', blockers: [], nextStep: '继续', archiveDisposition: 'no-content-change' });
    const packet = await service.prepareRotation(HANDOFF, first.version);
    service.recordRuntimeStatus(HANDOFF, { stage: 'running', sessionId: 'runtime-session', progress: 'DSH运行中', blockers: [], nextStep: '等待终态', evidenceRefs: [] });
    expect(service.get(HANDOFF)).toMatchObject({ version: 2, progress: '人工摘要', nextStep: '继续' });
    expect(await service.readResumePacket(HANDOFF, packet.packetVersion, 1)).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-changed' });
    expect(service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 2, stage: 'reviewed', progress: '更新摘要', blockers: [], nextStep: '完成检查', archiveDisposition: 'no-content-change' }))
      .toMatchObject({ version: 3, progress: '更新摘要', runtimeSessions: [{ stage: 'running', sessionId: 'runtime-session' }] });
  });

  it('allows a resume transition after runtime-only version bumps while preserving checkpoint semantics', async () => {
    const { service } = fixture();
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'review', progress: '人工摘要', blockers: [], nextStep: '继续', archiveDisposition: 'no-content-change' });
    const packet = await service.prepareRotation(HANDOFF, saved.version);
    service.recordRuntimeStatus(HANDOFF, { stage: 'created', sessionId: 'new-session', progress: '新会话已创建', blockers: [], nextStep: '生成prompt', evidenceRefs: [] });
    expect(await service.verifyResumePacketForTransition(HANDOFF, packet.packetVersion, saved.version)).toMatchObject({
      status: 'ready', transitionVerified: true, checkpointVersion: saved.version, observedCheckpointVersion: saved.version + 1,
    });
    service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: saved.version + 1, stage: 'changed', progress: '改过摘要', blockers: [], nextStep: '继续', archiveDisposition: 'no-content-change' });
    expect(await service.verifyResumePacketForTransition(HANDOFF, packet.packetVersion, saved.version)).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint-semantics-changed' });
  });

  it('retains lifecycle facts for multiple sessions attached to one task', () => {
    const { service } = fixture();
    service.recordRuntimeStatus(HANDOFF, { stage: 'terminal', sessionId: 'session-a', progress: '第一会话结束', blockers: [], nextStep: '可接续', evidenceRefs: [] });
    service.recordRuntimeStatus(HANDOFF, { stage: 'created', sessionId: 'session-b', progress: '第二会话创建', blockers: [], nextStep: '开始执行', evidenceRefs: [] });
    expect(service.get(HANDOFF).runtimeSessions.map((item) => item.sessionId)).toEqual(['session-a', 'session-b']);
  });

  it('consumes a required session event only after an assigned archive Agent assesses a newer evidenced checkpoint', async () => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    const archiveTask = 'archive-task';
    const target = { id: HANDOFF, agentId: 'executor', cardId: 'card', execution: { status: 'running', requestId: 'target-request', sessionId: 'target-session', result: null }, snapshot: { card: { projectName: 'synthetic' } } };
    const archive = { id: archiveTask, agentId: DEFAULT_ARCHIVE_AGENT_ID, cardId: 'archive-card', execution: { status: 'running', requestId: 'archive-request', sessionId: 'archive-session', result: null }, snapshot: { card: { projectName: 'synthetic' } } };
    const handoffs = new Map([[HANDOFF, target], [archiveTask, archive]]);
    const baselineDigest = createHash('sha256').update(JSON.stringify({ stage: '', progress: '', blockers: [], nextStep: '', evidenceRefs: [] }), 'utf8').digest('hex');
    const events = [1, 2].map((id) => ({ eventId: `event-${id}`, employeeId: 'executor', taskId: HANDOFF, handoffId: HANDOFF, sessionId: 'target-session', requestId: 'target-request', eventType: 'compaction/end', eventSeq: id * 10, occurredAt: new Date().toISOString(), status: 'required', checkpointVersion: 0, summaryDigest: baselineDigest, evidenceRef: `session-event:event-${id}`, assessmentId: null }));
    let historyAuthorized = true;
    const store = {
      db,
      getHandoff: (id) => handoffs.get(id) ?? null,
      listAgents: () => [{ id: 'executor', status: 'enabled' }, { id: DEFAULT_ARCHIVE_AGENT_ID, status: 'enabled' }],
      getAgentSessionState: ({ employeeId, taskId }) => [{ employeeId, taskId, handoffId: taskId, sessionId: employeeId === DEFAULT_ARCHIVE_AGENT_ID ? 'archive-session' : 'target-session', stage: 'running', isCurrent: true, bindingVersion: 1, scopeDigest: 'a'.repeat(64) }],
      listSessionGovernanceEvents: ({ status }) => status === 'all' ? events : events.filter((item) => item.status === status),
      getAgentSessionGovernanceEvents: ({ taskId, status }) => events.filter((item) => item.taskId === taskId && item.status === status),
      getAgentSessionGovernanceEvent: (eventId) => events.find((item) => item.eventId === eventId) ?? null,
      acknowledgeSessionGovernanceEvent: ({ eventId, expectedStatus, assessmentId }) => {
        const event = events.find((item) => item.eventId === eventId);
        if (!event || event.status !== expectedStatus) return null;
        Object.assign(event, { status: 'resolved', assessmentId });
        return { ...event };
      },
    };
    const service = createContextGovernanceService({
      store,
      resolveAgentContext: ({ action }) => ['context-governance-archive-assess', 'context-governance-history-read'].includes(action)
        ? { actorId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask, handoffId: archiveTask, sessionId: 'archive-session', role: 'archive_governance' }
        : { actorId: 'executor', taskId: HANDOFF, handoffId: HANDOFF, sessionId: 'target-session', role: 'executor' },
      resolveArchiveAssignment: () => ({ assignmentId: 'assignment-1', targetTaskId: HANDOFF, projectName: 'synthetic', queueStatus: 'acknowledged' }),
      authorizeSessionHistoryRead: async () => historyAuthorized ? ({ authorized: true, grantId: 'synthetic-grant' }) : ({ authorized: false }),
      readSessionHistoryPage: async ({ eventId, beforeSeq }) => {
        const event = events.find((item) => item.eventId === eventId);
        const pivot = event.eventSeq - 2;
        return beforeSeq > pivot
          ? ({ eventId, handoffId: HANDOFF, sessionId: 'target-session', requestId: 'target-request', grantId: 'synthetic-grant', throughSeq: event.eventSeq, records: [{ seq: event.eventSeq - 1, type: 'assistant/message', data: { content: [{ type: 'text', text: '进度' }] } }, { seq: pivot, type: 'turn/start', data: { turn: eventId } }], hasMore: true, nextBeforeSeq: pivot, turnStartIncluded: false })
          : ({ eventId, handoffId: HANDOFF, sessionId: 'target-session', requestId: 'target-request', grantId: 'synthetic-grant', throughSeq: event.eventSeq, records: [{ seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '目标' }] } }], hasMore: false, nextBeforeSeq: null, turnStartIncluded: true });
      },
    });
    const checkpoint = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'post-compaction', progress: '已保存事件后的阶段检查点', blockers: [], nextStep: 'archive岗评估', archiveDisposition: 'required' });
    const listEvents = store.listSessionGovernanceEvents;
    const noiseEvents = Array.from({ length: 501 }, (_, index) => ({ eventId: `noise-${index}`, employeeId: `worker-${index}`, taskId: `other-task-${index}`, handoffId: `other-task-${index}`, status: 'required', checkpointVersion: 0, summaryDigest: baselineDigest, evidenceRef: `noise:${index}` }));
    store.listSessionGovernanceEvents = ({ limit }) => noiseEvents.slice(0, limit);
    await expect(service.prepareRotation(HANDOFF, checkpoint.version)).resolves.toMatchObject({ status: 'blocked', blockedReason: 'session-governance-event-pending' });
    expect(service.scanSessionGovernanceQueue().events.some((item) => item.eventId === events[0].eventId)).toBe(false);
    const targetPageBeforeScan = await service.readSessionGovernanceHistoryPage({ eventId: events[0].eventId });
    expect(targetPageBeforeScan).toMatchObject({ status: 'read', eventId: events[0].eventId });
    store.listSessionGovernanceEvents = listEvents;
    const queue = service.scanSessionGovernanceQueue();
    expect(queue.events).toHaveLength(2);
    expect(queue.events[0]).toMatchObject({ eventId: events[0].eventId, assessmentReady: true, checkpointVersionNow: checkpoint.version, baselineMatchesCurrent: false });
    await expect(service.prepareRotation(HANDOFF, checkpoint.version)).resolves.toMatchObject({ status: 'blocked', blockedReason: 'session-governance-event-pending' });
    const page = targetPageBeforeScan;
    expect(page).toMatchObject({ status: 'read', sessionId: events[0].sessionId, throughSeq: events[0].eventSeq, hasMore: true, cursor: '8' });
    await expect(service.readSessionGovernanceHistoryPage({ eventId: events[0].eventId, cursor: '7' })).rejects.toThrow('context-governance-history-cursor-unissued');
    await expect(service.assessSessionGovernanceEventAsArchive({ eventId: events[0].eventId, targetHandoffId: HANDOFF, expectedVersion: checkpoint.version, sourceDigest: queue.events[0].sourceDigest, disposition: 'no-content-change', note: '第一页还未到turn开始，不能作无需正式变更结论。', evidenceRefs: [events[0].evidenceRef, page.evidenceRef] }))
      .rejects.toThrow('context-governance-history-recovery-incomplete');
    const secondPage = await service.readSessionGovernanceHistoryPage({ eventId: events[0].eventId, cursor: page.cursor });
    expect(secondPage).toMatchObject({ status: 'read', hasMore: false, cursor: null });
    historyAuthorized = false;
    expect(await service.readSessionGovernanceHistoryPage({ eventId: events[0].eventId })).toMatchObject({ status: 'blocked', blockedReason: 'session-history-content-not-authorized' });
    historyAuthorized = true;
    const assessed = await service.assessSessionGovernanceEventAsArchive({ eventId: events[0].eventId, targetHandoffId: HANDOFF, expectedVersion: checkpoint.version, sourceDigest: queue.events[0].sourceDigest, disposition: 'no-content-change', note: '已复核完整目标turn：未找到未保存成果，当前摘要沿用此前阶段记录；仍未知的外部事项明确列为阻塞。新会话恢复时先简述上一阶段事实并继续执行下一步，不将未验证内容写成成果。', evidenceRefs: [events[0].evidenceRef, page.evidenceRef, secondPage.evidenceRef] });
    expect(assessed.event).toMatchObject({ status: 'resolved', assessmentId: expect.stringMatching(/^event-assess:/) });
    await expect(service.prepareRotation(HANDOFF, checkpoint.version)).resolves.toMatchObject({ status: 'blocked', blockedReason: 'session-governance-event-pending' });
    const secondEventPage = await service.readSessionGovernanceHistoryPage({ eventId: events[1].eventId });
    const secondEventLastPage = await service.readSessionGovernanceHistoryPage({ eventId: events[1].eventId, cursor: secondEventPage.cursor });
    const assessedSecond = await service.assessSessionGovernanceEventAsArchive({ eventId: events[1].eventId, targetHandoffId: HANDOFF, expectedVersion: checkpoint.version, sourceDigest: queue.events[1].sourceDigest, disposition: 'no-content-change', note: '第二个compaction事件的完整目标turn已核对；复用同版本阶段检查点，保留下一步与未知范围。', evidenceRefs: [events[1].evidenceRef, secondEventPage.evidenceRef, secondEventLastPage.evidenceRef] });
    expect(assessedSecond.event).toMatchObject({ status: 'resolved', assessmentId: expect.stringMatching(/^event-assess:/) });
    const packet = await service.prepareRotation(HANDOFF, checkpoint.version);
    expect(packet).toMatchObject({ status: 'ready', archive: { status: 'governance_no_content_change', ready: true, archiveSummary: expect.stringContaining('已复核完整目标turn'), archiveEvidenceRefs: expect.arrayContaining([events[0].evidenceRef, page.evidenceRef, secondPage.evidenceRef, events[1].evidenceRef, secondEventPage.evidenceRef, secondEventLastPage.evidenceRef]) } });
    service.recordRuntimeStatus(HANDOFF, { stage: 'created', sessionId: 'resumed-session', progress: '新会话已创建', blockers: [], nextStep: '提示前校验', evidenceRefs: [] });
    expect(await service.verifyResumePacketForTransition(HANDOFF, packet.packetVersion, checkpoint.version)).toMatchObject({ status: 'ready', transitionVerified: true, observedCheckpointVersion: checkpoint.version + 1 });
  });

  it('retains the full session association history beyond fifty sessions', () => {
    const { service } = fixture();
    for (let index = 0; index < 51; index += 1) {
      service.recordRuntimeStatus(HANDOFF, { stage: 'created', sessionId: `session-${index}`, progress: 'created', blockers: [], nextStep: 'continue', evidenceRefs: [] });
    }
    const sessions = service.get(HANDOFF).runtimeSessions;
    expect(sessions).toHaveLength(51);
    expect(sessions[0].sessionId).toBe('session-0');
  });

  it('keeps checkpoints for both requests on a reused session and discards late observations', () => {
    const { service, handoff } = fixture();
    const record = { sessionId: handoff.execution.sessionId, requestId: 'request-1', stage: 'terminal', progress: 'first request',
      blockers: [], nextStep: 'verify', evidenceRefs: [] };
    service.recordRuntimeStatus(HANDOFF, { ...record, requestId: undefined, progress: 'legacy checkpoint' });
    const first = service.recordRuntimeStatus(HANDOFF, record);
    expect(first.runtimeSessions).toMatchObject([{ progress: 'legacy checkpoint' }, { requestId: 'request-1', stage: 'terminal' }]);
    expect(first.runtimeSessions[0]).not.toHaveProperty('requestId');
    handoff.execution.requestId = 'request-2';
    const second = service.recordRuntimeStatus(HANDOFF, { ...record, requestId: 'request-2', stage: 'running', progress: 'new request' });
    expect(second.version).toBe(first.version + 1);
    expect(second.runtimeSessions).toMatchObject([
      { progress: 'legacy checkpoint' },
      { requestId: 'request-1', stage: 'terminal', progress: 'first request' },
      { requestId: 'request-2', stage: 'running', progress: 'new request' },
    ]);
    service.recordRuntimeStatus(HANDOFF, record);
    service.recordRuntimeStatus(HANDOFF, { ...record, requestId: 'request-2', sessionId: 'old-session' });
    expect(service.get(HANDOFF)).toEqual(second);
    const finished = service.recordRuntimeStatus(HANDOFF, { ...record, requestId: 'request-2', progress: 'second request finished' });
    expect(finished.runtimeSessions).toMatchObject([
      { progress: 'legacy checkpoint' },
      { requestId: 'request-1', stage: 'terminal', progress: 'first request' },
      { requestId: 'request-2', stage: 'terminal', progress: 'second request finished' },
    ]);
  });

  it('rejects a ready packet when the real handoff execution binding changes', async () => {
    const { service, handoff } = fixture();
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'ready', progress: '人工摘要', blockers: [], nextStep: '接续', archiveDisposition: 'no-content-change' });
    const packet = await service.prepareRotation(HANDOFF, saved.version);
    handoff.execution = { status: 'completed', requestId: 'request-1', sessionId: 'session-1', result: { summary: '合成结果' } };
    const blocked = await service.readResumePacket(HANDOFF, packet.packetVersion, saved.version);
    expect(blocked).toMatchObject({ status: 'blocked', blockedReason: 'handoff-changed', executionBinding: { status: 'completed', requestId: 'request-1', sessionId: 'session-1' } });
    expect(blocked).not.toHaveProperty('checkpoint');
  });

  it('rechecks the handoff execution binding after asynchronous archive inspection', async () => {
    let resolveView;
    let service;
    const archiveMaintenance = {
      getSummary(id) { const source = service.getCheckpointArchiveSource(HANDOFF, 1); return { id, sourceId: HANDOFF, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: source.summaryDigest }; },
      getOwnerView: () => new Promise((resolve) => { resolveView = resolve; }),
    };
    const f = fixture({ archiveMaintenance });
    service = f.service;
    const { handoff } = f;
    const saved = service.saveCheckpoint({ handoffId: HANDOFF, expectedVersion: 0, stage: 'ready', progress: '摘要', blockers: [], nextStep: '接续', archiveDisposition: 'required' });
    await service.attachArchiveProposal(HANDOFF, saved.version, 'proposal');
    const preparing = service.prepareRotation(HANDOFF, saved.version);
    handoff.execution = { status: 'running', requestId: 'request-2', sessionId: 'session-2', result: null };
    resolveView({ id: 'proposal', status: 'written', currentMatchesProposal: true, proposalDigest: 'digest', sourceId: HANDOFF, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: service.getCheckpointArchiveSource(HANDOFF, 1).summaryDigest, reviews: [{ reviewType: 'owner', decision: 'approved' }, { reviewType: 'independent_agent', decision: 'approved' }] });
    await expect(preparing).rejects.toThrow('context-governance-handoff-changed');
  });
});
