import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { cardInput } from '../src/client/schemas.mjs';

const directories = [];
const stores = [];
function openStore(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-card-save-cas-'))) {
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}
function closeStore(store) { store.close(); stores.splice(stores.indexOf(store), 1); }
function baseline(card) {
  return Object.fromEntries(['title', 'projectName', 'groupName', 'responsibleAgentId', 'description', 'updatedAt'].map((key) => [key, card[key] ?? null]));
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('card save concurrency guards', () => {
  it('replays create-only requests without changing timestamps and rejects collisions or soft-deleted ids', () => {
    const { store, stateDir } = openStore();
    const secondStore = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true }); stores.push(secondStore);
    const request = { id: randomUUID(), title: ' 合成卡片 ', projectName: ' 项目甲 ', groupName: ' 分组甲 ', description: ' 说明 ', createOnly: true };
    const first = store.saveCard(request);
    expect(first).toMatchObject({ title: '合成卡片', projectName: '项目甲', groupName: '分组甲', responsibleAgentId: null, description: '说明' });
    expect(secondStore.saveCard(request)).toEqual(first);
    expect(secondStore.getCard(first.id).updatedAt).toBe(first.updatedAt);
    expect(() => secondStore.saveCard({ ...request, title: '不同内容' })).toThrow('card-version-conflict');
    expect(secondStore.getCard(first.id)).toEqual(first);

    expect(() => store.saveCard({ title: '缺少 ID', createOnly: true })).toThrow('invalid-card-create-only');
    expect(() => store.saveCard({ ...request, expectedBaseline: baseline(first) })).toThrow('invalid-card-create-only');
    expect(() => store.saveCard({ ...request, createOnly: false })).toThrow('invalid-card-create-only');
    expect(() => store.saveCard({ title: '基线需要 ID', expectedBaseline: baseline(first) })).toThrow('invalid-card-expected-baseline');

    store.deleteCard(first.id);
    expect(() => secondStore.saveCard(request)).toThrow('card-version-conflict');
    const { createOnly: _createOnly, ...editable } = request;
    expect(() => secondStore.saveCard({ ...editable, expectedBaseline: baseline(first) })).toThrow('card-version-conflict');
  });

  it('uses projected card baselines for compare-and-set while allowing identical stale retries', () => {
    const { store, stateDir } = openStore();
    const otherStore = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true }); stores.push(otherStore);
    const original = store.saveCard({ title: '原始卡片', projectName: '项目乙', groupName: '归档', description: '旧说明' });
    const edit = { id: original.id, title: '新标题', projectName: '项目乙', groupName: '归档', description: '新说明', expectedBaseline: baseline(original) };
    const first = otherStore.saveCard(edit);
    expect(first.updatedAt).not.toBe(original.updatedAt);
    expect(store.saveCard(edit)).toEqual(first);
    expect(store.getCard(first.id).updatedAt).toBe(first.updatedAt);
    expect(() => store.saveCard({ ...edit, title: '覆盖新标题' })).toThrow('card-version-conflict');
    expect(store.getCard(first.id)).toEqual(first);

    const stale = baseline(original);
    otherStore.saveCard({ id: original.id, title: '并发更新', projectName: original.projectName, groupName: original.groupName, description: original.description });
    const beforeRejectedWrite = store.getCard(original.id);
    expect(() => store.saveCard({ ...edit, title: '丢失更新', expectedBaseline: stale })).toThrow('card-version-conflict');
    expect(store.getCard(original.id)).toEqual(beforeRejectedWrite);

    const missingId = randomUUID();
    expect(() => store.saveCard({ ...edit, id: missingId })).toThrow('card-version-conflict');
    expect(store.getCard(missingId)).toBeNull();
    const legacy = store.saveCard({ id: original.id, title: '旧调用更新标题' });
    expect(legacy).toMatchObject({ title: '旧调用更新标题', groupName: '归档', projectName: null, responsibleAgentId: null, description: '' });

    const ungrouped = store.saveCard({ title: '无分组卡片', projectName: null, groupName: null, description: '' });
    const ungroupedBaseline = baseline(ungrouped);
    otherStore.saveCard({ id: ungrouped.id, title: ungrouped.title, projectName: null, groupName: '并发分组', description: '' });
    expect(() => store.saveCard({ id: ungrouped.id, title: ungrouped.title, projectName: null, description: '', expectedBaseline: ungroupedBaseline }))
      .toThrow('card-version-conflict');
    expect(store.getCard(ungrouped.id).groupName).toBe('并发分组');
  });

  it('validates the UI DTO and mirrors idempotent saves in the fixture adapter', async () => {
    const adapter = createFixtureAdapter();
    const id = randomUUID();
    const request = cardInput().parse({ id, title: '预览重放卡', projectName: null, groupName: null, responsibleAgentId: null, description: '', createOnly: true });
    expect(cardInput().safeParse({ ...request, id: undefined }).success).toBe(false);
    expect(cardInput().safeParse({ ...request, expectedBaseline: baseline({ title: 'x', projectName: null, groupName: null, responsibleAgentId: null, description: '', updatedAt: 't' }) }).success).toBe(false);
    expect(cardInput().safeParse({ ...request, expectedBaseline: { ...baseline({ title: 'x', projectName: null, groupName: null, responsibleAgentId: null, description: '', updatedAt: 't' }), extra: true } }).success).toBe(false);

    const first = await adapter.saveCard(request);
    expect(await adapter.saveCard(request)).toEqual(first);
    expect((await adapter.getCard(id)).updatedAt).toBe(first.updatedAt);
    await expect(adapter.saveCard({ ...request, title: '冲突' })).rejects.toThrow('card-version-conflict');
    const before = baseline(first);
    const edit = { id, title: '预览编辑', projectName: null, groupName: null, responsibleAgentId: null, description: '编辑说明', expectedBaseline: before };
    const edited = await adapter.saveCard(edit);
    expect(await adapter.saveCard(edit)).toEqual(edited);
    await expect(adapter.saveCard({ ...edit, title: '并发覆盖' })).rejects.toThrow('card-version-conflict');
    const missing = randomUUID();
    await expect(adapter.saveCard({ ...edit, id: missing })).rejects.toThrow('card-version-conflict');
    expect(await adapter.getCard(missing)).toBeNull();
    const ungrouped = await adapter.saveCard({ id: randomUUID(), title: '无分组预览卡', groupName: null });
    await adapter.saveCard({ id: ungrouped.id, title: ungrouped.title, groupName: '并发分组' });
    await expect(adapter.saveCard({ id: ungrouped.id, title: ungrouped.title, expectedBaseline: baseline(ungrouped) }))
      .rejects.toThrow('card-version-conflict');
    await adapter.deleteCard(id);
    const { createOnly: _createOnly, ...editable } = request;
    await expect(adapter.saveCard({ ...editable, expectedBaseline: baseline(edited) })).rejects.toThrow('card-version-conflict');
  });

  it('applies the exact card input guard through the persistent same-origin preview API', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-card-preview-api-')); directories.push(stateDir);
    const api = await createPreviewApi({ WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir });
    try {
      const request = { id: randomUUID(), title: '持久预览重放卡', createOnly: true };
      const first = await api.callFromSameOriginPreview('saveCard', [request]);
      expect(await api.callFromSameOriginPreview('saveCard', [request])).toEqual(first);
      await expect(api.callFromSameOriginPreview('saveCard', [{ ...request, extra: true }])).rejects.toThrow('invalid-card-input');
      await expect(api.callFromSameOriginPreview('saveCard', [{ ...request, title: '不同内容' }])).rejects.toThrow('card-version-conflict');
    } finally { await api.close(); }
  });
});
