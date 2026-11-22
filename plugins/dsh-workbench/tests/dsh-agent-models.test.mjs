import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createDshAgentModels } from '../src/host/dsh-agent-models.mjs';

const stateDirs = [];

function createStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-models-'));
  stateDirs.push(stateDir);
  return { stateDir, store: new WorkbenchStore(stateDir) };
}

function catalog() {
  return {
    default: { provider: 'provider-a', model: 'same-id', apiKey: 'must-not-leak' },
    groups: [
      { id: 'provider-a', name: '供应商甲', models: [{ id: 'same-id', name: '模型甲', endpoint: 'secret' }] },
      { id: 'provider-b', name: '供应商乙', models: [{ id: 'same-id', name: '模型乙' }] },
    ],
    failures: [{ id: 'provider-secret', name: '凭据异常', message: 'raw secret error' }],
  };
}

afterEach(() => {
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('DSH Agent model selection', () => {
  it('only exposes safe catalog fields, distinguishes duplicate IDs by provider, and persists without changing Agent instructions', async () => {
    const { stateDir, store } = createStore();
    try {
      const agent = await store.createAgent({ name: 'Profile Agent', instructions: '# 保留原指令' });
      const service = createDshAgentModels({ store, getModelCatalog: async () => catalog() });
      const listed = await service.listDshAgentModels();
      expect(listed).toEqual({ available: true, default: { provider: 'provider-a', model: 'same-id' }, groups: catalog().groups.map(({ id, name, models }) => ({ id, name, models: models.map(({ id, name }) => ({ id, name })) })) });
      const unavailableDefault = await createDshAgentModels({ store, getModelCatalog: async () => ({ ...catalog(), groups: [] }) }).listDshAgentModels();
      expect(unavailableDefault).toMatchObject({ available: true, default: { provider: 'provider-a', model: 'same-id' }, groups: [] });
      await expect(service.setDshAgentModel({ agentId: agent.id, expectedSelection: null, selection: { provider: 'provider-b', model: 'same-id' } })).resolves.toMatchObject({ selection: { provider: 'provider-b', model: 'same-id' } });
      expect(service.getDshAgentModel(agent.id).selection).toEqual({ provider: 'provider-b', model: 'same-id' });
      expect(store.getEnabledAgentProfile(agent.id).instructions).toBe('# 保留原指令');
      store.close();
      const reopened = new WorkbenchStore(stateDir);
      try {
        const afterRestart = createDshAgentModels({ store: reopened, getModelCatalog: async () => catalog() });
        expect(afterRestart.getDshAgentModel(agent.id).selection).toEqual({ provider: 'provider-b', model: 'same-id' });
        await expect(afterRestart.setDshAgentModel({ agentId: agent.id, expectedSelection: { provider: 'provider-b', model: 'same-id' }, selection: null })).resolves.toMatchObject({ selection: null });
      } finally { reopened.close(); }
    } finally { if (!store.closed) store.close(); }
  });

  it('retains a stale assignment and can clear it while the DSH catalog is unavailable', async () => {
    const { store } = createStore();
    try {
      const agent = await store.createAgent({ name: 'Profile Agent' });
      store.db.prepare('INSERT INTO workbench_agent_model_selections VALUES(?,?,?,?)').run(agent.id, 'gone', 'retired', '2026-01-01T00:00:00.000Z');
      const service = createDshAgentModels({ store, getModelCatalog: async () => { throw new Error('sensitive provider details'); } });
      expect(await service.listDshAgentModels()).toEqual({ available: false, default: null, groups: [], error: 'DSH 模型目录暂不可用，请检查 DSH 模型设置。' });
      expect(service.getDshAgentModel(agent.id).selection).toEqual({ provider: 'gone', model: 'retired' });
      await expect(service.setDshAgentModel({ agentId: agent.id, expectedSelection: { provider: 'gone', model: 'retired' }, selection: null })).resolves.toMatchObject({ selection: null });
    } finally { store.close(); }
  });

  it('rechecks Agent enabled status inside the transaction after catalog lookup', async () => {
    const { store } = createStore();
    try {
      const agent = await store.createAgent({ name: 'Profile Agent' });
      let release;
      const pendingCatalog = new Promise((resolve) => { release = resolve; });
      const service = createDshAgentModels({ store, getModelCatalog: () => pendingCatalog });
      const saving = service.setDshAgentModel({ agentId: agent.id, expectedSelection: null, selection: { provider: 'provider-a', model: 'same-id' } });
      store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(agent.id);
      release(catalog());
      await expect(saving).rejects.toThrow('agent-unavailable');
      expect(store.db.prepare('SELECT * FROM workbench_agent_model_selections').all()).toEqual([]);
      store.db.prepare('INSERT INTO workbench_agent_model_selections VALUES(?,?,?,?)').run(agent.id, 'gone', 'retired', '2026-01-01T00:00:00.000Z');
      expect(service.getDshAgentModel(agent.id).selection).toEqual({ provider: 'gone', model: 'retired' });
    } finally { store.close(); }
  });

  it('rejects removed models and stale compare-and-save values', async () => {
    const { store } = createStore();
    try {
      const agent = await store.createAgent({ name: 'Profile Agent' });
      const service = createDshAgentModels({ store, getModelCatalog: async () => catalog() });
      await expect(service.setDshAgentModel({ agentId: agent.id, expectedSelection: null, selection: { provider: 'provider-b', model: 'removed' } })).rejects.toThrow('dsh-model-selection-unavailable');
      await service.setDshAgentModel({ agentId: agent.id, expectedSelection: null, selection: { provider: 'provider-a', model: 'same-id' } });
      await expect(service.setDshAgentModel({ agentId: agent.id, expectedSelection: null, selection: null })).rejects.toThrow('agent-model-selection-conflict');
    } finally { store.close(); }
  });

  it('keeps the frozen route when the Agent preference changes and rejects a frozen route removed from the current catalog', async () => {
    const { store } = createStore();
    try {
      const agent = await store.createAgent({ name: 'Profile Agent' });
      let available = catalog();
      const service = createDshAgentModels({ store, getModelCatalog: async () => available });
      await service.setDshAgentModel({ agentId: agent.id, expectedSelection: null, selection: { provider: 'provider-a', model: 'same-id' } });
      const frozen = await service.resolveExecutionModel(agent.id);
      expect(frozen).toEqual({ source: 'agent', selection: { provider: 'provider-a', model: 'same-id' } });
      await service.setDshAgentModel({ agentId: agent.id, expectedSelection: { provider: 'provider-a', model: 'same-id' }, selection: { provider: 'provider-b', model: 'same-id' } });
      expect(await service.resolveExecutionModel(agent.id)).toEqual({ source: 'agent', selection: { provider: 'provider-b', model: 'same-id' } });
      expect(await service.resolveExecutionModel(agent.id, frozen)).toEqual(frozen);
      available = { ...catalog(), groups: catalog().groups.filter((group) => group.id !== 'provider-a') };
      await expect(service.resolveExecutionModel(agent.id, frozen)).rejects.toThrow('dsh-model-selection-unavailable');
      expect(await service.resolveExecutionModel(agent.id, { source: 'dsh-default', selection: null })).toEqual({ source: 'dsh-default', selection: null });
    } finally { store.close(); }
  });
});
