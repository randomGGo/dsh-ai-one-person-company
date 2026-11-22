import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { ACTIVE_PROJECT_NAME, DEFAULT_CARDS, LEGACY_ACTIVE_PROJECT_NAMES } from '../src/shared/default-organization.mjs';

const temporary = [];
const stores = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function setup() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'project-name-migration-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  await fs.mkdir(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  return { base, stateDir, store };
}

function makeLegacyState(store, projectName = LEGACY_ACTIVE_PROJECT_NAMES[0]) {
  const card = DEFAULT_CARDS.find((item) => item.id === 'dsh-workbench-default-card-v1-workbench');
  const at = '2026-10-01T00:00:00.000Z';
  store.db.prepare('UPDATE workbench_cards SET title=?,project_name=?,description=? WHERE id=?')
    .run('AI 工作台', projectName, 'AI工作台独立项目；范围与当前阶段见 当前状态。', card.id);
  store.db.prepare('INSERT INTO workbench_project_progress VALUES (?,?,?,?,?,?,?)')
    .run(projectName, '2026-10-01', '2026-09-30', '保留进度备注', 'waiting_input', '保留阻塞原因', at);
  store.db.prepare('UPDATE agents SET project_name=? WHERE id=?').run(projectName, 'dsh-workbench-default-org-v1-project-manager');
  store.db.prepare(`INSERT INTO workbench_agent_profiles (agent_id,config_json,instructions_relative_path,updated_at)
    VALUES (?,?,?,?)`).run('dsh-workbench-default-org-v1-project-manager', JSON.stringify({ name: '项目管理 Agent', projectName, deliverables: '原有交付物', customField: '保留字段' }), 'agent-profiles/dsh-workbench-default-org-v1-project-manager.md', at);
  store.db.prepare(`INSERT INTO workbench_metrics (id,card_id,name,value,unit,period,source,source_label,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('legacy-metric', card.id, '旧指标', 17, '项', '2026-10', 'manual', '旧来源', at);
  store.db.prepare(`INSERT INTO workbench_metric_history (card_id,metric_id,name,value,unit,period,source,source_label,updated_at,captured_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(card.id, 'legacy-metric', '旧指标', 16, '项', '2026-09', 'manual', '历史来源', at, at);
  store.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)`).run('legacy-imported-card', 'AI工作台', projectName, 'dsh-workbench-default-org-v1-project-manager', '保留描述', at, at);
  store.db.exec('CREATE TABLE archive_workspace_sync_keys (stable_key TEXT PRIMARY KEY, card_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at TEXT NOT NULL)');
  store.db.prepare('INSERT INTO archive_workspace_sync_keys (stable_key,card_id,agent_id,created_at) VALUES (?,?,?,?)')
    .run('project:AI工作台', 'legacy-imported-card', 'dsh-workbench-default-org-v1-project-manager', at);
  return card.id;
}

describe('active project name migration', () => {
  it('renames the exact active data once and preserves related rows across restart', async () => {
    const { stateDir, store } = await setup();
    const cardId = makeLegacyState(store);
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const restarted = new WorkbenchStore(stateDir);
    stores.push(restarted);
    expect(restarted.db.prepare('SELECT id,title,project_name,description FROM workbench_cards WHERE id=?').get(cardId))
      .toMatchObject({ id: cardId, title: ACTIVE_PROJECT_NAME, project_name: ACTIVE_PROJECT_NAME, description: 'AI一人公司独立项目；范围与当前阶段见 当前状态。' });
    expect(restarted.db.prepare('SELECT * FROM workbench_project_progress WHERE project_name=?').get(ACTIVE_PROJECT_NAME))
      .toMatchObject({ check_date: '2026-10-01', last_progress_date: '2026-09-30', last_progress_note: '保留进度备注', business_status: 'waiting_input', status_reason: '保留阻塞原因' });
    const agent = restarted.db.prepare('SELECT project_name FROM agents WHERE id=?').get('dsh-workbench-default-org-v1-project-manager');
    const profile = JSON.parse(restarted.db.prepare('SELECT config_json FROM workbench_agent_profiles WHERE agent_id=?').get('dsh-workbench-default-org-v1-project-manager').config_json);
    expect(agent.project_name).toBe(ACTIVE_PROJECT_NAME);
    expect(profile).toMatchObject({ projectName: ACTIVE_PROJECT_NAME, deliverables: '原有交付物', customField: '保留字段' });
    expect(restarted.db.prepare('SELECT * FROM workbench_metrics WHERE id=?').get('legacy-metric')).toMatchObject({ card_id: cardId, value: 17 });
    expect(restarted.db.prepare('SELECT * FROM workbench_metric_history WHERE metric_id=?').get('legacy-metric')).toMatchObject({ card_id: cardId, value: 16, source_label: '历史来源' });
    expect(restarted.db.prepare('SELECT id,title,project_name FROM workbench_cards WHERE id=?').get('legacy-imported-card'))
      .toEqual({ id: 'legacy-imported-card', title: ACTIVE_PROJECT_NAME, project_name: ACTIVE_PROJECT_NAME });
    expect(restarted.db.prepare('SELECT 1 FROM workbench_project_progress WHERE project_name IN (?,?)').get(...LEGACY_ACTIVE_PROJECT_NAMES)).toBeUndefined();

    restarted.close();
    stores.splice(stores.indexOf(restarted), 1);
    const secondRestart = new WorkbenchStore(stateDir);
    stores.push(secondRestart);
    expect(secondRestart.db.prepare('SELECT COUNT(*) AS count FROM workbench_cards WHERE project_name=?').get(ACTIVE_PROJECT_NAME).count).toBe(2);
    expect(secondRestart.db.prepare('SELECT COUNT(*) AS count FROM workbench_project_progress WHERE project_name=?').get(ACTIVE_PROJECT_NAME).count).toBe(1);
  });

  it('rolls back when the destination already contains project data', async () => {
    const { store } = await setup();
    const cardId = makeLegacyState(store);
    const at = new Date().toISOString();
    store.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run('destination-card', 'existing target', ACTIVE_PROJECT_NAME, null, 'preserve', at, at);
    expect(() => store.migrateActiveProjectName()).toThrow('active-project-rename-destination-conflict');
    expect(store.db.prepare('SELECT title,project_name FROM workbench_cards WHERE id=?').get(cardId))
      .toEqual({ title: 'AI 工作台', project_name: LEGACY_ACTIVE_PROJECT_NAMES[0] });
    expect(store.db.prepare('SELECT project_name FROM agents WHERE id=?').get('dsh-workbench-default-org-v1-project-manager').project_name)
      .toBe(LEGACY_ACTIVE_PROJECT_NAMES[0]);
  });

  it('fails safely if two distinct legacy progress keys would collide', async () => {
    const { store } = await setup();
    makeLegacyState(store, LEGACY_ACTIVE_PROJECT_NAMES[0]);
    store.db.prepare('INSERT INTO workbench_project_progress VALUES (?,?,?,?,?,?,?)')
      .run(LEGACY_ACTIVE_PROJECT_NAMES[1], null, null, 'separate note', 'normal', '', new Date().toISOString());
    expect(() => store.migrateActiveProjectName()).toThrow('active-project-rename-legacy-progress-conflict');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_project_progress WHERE project_name IN (?,?)').get(...LEGACY_ACTIVE_PROJECT_NAMES).count).toBe(2);
  });
});
