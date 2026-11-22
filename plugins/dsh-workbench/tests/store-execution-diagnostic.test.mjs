import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { WorkbenchStore } from '../src/host/store.mjs';

const temporary = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-execution-diagnostic-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

it('persists only allowlisted internal Native diagnostic codes', async () => {
  const store = openStore();
  const card = store.saveCard({ title: '合成卡片', projectName: '合成项目', description: '本地测试' });
  const agent = await store.createAgent({ name: '合成Agent', description: '只按给定输入计算', projectName: '合成项目' });
  const handoff = store.createHandoff({ requestId: 'c099c588-84bc-44eb-981d-98ae7a95eac5', goal: '合成测试', cardId: card.id, agentId: agent.id });
  expect(store.claimHandoffExecution(handoff.id, 'native-diagnostic-request').claimed).toBe(true);

  const diagnostic = {
    reasonKind: 'error', code: null,
    internalNativeError: 'native-text-model-request-not-authorized',
    retry: null, maxRetries: null,
  };
  store.failHandoffExecution(handoff.id, 'synthetic interrupted execution', 'interrupted', diagnostic);
  expect(store.getHandoff(handoff.id).execution.diagnostic).toEqual(diagnostic);
  store.failHandoffExecution(handoff.id, 'synthetic exhausted execution', 'interrupted', {
    ...diagnostic, internalNativeError: 'native-text-model-request-budget-exhausted',
  });
  expect(store.getHandoff(handoff.id).execution.diagnostic.internalNativeError).toBe('native-text-model-request-budget-exhausted');
  store.failHandoffExecution(handoff.id, 'synthetic interrupted execution', 'interrupted', {
    ...diagnostic, internalNativeError: null,
  });
  expect(store.getHandoff(handoff.id).execution.diagnostic).toEqual({
    reasonKind: 'error', code: null, retry: null, maxRetries: null,
  });
  expect(() => store.failHandoffExecution(handoff.id, 'synthetic interrupted execution', 'interrupted', {
    ...diagnostic, internalNativeError: 'private provider error containing sensitive details',
  })).toThrow('invalid-execution-diagnostic');
});
