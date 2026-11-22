import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { createTargetAttributionIntake } from '../src/host/target-attribution-intake.mjs';

const stores = [];
const directories = [];

async function fixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'target-attribution-intake-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  ensureDefaultOrganization(store);
  const targetService = createUnassignedTargetHandoffService(store);
  return { store, targetService, intake: createTargetAttributionIntake({ store, unassignedTargetHandoff: targetService }) };
}

function handoffCount(store) {
  return Number(store.db.prepare(`SELECT COUNT(*) AS count FROM workbench_unassigned_target_attribution_handoffs`).get().count);
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('D064 pending attribution intake', () => {
  it('idempotently ensures one current CEO task without queueing or issuing Native grants', async () => {
    const { store, targetService, intake } = await fixture();
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '按业务语义判断这个待归属目标；原文应保留并在任务中按需读取。' });
    const revision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision;

    const [first, concurrentRetry] = await Promise.all([
      Promise.resolve().then(() => intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: revision })),
      Promise.resolve().then(() => intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: revision })),
    ]);

    expect(first).toMatchObject({ status: 'pending', targetId: target.id, targetRevision: revision,
      handoff: { agentId: 'dsh-workbench-default-org-v1-ceo', execution: { status: 'pending' } } });
    expect(concurrentRetry.handoffId).toBe(first.handoffId);
    expect(targetService.getTargetForAttributionHandoff(first.handoffId)).toMatchObject({ targetRevision: revision, current: true });
    expect(handoffCount(store)).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations').get().count).toBe(0);
  });

  it('refuses a stale save revision and creates a distinct task only for the new current revision', async () => {
    const { store, targetService, intake } = await fixture();
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '新目标先待归属' });
    const initialRevision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision;
    const first = intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: initialRevision });
    const card = store.saveCard({ title: '后来确认的卡片', projectName: 'AI一人公司' });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: null, expectedCardId: card.id });
    const currentRevision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision;

    expect(intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: initialRevision }))
      .toMatchObject({ status: 'stale', expectedRevision: initialRevision, currentRevision });
    const latest = intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: currentRevision });
    expect(latest.status).toBe('pending');
    expect(latest.handoffId).not.toBe(first.handoffId);
    expect(targetService.getTargetForAttributionHandoff(first.handoffId).current).toBe(false);
    expect(targetService.getTargetForAttributionHandoff(latest.handoffId).current).toBe(true);
    expect(handoffCount(store)).toBe(2);
  });

  it('returns associated or clarification states without creating a task', async () => {
    const { store, intake } = await fixture();
    const associated = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '已关联目标' });
    const card = store.saveCard({ title: '已有业务卡' });
    const linked = store.updateUnassignedTargetCard({ targetId: associated.id, cardId: card.id, expectedCardId: null });
    const linkedRevision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(linked.id).revision;
    expect(intake.ensurePendingAttribution({ targetId: linked.id, expectedRevision: linkedRevision }))
      .toMatchObject({ status: 'already-attributed', cardId: card.id });

    const clarified = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '需用户补充的目标' });
    store.db.prepare('UPDATE workbench_unassigned_targets SET attribution_question=? WHERE id=?')
      .run('请确认归属范围', clarified.id);
    const clarifiedRevision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(clarified.id).revision;
    expect(intake.ensurePendingAttribution({ targetId: clarified.id, expectedRevision: clarifiedRevision }))
      .toMatchObject({ status: 'needs-clarification', attributionQuestion: '请确认归属范围' });
    expect(handoffCount(store)).toBe(0);
  });

  it('reports a clarification change that lands while creating the revision-bound handoff', async () => {
    const { store, targetService } = await fixture();
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '在创建期间进入待澄清状态' });
    const revision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision;
    const intake = createTargetAttributionIntake({ store, unassignedTargetHandoff: {
      ...targetService,
      createAttributionHandoff(targetId) {
        const handoff = targetService.createAttributionHandoff(targetId);
        store.db.prepare('UPDATE workbench_unassigned_targets SET attribution_question=? WHERE id=?')
          .run('请确认目标项目', targetId);
        return handoff;
      },
    } });

    expect(intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: revision }))
      .toMatchObject({ status: 'stale', expectedRevision: revision, currentRevision: revision, handoffStatus: 'pending' });
    expect(handoffCount(store)).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
  });

  it('returns cancelled and existing started or terminal states without creating another task', async () => {
    const { store, intake } = await fixture();
    const cancelledTarget = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '取消后不得复活' });
    const cancelledRevision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(cancelledTarget.id).revision;
    const cancelledTask = intake.ensurePendingAttribution({ targetId: cancelledTarget.id, expectedRevision: cancelledRevision });
    store.queueHandoffExecution(cancelledTask.handoffId);
    store.cancelQueuedHandoff(cancelledTask.handoffId);
    expect(intake.ensurePendingAttribution({ targetId: cancelledTarget.id, expectedRevision: cancelledRevision }))
      .toMatchObject({ status: 'cancelled', handoffId: cancelledTask.handoffId });

    for (const status of ['starting', 'running', 'completed', 'failed', 'interrupted']) {
      const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: `已存在${status}状态的归属任务` });
      const revision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision;
      const created = intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: revision });
      store.db.prepare('UPDATE workbench_handoffs SET execution_status=?,execution_session_id=?,execution_request_id=? WHERE id=?')
        .run(status, `session-${status}`, `request-${status}`, created.handoffId);
      const existing = intake.ensurePendingAttribution({ targetId: target.id, expectedRevision: revision });
      expect(existing).toMatchObject({ status, handoffId: created.handoffId });
    }
    expect(handoffCount(store)).toBe(6);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations').get().count).toBe(0);
  });
});
