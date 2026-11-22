import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';

const temporary = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-card-links-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return { store, stateDir };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('business card links', () => {
  it('rejects self and unknown endpoints and stores reverse-order additions once', () => {
    const { store } = openStore();
    const first = store.saveCard({ title: '第一张卡' });
    const second = store.saveCard({ title: '第二张卡' });
    expect(() => store.addCardLink(first.id, first.id)).toThrow('card-link-self');
    expect(() => store.addCardLink(first.id, 'missing-card')).toThrow('card-not-found');
    expect(store.addCardLink(first.id, second.id)).toEqual({ cardId: first.id < second.id ? first.id : second.id, relatedCardId: first.id < second.id ? second.id : first.id });
    store.addCardLink(second.id, first.id);
    expect(store.listCardLinks(first.id)).toHaveLength(1);
    expect(store.listCardLinks(second.id)).toEqual(store.listCardLinks(first.id));
  });

  it('uses the database binary order for non-ASCII card ids', () => {
    const { store } = openStore();
    const supplementary = store.saveCard({ id: '\u{10000}', title: '补充平面卡片' });
    const privateUse = store.saveCard({ id: '\uE000', title: '私用区卡片' });
    store.addCardLink(supplementary.id, privateUse.id);
    store.addCardLink(privateUse.id, supplementary.id);
    expect(store.listCardLinks(supplementary.id)).toEqual([{ cardId: privateUse.id, relatedCardId: supplementary.id }]);
  });

  it('preserves existing cards and handoffs through migration and removes only the selected edge', async () => {
    const { store, stateDir } = openStore();
    const first = store.saveCard({ title: '第一张卡' });
    const second = store.saveCard({ title: '第二张卡' });
    const third = store.saveCard({ title: '第三张卡' });
    const agent = await store.createAgent({ name: '既有 Agent' });
    const handoff = store.createHandoff({ requestId: '4bc06c63-d2a8-4fb1-b6db-39f07451b940', goal: '既有交办', cardId: first.id, agentId: agent.id });
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const db = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    db.exec('DROP TABLE workbench_card_links');
    db.close();
    const migrated = new WorkbenchStore(stateDir);
    stores.push(migrated);
    expect(migrated.getCard(first.id).title).toBe('第一张卡');
    expect(migrated.getCard(second.id).title).toBe('第二张卡');
    expect(migrated.getHandoff(handoff.id).goal).toBe('既有交办');
    expect(migrated.listCardLinks(first.id)).toEqual([]);
    migrated.addCardLink(first.id, second.id);
    migrated.addCardLink(first.id, third.id);
    expect(migrated.removeCardLink(second.id, first.id)).toEqual({ removed: 1 });
    migrated.close();
    stores.splice(stores.indexOf(migrated), 1);
    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.listCardLinks(first.id)).toEqual([{ cardId: first.id < third.id ? first.id : third.id, relatedCardId: first.id < third.id ? third.id : first.id }]);
    expect(reopened.listCardLinks(second.id)).toEqual([]);
    expect(reopened.listCardLinks(third.id)).toHaveLength(1);
  });

  it('keeps every card-link Remote method behind the owner guard', async () => {
    const calls = [];
    const store = {
      listCardLinks: (...args) => calls.push(['list', ...args]),
      addCardLink: (...args) => calls.push(['add', ...args]),
      removeCardLink: (...args) => calls.push(['remove', ...args]),
    };
    class Base { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const service = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(service.listCardLinks('a')).rejects.toThrow('owner-required');
    await expect(service.addCardLink({ cardId: 'a', relatedCardId: 'b' })).rejects.toThrow('owner-required');
    await expect(service.removeCardLink({ cardId: 'a', relatedCardId: 'b' })).rejects.toThrow('owner-required');
    expect(calls).toEqual([]);
  });
});
