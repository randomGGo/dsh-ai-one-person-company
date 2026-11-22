import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { DEFAULT_AGENTS, DEFAULT_CARDS } from '../src/shared/default-organization.mjs';

const temporary = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-defaults-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return { store, stateDir };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('default organization seed', () => {
  it('seeds atomically, preserves user data, and never recreates or overwrites after its marker', async () => {
    const { store, stateDir } = openStore();
    const userAgent = await store.createAgent({ name: '用户 Agent', description: '用户职责' });
    const userCard = store.saveCard({ title: '用户卡片', responsibleAgentId: userAgent.id, description: '用户说明' });
    store.saveMetric({ cardId: userCard.id, name: '用户指标', value: 9, unit: '次', period: '今天', sourceLabel: '用户' });
    store.createHandoff({ requestId: '4b1ce4c7-46e1-48b4-8f45-6b2456bd6ac1', goal: '用户任务', cardId: userCard.id, agentId: userAgent.id });
    store.db.exec(`CREATE TRIGGER fail_default_card BEFORE INSERT ON workbench_cards
      WHEN NEW.id='dsh-workbench-default-card-v1-project'
      BEGIN SELECT RAISE(ABORT, 'fixture seed failure'); END`);

    expect(() => ensureDefaultOrganization(store)).toThrow('fixture seed failure');
    expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_default_seeds'").get()).toBeUndefined();
    expect(store.listAgents().map((agent) => agent.id)).toEqual([userAgent.id]);
    store.db.exec('DROP TRIGGER fail_default_card');

    expect(ensureDefaultOrganization(store)).toBe(true);
    expect(store.listAgents().map((agent) => agent.id)).toContain(userAgent.id);
    for (const agent of DEFAULT_AGENTS) {
      const row = store.db.prepare('SELECT * FROM agents WHERE id=?').get(agent.id);
      expect(row).toMatchObject({ name: agent.name, project_name: null, manager_id: agent.managerId, role_label: agent.roleLabel, status: 'enabled' });
    }
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM agents').get().count).toBe(4);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_cards').get().count).toBe(4);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_metrics').get().count).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
    for (const card of DEFAULT_CARDS) {
      expect(store.db.prepare('SELECT * FROM workbench_cards WHERE id=?').get(card.id))
        .toMatchObject({ title: card.title, project_name: card.projectName, responsible_agent_id: card.responsibleAgentId, description: card.description });
    }

    const workbenchCardId = 'dsh-workbench-default-card-v1-workbench';
    store.db.prepare('UPDATE agents SET name=?,description=? WHERE id=?').run('用户改名', '用户改过职责', DEFAULT_AGENTS[1].id);
    store.db.prepare('UPDATE workbench_cards SET title=? WHERE id=?').run('用户改过卡片', workbenchCardId);
    store.db.prepare('DELETE FROM workbench_cards WHERE id=?').run('dsh-workbench-default-card-v1-project');
    store.saveMetric({ cardId: workbenchCardId, name: '用户新增指标', value: null, unit: '次', period: '待定', sourceLabel: '人工' });
    expect(ensureDefaultOrganization(store)).toBe(false);
    store.close();

    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(ensureDefaultOrganization(reopened)).toBe(false);
    expect(reopened.db.prepare('SELECT name,description FROM agents WHERE id=?').get(DEFAULT_AGENTS[1].id))
      .toEqual({ name: '用户改名', description: '用户改过职责' });
    expect(reopened.db.prepare('SELECT title FROM workbench_cards WHERE id=?').get(workbenchCardId).title).toBe('用户改过卡片');
    expect(reopened.db.prepare('SELECT 1 FROM workbench_cards WHERE id=?').get('dsh-workbench-default-card-v1-project')).toBeUndefined();
    expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM workbench_metrics').get().count).toBe(2);
    expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count).toBe(1);
    expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
  });

  it('skips incompatible reserved ID collisions without linking children or replacing the colliding row', async () => {
    const { store } = openStore();
    const id = DEFAULT_AGENTS[0].id;
    store.db.prepare(`INSERT INTO agents (id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at)
      VALUES (?,?,?,NULL,NULL,NULL,?,'enabled','old','old')`).run(id, '用户占用ID', '保留旧记录', '其他');
    ensureDefaultOrganization(store);
    expect(store.db.prepare('SELECT name,description FROM agents WHERE id=?').get(id)).toEqual({ name: '用户占用ID', description: '保留旧记录' });
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM agents').get().count).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_cards').get().count).toBe(0);
    expect(ensureDefaultOrganization(store)).toBe(false);
  });
});
