import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';

const resources = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-create-receipt-'));
  const store = new WorkbenchStore(dir);
  resources.push({ dir, store });
  return { dir, store };
}
afterEach(() => {
  for (const { dir, store } of resources.splice(0)) {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('handoff create receipt readback', () => {
  it('returns the full original handoff by request ID and null for a valid missing ID', () => {
    const { store } = fixture();
    ensureDefaultOrganization(store);
    const card = store.listCards()[0];
    const agent = store.listAgents()[0];
    const requestId = randomUUID();
    const saved = store.createHandoff({ requestId, goal: 'synthetic handoff receipt', cardId: card.id, agentId: agent.id });

    expect(store.getHandoffCreateReceipt(requestId)).toEqual(saved);
    expect(store.getHandoffCreateReceipt(randomUUID())).toBeNull();
    expect(() => store.getHandoffCreateReceipt('malformed')).toThrow('invalid-handoff-create-request-id');
  });

  it('is exposed only through the normally scoped Owner product action', async () => {
    const { dir, store } = fixture();
    ensureDefaultOrganization(store);
    const card = store.listCards()[0];
    const agent = store.listAgents()[0];
    const requestId = randomUUID();
    const saved = store.createHandoff({ requestId, goal: 'synthetic owner readback', cardId: card.id, agentId: agent.id });
    const product = await createDesktopProduct({ store, stateDir: dir });
    try {
      expect(() => product.actions.getHandoffCreateReceipt({ requestId })).toThrow('owner-required');
      expect(product.invokeOwnerAction('getHandoffCreateReceipt', [{ requestId }])).toEqual(saved);
      expect(() => product.invokeOwnerAction('getHandoffCreateReceipt', [{ requestId, role: 'owner' }])).toThrow();
    } finally {
      await product.close();
    }
  });

  it('checks the current default assignee before creating work and still returns the original receipt on retry', async () => {
    const { store } = fixture();
    const card = store.saveCard({ title: '合成交办卡片', projectName: '合成项目' });
    const former = await store.createAgent({ name: '原负责人', projectName: '合成项目' });
    const current = await store.createAgent({ name: '现负责人', projectName: '合成项目' });
    store.saveCard({ ...card, responsibleAgentId: former.id });
    const original = { requestId: randomUUID(), goal: '原交办', cardId: card.id, agentId: former.id, requireCardAssignee: true };
    const saved = store.createHandoff(original);
    store.saveCard({ ...card, responsibleAgentId: current.id });

    expect(store.createHandoff(original)).toEqual(saved);
    for (const input of [{}, { query: true }]) {
      const requestId = randomUUID();
      expect(() => store.createHandoff({ ...original, ...input, requestId })).toThrow('handoff-card-owner-changed');
      expect(store.getHandoffCreateReceipt(requestId)).toBeNull();
    }
    const reassigned = store.createHandoff({ ...original, requestId: randomUUID(), agentId: current.id });
    expect(reassigned).toMatchObject({ agentId: current.id, execution: { status: 'pending' } });
    const temporary = store.createHandoff({ requestId: randomUUID(), goal: '临时指派', cardId: card.id, agentId: former.id, temporaryReason: '代班' });
    expect(temporary.snapshot.temporaryAssignment.reason).toBe('代班');
  });
});
