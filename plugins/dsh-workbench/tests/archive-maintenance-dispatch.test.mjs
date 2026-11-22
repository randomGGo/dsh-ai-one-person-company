import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { createArchiveMaintenanceDispatchService } from '../src/host/archive-maintenance-dispatch.mjs';

const directories = [];
const stores = [];
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

function fixture(initialItems = null) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-maintenance-dispatch-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  const card = store.getCard('dsh-workbench-default-card-v1-workbench');
  const target = store.createHandoff({ requestId: randomUUID(), goal: '合成待治理来源', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
  const digest = hash('source-version-one');
  let items = initialItems ?? [{ handoffId: target.id, checkpointVersion: 2, sourceDigest: digest,
    projectName: card.projectName, taskStatus: 'running', status: 'pending-assessment' }];
  const governanceTaskIds = new Set();
  let archiveContext = null;
  const scanRequiredMaintenanceQueue = vi.fn(({ limit, projectName } = {}) => ({ ready: true,
    items: items.filter((item) => projectName === undefined || item.projectName === projectName).slice(0, limit ?? 500) }));
  const service = createArchiveMaintenanceDispatchService({ store, scanRequiredMaintenanceQueue,
    resolveCurrentArchiveContext: () => archiveContext, isGovernanceSource: ({ handoff }) => governanceTaskIds.has(handoff.id),
    authorizeOwnerDispatch: ({ projectName }) => projectName === card.projectName });
  return { store, card, target, digest, service, scanRequiredMaintenanceQueue,
    setItems(value) { items = value; },
    governanceTaskIds,
    activateArchiveTask(archiveTaskId) {
      const sessionId = randomUUID();
      const requestId = randomUUID();
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(sessionId, requestId, archiveTaskId);
      store.recordAgentSession({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTaskId, sessionId,
        scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default' } });
      archiveContext = { actorId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTaskId, handoffId: archiveTaskId, sessionId, requestId };
    },
  };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Host-created archive maintenance dispatch', () => {
  it('deduplicates a current checkpoint source into a pending archive task without starting it', () => {
    const f = fixture();
    const first = f.service.scanAndDispatch();
    expect(first).toMatchObject({ ready: true, createdCount: 1, existingCount: 0, blockedCount: 0 });
    const assignment = first.items[0].assignment;
    const archiveTask = f.store.getHandoff(assignment.archiveHandoffId);
    expect(archiveTask).toMatchObject({ agentId: DEFAULT_ARCHIVE_AGENT_ID, cardId: f.card.id, execution: { status: 'pending' } });
    expect(archiveTask.snapshot.card.projectName).toBe(f.card.projectName);
    const repeated = f.service.scanAndDispatch();
    expect(repeated).toMatchObject({ createdCount: 0, existingCount: 1, blockedCount: 0 });
    expect(repeated.items[0].assignment).toEqual(assignment);
    expect(f.store.listHandoffs().filter((item) => item.agentId === DEFAULT_ARCHIVE_AGENT_ID)).toHaveLength(1);
    expect(f.scanRequiredMaintenanceQueue).toHaveBeenCalledTimes(2);
  });

  it('continues a bounded controlled scan past an existing receipt and a blocked system source, creating one new assignment', () => {
    const f = fixture();
    const existing = f.service.scanAndDispatch().items[0].assignment;
    const blockedTarget = f.store.createHandoff({ requestId: randomUUID(), goal: '合成系统来源', cardId: f.card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const nextTarget = f.store.createHandoff({ requestId: randomUUID(), goal: '合成后续来源', cardId: f.card.id, agentId: DEFAULT_CEO_AGENT_ID });
    f.governanceTaskIds.add(blockedTarget.id);
    f.setItems([
      { handoffId: f.target.id, sourceKind: 'checkpoint', checkpointVersion: 2, sourceDigest: f.digest,
        projectName: f.card.projectName, status: 'pending-assessment' },
      { handoffId: blockedTarget.id, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: hash('blocked'),
        projectName: f.card.projectName, status: 'pending-assessment' },
      { handoffId: nextTarget.id, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: hash('next-ready'),
        projectName: f.card.projectName, status: 'pending-assessment' },
    ]);

    const result = f.service.scanAndDispatch({ projectName: f.card.projectName, limit: 500, createLimit: 1, continueScanning: true });
    expect(result).toMatchObject({ ready: true, createdCount: 1, blockedCount: 1 });
    expect(result.items.find((item) => item.assignment?.assignmentId === existing.assignmentId)?.created).toBe(false);
    expect(result.items.find((item) => item.blockedReason)?.blockedReason).toBe('archive-maintenance-system-source-excluded');
    const added = result.items.find((item) => item.created === true)?.assignment;
    expect(added).toMatchObject({ sourceId: nextTarget.id, projectName: f.card.projectName, status: 'pending' });
    expect(f.store.listHandoffs().filter((item) => item.agentId === DEFAULT_ARCHIVE_AGENT_ID)).toHaveLength(2);
  });

  it('requires an Owner project scope and skips blocked sources before applying the creation limit', () => {
    const f = fixture();
    const laterTarget = f.store.createHandoff({ requestId: randomUUID(), goal: '另一可派发的合成来源',
      cardId: f.card.id, agentId: DEFAULT_CEO_AGENT_ID });
    f.setItems([
      { handoffId: 'other-project-source', sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: hash('other'),
        projectName: '其他项目', status: 'pending-assessment' },
      { handoffId: 'blocked-checkpoint', sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: hash('blocked'),
        projectName: f.card.projectName, status: 'blocked' },
      { handoffId: f.target.id, sourceKind: 'checkpoint', checkpointVersion: 2, sourceDigest: f.digest,
        projectName: f.card.projectName, status: 'pending-assessment' },
      { handoffId: laterTarget.id, sourceKind: 'checkpoint', checkpointVersion: 1, sourceDigest: hash('later'),
        projectName: f.card.projectName, status: 'pending-assessment' },
    ]);
    expect(() => f.service.scanAndDispatchForOwner({ limit: 1 })).toThrow('owner-authorization-required');
    const result = f.service.scanAndDispatchForOwner({ projectName: f.card.projectName, limit: 1 });
    expect(result).toMatchObject({ ready: true, createdCount: 1, blockedCount: 0 });
    expect(result.items).toMatchObject([{ assignment: { sourceId: f.target.id } }]);
    expect(f.scanRequiredMaintenanceQueue).toHaveBeenCalledExactlyOnceWith({ limit: 500, projectName: f.card.projectName });
  });

  it('requires the exact running Archive task and its acknowledged source assignment before resolution', () => {
    const f = fixture();
    const assignment = f.service.scanAndDispatch().items[0].assignment;
    expect(() => f.service.listForCurrentArchiveTask()).toThrow('identity-invalid');
    f.activateArchiveTask(assignment.archiveHandoffId);
    expect(f.service.listForCurrentArchiveTask()).toMatchObject({ items: [{ assignmentId: assignment.assignmentId, status: 'pending' }] });
    expect(f.service.resolveAssignment({ archiveTaskId: assignment.archiveHandoffId, targetHandoffId: f.target.id })).toBeNull();
    const acknowledged = f.service.acknowledgeForCurrentArchiveTask({ assignmentId: assignment.assignmentId });
    expect(acknowledged).toMatchObject({ status: 'acknowledged', sourceKind: 'checkpoint', sourceId: f.target.id, sourceDigest: f.digest });
    expect(f.service.resolveAssignment({ archiveTaskId: assignment.archiveHandoffId, targetHandoffId: f.target.id }))
      .toMatchObject({ assignmentId: assignment.assignmentId, targetTaskId: f.target.id, projectName: f.card.projectName, queueStatus: 'acknowledged' });
    expect(() => f.service.resolveAssignment({ archiveTaskId: 'forged-task', targetHandoffId: f.target.id })).toThrow('identity-invalid');
  });

  it('keeps an acknowledged assignment current through normal assessment and proposal outcomes', () => {
    const f = fixture();
    const assignment = f.service.scanAndDispatch().items[0].assignment;
    f.activateArchiveTask(assignment.archiveHandoffId);
    f.service.acknowledgeForCurrentArchiveTask({ assignmentId: assignment.assignmentId });
    for (const status of ['assessed-no-content-change', 'proposal-review', 'proposal-written']) {
      f.setItems([{ handoffId: f.target.id, checkpointVersion: 2, sourceDigest: f.digest,
        projectName: f.card.projectName, taskStatus: 'running', status }]);
      expect(f.service.listForCurrentArchiveTask().items[0]).toMatchObject({ assignmentId: assignment.assignmentId, status: 'acknowledged' });
      expect(f.service.resolveAssignment({ archiveTaskId: assignment.archiveHandoffId, targetHandoffId: f.target.id }))
        .toMatchObject({ assignmentId: assignment.assignmentId, sourceDigest: f.digest });
    }
    f.setItems([{ handoffId: f.target.id, checkpointVersion: 2, sourceDigest: f.digest,
      projectName: f.card.projectName, taskStatus: 'running', status: 'proposal-needs-recovery' }]);
    expect(f.service.listForCurrentArchiveTask().items[0]).toMatchObject({ assignmentId: assignment.assignmentId, status: 'blocked', blockedReason: 'source-proposal-needs-recovery' });
    expect(f.service.resolveAssignment({ archiveTaskId: assignment.archiveHandoffId, targetHandoffId: f.target.id })).toBeNull();
  });

  it('creates a new assignment for a changed digest and refuses stale acknowledgement or resolution', () => {
    const f = fixture();
    const oldAssignment = f.service.scanAndDispatch().items[0].assignment;
    f.activateArchiveTask(oldAssignment.archiveHandoffId);
    f.service.acknowledgeForCurrentArchiveTask({ assignmentId: oldAssignment.assignmentId });
    const newDigest = hash('source-version-two');
    f.setItems([{ handoffId: f.target.id, checkpointVersion: 3, sourceDigest: newDigest,
      projectName: f.card.projectName, taskStatus: 'running', status: 'pending-assessment' }]);
    const next = f.service.scanAndDispatch();
    expect(next).toMatchObject({ createdCount: 1, existingCount: 0 });
    expect(f.service.listForCurrentArchiveTask().items[0]).toMatchObject({ assignmentId: oldAssignment.assignmentId, status: 'stale' });
    expect(() => f.service.acknowledgeForCurrentArchiveTask({ assignmentId: oldAssignment.assignmentId })).toThrow('source-not-dispatchable');
    expect(f.service.resolveAssignment({ archiveTaskId: oldAssignment.archiveHandoffId, targetHandoffId: f.target.id })).toBeNull();
  });

  it('does not dispatch awaiting-review, blocked, proposal, invalid, or project-mismatched rows', () => {
    const f = fixture();
    f.setItems([
      { sourceKind: 'handoff_result', sourceId: 'synthetic-unaccepted-result', sourceDigest: hash('awaiting'), projectName: 'AI一人公司', status: 'awaiting-review' },
      { handoffId: 'missing', checkpointVersion: 1, sourceDigest: hash('blocked'), projectName: 'AI一人公司', status: 'blocked' },
      { handoffId: 'missing', checkpointVersion: 1, sourceDigest: hash('review'), projectName: 'AI一人公司', status: 'proposal-review' },
      { handoffId: f.target.id, checkpointVersion: 1, sourceDigest: hash('wrong-project'), projectName: '另一个项目', status: 'pending-assessment' },
    ]);
    expect(f.service.scanAndDispatch()).toMatchObject({ createdCount: 0, existingCount: 0, blockedCount: 1, items: [{ blockedReason: 'archive-maintenance-source-card-binding-invalid' }] });
    expect(f.store.listHandoffs().filter((item) => item.agentId === DEFAULT_ARCHIVE_AGENT_ID)).toHaveLength(0);
  });

  it('rechecks the current card and project before creating a task', () => {
    const f = fixture();
    const latestDigest = hash('source-version-latest');
    f.store.db.prepare('UPDATE workbench_cards SET project_name=? WHERE id=?').run('改名项目', f.card.id);
    expect(f.service.scanAndDispatch()).toMatchObject({ createdCount: 0, blockedCount: 1 });
    expect(f.store.listHandoffs().filter((item) => item.agentId === DEFAULT_ARCHIVE_AGENT_ID)).toHaveLength(0);
  });

  it('resolves non-checkpoint source versions and excludes self-dispatched and known governance tasks', () => {
    const f = fixture([]);
    const accepted = f.store.createHandoff({ requestId: randomUUID(), goal: '合成已验收成果', cardId: f.card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const failed = f.store.createHandoff({ requestId: randomUUID(), goal: '合成失败来源', cardId: f.card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const systemTask = f.store.createHandoff({ requestId: randomUUID(), goal: '合成CEO巡查任务', cardId: f.card.id, agentId: DEFAULT_CEO_AGENT_ID });
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed' WHERE id=?").run(accepted.id);
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?").run(failed.id);
    f.governanceTaskIds.add(systemTask.id);
    const items = [
      { sourceKind: 'handoff', sourceId: accepted.id, sourceDigest: hash('accepted-result'), projectName: f.card.projectName, status: 'pending-assessment' },
      { sourceKind: 'handoff_runtime', sourceId: failed.id, sourceDigest: hash('failure-state'), projectName: f.card.projectName, status: 'pending-assessment' },
      { sourceKind: 'handoff', sourceId: systemTask.id, sourceDigest: hash('system-task'), projectName: f.card.projectName, status: 'pending-assessment' },
    ];
    f.setItems(items);
    const result = f.service.scanAndDispatch();
    expect(result).toMatchObject({ createdCount: 2, blockedCount: 1 });
    expect(result.items.filter((item) => item.assignment).map((item) => item.assignment.sourceKind)).toEqual(['handoff', 'handoff_runtime']);

    const acceptedAssignment = result.items.find((item) => item.assignment?.sourceKind === 'handoff').assignment;
    f.activateArchiveTask(acceptedAssignment.archiveHandoffId);
    f.service.acknowledgeForCurrentArchiveTask({ assignmentId: acceptedAssignment.assignmentId });
    expect(f.service.resolveAssignment({ archiveTaskId: acceptedAssignment.archiveHandoffId, targetHandoffId: accepted.id }))
      .toMatchObject({ sourceKind: 'handoff', sourceDigest: hash('accepted-result') });

    const dispatchedTask = f.store.getHandoff(acceptedAssignment.archiveHandoffId);
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ summary: 'synthetic result' }), dispatchedTask.id);
    f.setItems([{ sourceKind: 'handoff', sourceId: dispatchedTask.id, sourceDigest: hash('archive-task-result'), projectName: f.card.projectName, status: 'pending-assessment' }]);
    expect(f.service.scanAndDispatch()).toMatchObject({ createdCount: 0, blockedCount: 1 });
    expect(f.store.listHandoffs().filter((item) => item.agentId === DEFAULT_ARCHIVE_AGENT_ID)).toHaveLength(2);
  });
});
