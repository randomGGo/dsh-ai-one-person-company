import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WorkbenchStore } from '../src/host/store.mjs';
import { buildCardInput } from '../src/client/actions.mjs';
import { groupCardsByLabel } from '../src/client/overview.mjs';
import { cardsForSearch } from '../src/client/workspace-navigation.mjs';
import { cardInput } from '../src/client/schemas.mjs';

const directories = [];
const stores = [];
function open(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-card-groups-'))) {
  if (!directories.includes(stateDir)) directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return { store, stateDir };
}
function close(store) { store.close(); stores.splice(stores.indexOf(store), 1); }
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('card grouping metadata', () => {
  it('persists group edits and clearing, while older save callers preserve the group', () => {
    const { store, stateDir } = open();
    const card = store.saveCard({ title: '合成业务卡', groupName: '  内容  ' });
    expect(card.groupName).toBe('内容');
    expect(store.saveCard({ id: card.id, title: '旧调用方改标题' }).groupName).toBe('内容');
    expect(store.listCards()[0].groupName).toBe('内容');
    close(store);
    const reopened = open(stateDir).store;
    expect(reopened.getCard(card.id).groupName).toBe('内容');
    expect(reopened.saveCard({ id: card.id, title: '清空分组', groupName: null }).groupName).toBeNull();
    expect(() => reopened.saveCard({ id: card.id, title: '无效', groupName: 'x'.repeat(81) })).toThrow('invalid-group-name');
    expect(reopened.getCard(card.id).title).toBe('清空分组');
  });

  it('adds a nullable group column to the old schema without rewriting card or frozen task data', async () => {
    const { store, stateDir } = open();
    const card = store.saveCard({ title: '迁移前卡片', description: '保留说明' });
    const agent = await store.createAgent({ name: '合成负责人' });
    const task = store.createHandoff({ requestId: '1b11c52a-6c70-4b61-a492-762fe032ffbb', goal: '合成任务', cardId: card.id, agentId: agent.id });
    const before = store.getHandoff(task.id);
    close(store);
    const db = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    db.exec('ALTER TABLE workbench_cards DROP COLUMN group_name');
    const original = db.prepare('SELECT * FROM workbench_cards').get();
    db.close();
    const migrated = open(stateDir).store;
    expect(migrated.getCard(card.id)).toEqual(card);
    expect(migrated.getHandoff(task.id)).toEqual(before);
    const after = migrated.db.prepare('SELECT * FROM workbench_cards').get();
    expect(after.group_name).toBeNull();
    for (const key of Object.keys(original)) expect(after[key]).toEqual(original[key]);
    const column = migrated.db.prepare('PRAGMA table_info(workbench_cards)').all().find((item) => item.name === 'group_name');
    expect(column.notnull).toBe(0);
    expect(column.dflt_value).toBeNull();
  });

  it('groups cards independently of projects and task dependencies and supports unusual names safely', () => {
    const cards = [
      { id: 'a', title: '第一张', projectName: '项目甲', groupName: '__proto__' },
      { id: 'b', title: '第二张', projectName: '项目乙', groupName: '__proto__' },
      { id: 'c', title: '第三张', groupName: null },
      { id: 'd', title: '第四张', groupName: '未分组' },
    ];
    const snapshot = JSON.stringify(cards);
    expect(groupCardsByLabel(cards).map((group) => [group.name, group.cards.map((card) => card.id)]))
      .toEqual([['__proto__', ['a', 'b']], [null, ['c']], ['未分组', ['d']]]);
    expect(cardsForSearch(cards, [], '__PROTO__').map((card) => card.id)).toEqual(['a', 'b']);
    expect(JSON.stringify(cards)).toBe(snapshot);
  });

  it('sends group edits explicitly but keeps older card drafts compatible', () => {
    expect(buildCardInput({ title: '合成卡', groupName: '  分组甲 ' }).groupName).toBe('分组甲');
    expect(buildCardInput({ title: '合成卡', groupName: '' }).groupName).toBeNull();
    expect(buildCardInput({ title: '合成卡' })).not.toHaveProperty('groupName');
    expect(cardInput().parse({ title: '合成卡', groupName: '  分组甲  ' }).groupName).toBe('分组甲');
    expect(cardInput().safeParse({ title: '合成卡', groupName: 'x'.repeat(81) }).success).toBe(false);
    expect(cardInput().safeParse({ title: '合成卡', groupName: 12 }).success).toBe(false);
  });
});
