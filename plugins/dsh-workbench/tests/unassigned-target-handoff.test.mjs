import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';

const directories = [];
const stores = [];
const apis = [];

async function fixture({ owner = true } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-target-handoff-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  const agent = owner ? await store.createAgent({ name: '目标负责人', description: '测试职责' }) : null;
  let card = store.saveCard({ title: '目标卡片', description: '测试用现有卡片', responsibleAgentId: agent?.id ?? null });
  if (owner) card = store.saveCard({ ...card, responsibleAgentId: agent.id });
  const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '保留已保存的原始目标' });
  const attributed = store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
  return { store, target: attributed, card, agent };
}

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('unassigned target to handoff bridge', () => {
  it('creates one pending handoff from the current card owner and returns it on retries', async () => {
    const { store, target, card, agent } = await fixture();
    const service = createUnassignedTargetHandoffService(store);
    const first = service.create(target.id);
    const retry = service.create(target.id);
    expect(first).toMatchObject({ goal: target.goal, cardId: card.id, agentId: agent.id, execution: { status: 'pending' } });
    expect(retry.id).toBe(first.id);
    expect(service.get(target.id).id).toBe(first.id);
    expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count)).toBe(1);
    expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_unassigned_target_handoffs').get().count)).toBe(1);

    const otherCard = store.saveCard({ title: '后来改归属', responsibleAgentId: agent.id });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: otherCard.id, expectedCardId: card.id });
    expect(service.create(target.id).id).toBe(first.id);
    expect(service.create(target.id).snapshot.card.id).toBe(card.id);
  });

  it('rejects missing attribution or owner without creating a handoff', async () => {
    const { store, target } = await fixture({ owner: false });
    const service = createUnassignedTargetHandoffService(store);
    await expect(Promise.resolve().then(() => service.create(target.id))).rejects.toThrow('unassigned-target-card-needs-owner');
    expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count)).toBe(0);
  });

  it('creates a CEO attribution task without inventing a target card and freezes the target revision', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-target-attribution-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal: '判断这个未归属目标属于哪个项目' });
    const revision = store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision;
    const service = createUnassignedTargetHandoffService(store);
    const handoff = service.createAttributionHandoff(target.id);
    expect(handoff).toMatchObject({ agentId: 'dsh-workbench-default-org-v1-ceo', execution: { status: 'pending' } });
    expect(handoff.goal.length).toBeLessThan(500);
    expect(handoff.goal).not.toContain(target.goal);
    expect(handoff.goal).toContain('inspect-target');
    expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
    expect(service.getTargetForAttributionHandoff(handoff.id)).toMatchObject({ targetRevision: revision, current: true });
    expect(service.createAttributionHandoff(target.id).id).toBe(handoff.id);
    const card = store.getCard('dsh-workbench-default-card-v1-workbench');
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
    expect(service.getTargetForAttributionHandoff(handoff.id).current).toBe(false);
  });

  it('keeps a maximum length target in its durable source while creating a short attribution task', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-target-attribution-long-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const goal = '目标'.repeat(250);
    const target = store.saveUnassignedTarget({ requestId: randomUUID(), goal });
    const handoff = createUnassignedTargetHandoffService(store).createAttributionHandoff(target.id);
    expect(handoff.goal.length).toBeLessThan(500);
    expect(handoff.goal).toContain('inspect-target');
    expect(handoff.goal).not.toContain(goal);
    expect(store.getUnassignedTarget(target.id).goal).toBe(goal);
  });

  it('rolls back handoff creation if the unique target link cannot be saved', async () => {
    const { store, target } = await fixture();
    const service = createUnassignedTargetHandoffService(store);
    store.db.exec(`CREATE TRIGGER reject_target_handoff_link BEFORE INSERT ON workbench_unassigned_target_handoffs BEGIN SELECT RAISE(ABORT,'link-rejected'); END;`);
    expect(() => service.create(target.id)).toThrow('link-rejected');
    expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count)).toBe(0);
    expect(service.get(target.id)).toBeNull();
  });

  it('wires the owner action through same-origin preview and exposes the existing handoff link', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-target-handoff-api-'));
    directories.push(stateDir);
    const api = await createPreviewApi({ WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir });
    apis.push(api);
    const workspace = await api.call('getWorkspace', []);
    expect(workspace.unassignedTargetHandoffCapability).toBe(true);
    const card = workspace.cards.find((item) => item.responsibleAgentId);
    const target = await api.call('saveUnassignedTarget', [{ requestId: randomUUID(), goal: '保持原始目标文本并创建待启动交办' }]);
    await api.call('updateUnassignedTargetCard', [{ targetId: target.id, cardId: card.id, expectedCardId: null }]);
    await expect(api.call('createUnassignedTargetHandoff', [{ targetId: target.id }])).rejects.toThrow('same-origin-unassigned-target-handoff-required');
    const handoff = await api.callFromSameOriginPreview('createUnassignedTargetHandoff', [{ targetId: target.id }]);
    expect(handoff).toMatchObject({ goal: target.goal, cardId: card.id, agentId: card.responsibleAgentId, execution: { status: 'pending' } });
    expect((await api.callFromSameOriginPreview('createUnassignedTargetHandoff', [{ targetId: target.id }])).id).toBe(handoff.id);
    expect((await api.call('getWorkspace', [])).unassignedTargets.find((item) => item.id === target.id).handoffId).toBe(handoff.id);
  });
});
