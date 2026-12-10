import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { ACTIVE_PROJECT_NAME } from '../src/shared/default-organization.mjs';
import { buildPersonalArchiveFiles } from '../src/shared/personal-archive.mjs';

const temporary = [];
const stores = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function setup() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-card-sync-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  const servedRoot = path.join(base, 'served');
  const root = path.join(base, 'archive');
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(root)]);
  for (const dir of ['00-入口', '01-个人档案', '02-项目档案/AI工作台/02-计划与当前状态', `02-项目档案/${ACTIVE_PROJECT_NAME}/02-计划与当前状态`, '02-项目档案/项目甲/02-计划与当前状态', '02-项目档案/方圆破酥包', '02-项目档案/未来项目', '03-通用方法']) await fs.mkdir(path.join(root, dir), { recursive: true });
  await fs.writeFile(path.join(root, '00-入口', '00-开始这里.md'), '# 合成入口');
  await fs.writeFile(path.join(root, '03-通用方法', '12-通用UI构建与验收规则.md'), '# 合成 UI 规则入口');
  await fs.writeFile(path.join(root, '02-项目档案', 'README.md'), `- [项目甲](项目甲/00-项目入口.md)：合成索引摘要，[索引文档](docs.md)。\n- [AI工作台](AI工作台/README.md)：工作台合成索引说明。\n- [AI一人公司](${ACTIVE_PROJECT_NAME}/README.md)：新名称目录摘要。`);
  await fs.writeFile(path.join(root, '02-项目档案', '项目甲', '00-项目入口.md'), '# 合成项目入口');
  await fs.writeFile(path.join(root, '02-项目档案', 'AI工作台', 'README.md'), '# AI工作台\n不应该读取这段正文。');
  await fs.writeFile(path.join(root, '02-项目档案', ACTIVE_PROJECT_NAME, 'README.md'), '# AI一人公司\n新地址内容。');
  await fs.writeFile(path.join(root, '02-项目档案', '项目甲', '02-计划与当前状态', '当前状态.md'), '# 合成状态');
  await fs.writeFile(path.join(root, '02-项目档案', '方圆破酥包', '甲方说明.txt'), '合成附件正文不读取');
  await fs.writeFile(path.join(root, '02-项目档案', '未来项目', 'README.md'), '# 未来项目导航');
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  const adapter = createArchiveWorkspace({ store, stateDir, servedRoot, documentsDir: path.join(base, 'Documents') });
  await adapter.bindArchiveLocation(root);
  return { adapter, root, store, base, servedRoot };
}

describe('archive card sync', () => {
  it('previews a bound archive without writes and confirms only the current source mapping', async () => {
    const { adapter, root, store } = await setup();
    const { bindingId } = await adapter.getArchiveLocation();
    const project = '02-项目档案/项目甲';
    const originalStatus = path.join(root, project, '02-计划与当前状态/当前状态.md');
    const original = await fs.readFile(originalStatus);
    const entriesBefore = store.db.prepare('SELECT COUNT(*) AS count FROM archive_workspace_card_sources').get().count;
    await expect(adapter.previewArchiveConnection('other-binding')).rejects.toThrow('archive-sync-binding-changed');
    const plan = await adapter.previewArchiveConnection(bindingId);
    expect(plan.sections.map(({ label, relativePath }) => ({ label, relativePath })))
      .toContainEqual({ label: '个人档案', relativePath: '01-个人档案' });
    expect(plan.archiveCard).toMatchObject({ title: '协作档案', descriptionSource: '系统默认说明' });
    expect(plan.sections.find(item => item.label === '项目档案')).toMatchObject({
      description: '项目档案档案分类。', descriptionSource: '系统根据档案分类生成',
    });
    expect(plan.projects.find(item => item.name === '项目甲')).toMatchObject({ blocked: false,
      description: '合成索引摘要，索引文档。', descriptionSource: '02-项目档案/README.md',
      sources: expect.arrayContaining([{ relativePath: `${project}/02-计划与当前状态/当前状态.md`, label: '当前状态' }]) });
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM archive_workspace_card_sources').get().count).toBe(entriesBefore);
    await fs.writeFile(path.join(root, project, '03-项目决定记录.md'), '# 合成决定');
    await expect(adapter.syncArchiveCards(bindingId, { expectedDigest: plan.digest })).rejects.toThrow('archive-connection-plan-changed');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM archive_workspace_card_sources').get().count).toBe(entriesBefore);
    const current = await adapter.previewArchiveConnection(bindingId);
    expect(current.digest).not.toBe(plan.digest);
    await expect(adapter.syncArchiveCards(bindingId, { expectedDigest: current.digest })).resolves.toMatchObject({ created: 6, skipped: 0 });
    const card = store.db.prepare("SELECT id FROM workbench_cards WHERE project_name='项目甲' AND responsible_agent_id='dsh-workbench-default-org-v1-project-manager'").get();
    expect(await adapter.listArchiveCardSources(card.id)).toContainEqual({ relativePath: `${project}/03-项目决定记录.md`, label: '决策台账' });
    expect(await fs.readFile(originalStatus)).toEqual(original);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM archive_workspace_card_links').get().count).toBe(0);
    await fs.writeFile(path.join(root, project, '02-当前状态.md'), '# 第二份合成状态');
    const conflicted = await adapter.previewArchiveConnection(bindingId);
    expect(conflicted.projects.find(item => item.name === '项目甲').blocked).toBe(true);
    expect(conflicted.issues.filter(item => item.code === 'duplicate-role')).toHaveLength(2);
    await expect(adapter.syncArchiveCards(bindingId, { expectedDigest: conflicted.digest })).resolves.toMatchObject({ created: 0, skipped: 1 });
    expect(await adapter.listArchiveCardSources(card.id)).toContainEqual({ relativePath: `${project}/02-计划与当前状态/当前状态.md`, label: '当前状态' });
  });

  it('explicitly syncs archive categories and real project folders idempotently', async () => {
    const { adapter, store } = await setup();
    const first = await adapter.syncArchiveCards();
    expect(first.created).toBe(6); // four archive category cards and two new project cards
    expect(first.matched).toBe(2); // the seeded archive and AI Workbench cards
    const second = await adapter.syncArchiveCards();
    expect(second).toEqual({ created: 0, matched: 8, skipped: 0 });
    const archiveCard = store.db.prepare("SELECT id FROM workbench_cards WHERE id='dsh-workbench-default-card-v1-archive'").get();
    const workbenchCard = store.db.prepare("SELECT id FROM workbench_cards WHERE id='dsh-workbench-default-card-v1-workbench'").get();
    expect(archiveCard).toBeTruthy();
    expect(workbenchCard).toBeTruthy();
    const projectCards = store.db.prepare("SELECT id,title,project_name AS projectName,description FROM workbench_cards WHERE responsible_agent_id='dsh-workbench-default-org-v1-project-manager' AND deleted_at IS NULL ORDER BY title").all();
    expect(projectCards.map(({ title }) => title)).toEqual(expect.arrayContaining([ACTIVE_PROJECT_NAME, '项目甲', '方圆破酥包', '待配置项目']));
    expect(projectCards.find(({ title }) => title === '方圆破酥包').description).toBe('项目入口和当前状态待补。');
    expect(projectCards.find(({ title }) => title === '项目甲').description).toContain('合成索引摘要');
    expect(projectCards.some(({ title }) => title === '未来项目')).toBe(false);
    const activeProject = projectCards.find(({ projectName }) => projectName === ACTIVE_PROJECT_NAME);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_cards WHERE project_name=? AND responsible_agent_id=? AND deleted_at IS NULL').get(ACTIVE_PROJECT_NAME, 'dsh-workbench-default-org-v1-project-manager').count).toBe(1);
    expect(await adapter.listArchiveCardSources(activeProject.id)).toEqual(expect.arrayContaining([
      { relativePath: '02-项目档案/AI工作台', label: ACTIVE_PROJECT_NAME },
      { relativePath: `02-项目档案/${ACTIVE_PROJECT_NAME}`, label: ACTIVE_PROJECT_NAME },
    ]));
    expect(store.db.prepare("SELECT card_id FROM archive_workspace_sync_keys WHERE stable_key=?").get(`project:${ACTIVE_PROJECT_NAME}`).card_id).toBe(activeProject.id);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM archive_workspace_card_links').get().count).toBe(0);
    const sources = await adapter.listArchiveCardSources(projectCards.find(({ title }) => title === '项目甲').id);
    expect(sources).toEqual(expect.arrayContaining([
      { relativePath: '02-项目档案/项目甲', label: '项目甲' },
      { relativePath: '02-项目档案/项目甲/00-项目入口.md', label: '项目入口' },
      { relativePath: '02-项目档案/项目甲/02-计划与当前状态/当前状态.md', label: '当前状态' },
    ]));
    expect(await adapter.listArchiveCardSources(projectCards.find(({ title }) => title === '方圆破酥包').id)).toEqual([
      { relativePath: '02-项目档案/方圆破酥包', label: '方圆破酥包' },
    ]);
    const rulesCard = store.db.prepare("SELECT id FROM workbench_cards WHERE title='规则与方法' AND deleted_at IS NULL").get();
    expect(await adapter.listArchiveCardSources(rulesCard.id)).toEqual(expect.arrayContaining([
      { relativePath: '03-通用方法/12-通用UI构建与验收规则.md', label: '12-通用UI构建与验收规则.md' },
    ]));
  });

  it('syncs generated and imported project folders to distinct cards with readable project sources', async () => {
    const { adapter, root, store, base, servedRoot } = await setup();
    const draft = { background: '', preference: '', bounds: '', projects: [
      { name: '合成发布 [一期]', scope: '桌面安装说明', status: '已完成初稿', nextStep: '核对首次启动' },
      { name: '运营手册', scope: '更新说明', status: '刚开始', nextStep: '收集反馈' },
    ], tasks: [{ name: '查启动入口', goal: '验证安装流程', status: '', nextStep: '', projectIndex: 1 }] };
    for (const [file, contents] of Object.entries(buildPersonalArchiveFiles(draft))) {
      if (!file.startsWith('04-项目档案/') && !file.startsWith('02-任务档案/')) continue;
      const target = path.join(root, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, contents);
    }
    const imported = path.join(root, '04-项目档案', '导入的项目');
    const unrecognized = path.join(root, '04-项目档案', '只有临时文件');
    const legacyPersonal = path.join(root, '04-项目档案', '当前项目');
    for (const folder of [imported, unrecognized, legacyPersonal]) await fs.mkdir(folder);
    await fs.writeFile(path.join(imported, '00-项目入口.md'), '# 项目入口');
    await fs.writeFile(path.join(legacyPersonal, '00-项目入口.md'), '# 旧版个人项目｜项目入口');
    await fs.writeFile(path.join(unrecognized, '草稿.md'), '# 不是项目入口');
    const first = await adapter.syncArchiveCards();
    expect(first).toEqual({ created: 12, matched: 2, skipped: 0 });
    const second = await adapter.syncArchiveCards();
    expect(second).toEqual({ created: 0, matched: 14, skipped: 0 });

    const projectCards = store.db.prepare(`SELECT id,title,project_name FROM workbench_cards
      WHERE responsible_agent_id='dsh-workbench-default-org-v1-project-manager' AND deleted_at IS NULL`).all();
    const published = projectCards.filter(card => card.project_name === '合成发布 [一期]');
    expect(published).toHaveLength(1);
    expect(projectCards.map(card => card.title)).toEqual(expect.arrayContaining(['合成发布 [一期]', '运营手册', '导入的项目', '旧版个人项目']));
    expect(projectCards.map(card => card.title)).not.toContain('只有临时文件');
    expect(projectCards.map(card => card.title)).not.toContain('查启动入口');
    const workspaceAfterReopen = createArchiveWorkspace({ store, stateDir: path.join(base, 'state'), servedRoot, documentsDir: path.join(base, 'Documents') });
    const sources = await workspaceAfterReopen.listArchiveCardSources(published[0].id);
    expect(sources).toEqual(expect.arrayContaining([
      { relativePath: '04-项目档案/项目-01-合成发布-一期/00-项目入口.md', label: '项目入口' },
      { relativePath: '04-项目档案/项目-01-合成发布-一期/01-项目目标与范围.md', label: '项目目标与范围' },
      { relativePath: '04-项目档案/项目-01-合成发布-一期/02-项目当前状态.md', label: '当前状态' },
    ]));
    const state = await workspaceAfterReopen.readArchiveDocument(sources.find(source => source.label === '当前状态').relativePath);
    expect(state.text).toContain('核对首次启动');
    expect(state.text).not.toContain('收集反馈');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM archive_workspace_card_links').get().count).toBe(0);
  });

  it('retains the original card sources when two archive layouts contain the same project name', async () => {
    const { adapter, root, store } = await setup();
    await adapter.syncArchiveCards();
    const card = store.db.prepare(`SELECT id FROM workbench_cards WHERE project_name='项目甲'
      AND responsible_agent_id='dsh-workbench-default-org-v1-project-manager'`).get();
    const original = await adapter.listArchiveCardSources(card.id);
    const duplicate = path.join(root, '04-项目档案', '项目-01-项目甲');
    await fs.mkdir(duplicate, { recursive: true });
    await fs.writeFile(path.join(duplicate, '00-项目入口.md'), '# 项目甲');
    await fs.writeFile(path.join(duplicate, '02-项目当前状态.md'), '不同档案的合成状态');
    const { bindingId } = await adapter.getArchiveLocation();
    const preview = await adapter.previewArchiveConnection(bindingId);
    expect(preview.projects.find(item => item.name === '项目甲')).toMatchObject({
      blocked: true, relativePaths: ['02-项目档案/项目甲', '04-项目档案/项目-01-项目甲'],
    });
    await expect(adapter.syncArchiveCards(bindingId, { expectedDigest: preview.digest })).resolves.toEqual({
      created: 1, matched: 7, skipped: 1, ambiguousProjectNames: ['项目甲'],
    });
    expect(await adapter.listArchiveCardSources(card.id)).toEqual(original);
  });

  it('keeps existing edits and soft deletion without restoring or duplicating cards', async () => {
    const { adapter, store } = await setup();
    await adapter.syncArchiveCards();
    const section = store.db.prepare("SELECT id FROM workbench_cards WHERE title='规则与方法' AND responsible_agent_id='dsh-workbench-default-org-v1-archive'").get();
    store.db.prepare('UPDATE workbench_cards SET title=?,description=? WHERE id=?').run('用户自定义规则卡', '用户编辑保留', section.id);
    const project = store.db.prepare("SELECT id FROM workbench_cards WHERE project_name='项目甲' AND responsible_agent_id='dsh-workbench-default-org-v1-project-manager'").get();
    store.db.prepare('UPDATE workbench_cards SET title=? WHERE id=?').run('用户项目卡标题', project.id);
    const personal = store.db.prepare("SELECT id FROM workbench_cards WHERE title='个人档案' AND responsible_agent_id='dsh-workbench-default-org-v1-archive'").get();
    store.deleteCard(personal.id);
    await expect(adapter.syncArchiveCards()).resolves.toMatchObject({ created: 0, skipped: 1 });
    expect(store.db.prepare('SELECT title,description,deleted_at FROM workbench_cards WHERE id=?').get(section.id)).toMatchObject({ title: '用户自定义规则卡', description: '用户编辑保留', deleted_at: null });
    expect(store.db.prepare('SELECT title FROM workbench_cards WHERE id=?').get(project.id).title).toBe('用户项目卡标题');
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM workbench_cards WHERE project_name='项目甲' AND responsible_agent_id='dsh-workbench-default-org-v1-project-manager'").get().count).toBe(1);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM workbench_cards WHERE title='个人档案' AND responsible_agent_id='dsh-workbench-default-org-v1-archive'").get().count).toBe(1);
  });

  it('filters sources to the current archive binding', async () => {
    const { adapter, root, store } = await setup();
    await adapter.syncArchiveCards();
    const originalBinding = (await adapter.getArchiveLocation()).bindingId;
    const project = store.db.prepare("SELECT id FROM workbench_cards WHERE title='项目甲' AND responsible_agent_id='dsh-workbench-default-org-v1-project-manager'").get();
    const nextRoot = path.join(path.dirname(root), 'archive-moved');
    await fs.cp(root, nextRoot, { recursive: true });
    await adapter.bindArchiveLocation(nextRoot, { switchArchive: true });
    await expect(adapter.syncArchiveCards(originalBinding)).rejects.toThrow('archive-sync-binding-changed');
    expect(await adapter.listArchiveCardSources(project.id)).toEqual([]);
    const newBinding = (await adapter.getArchiveLocation()).bindingId;
    await adapter.syncArchiveCards(newBinding);
    await expect(adapter.listArchiveCardSources(project.id, originalBinding)).rejects.toThrow('archive-binding-changed-before-read');
    expect(await adapter.listArchiveCardSources(project.id, newBinding)).toEqual(await adapter.listArchiveCardSources(project.id));
    expect(await adapter.listArchiveCardSources(project.id)).toEqual(expect.arrayContaining([
      { relativePath: '02-项目档案/项目甲', label: '项目甲' },
    ]));
  });

  it('refreshes sources after a project folder rename without duplicating its card', async () => {
    const { adapter, root, store } = await setup();
    await adapter.syncArchiveCards();
    const card = store.db.prepare("SELECT id FROM workbench_cards WHERE project_name=? AND responsible_agent_id='dsh-workbench-default-org-v1-project-manager' AND deleted_at IS NULL").get(ACTIVE_PROJECT_NAME);
    await fs.rm(path.join(root, '02-项目档案', 'AI工作台'), { recursive: true, force: true });
    await fs.writeFile(path.join(root, '02-项目档案', 'README.md'), `- [${ACTIVE_PROJECT_NAME}](${ACTIVE_PROJECT_NAME}/README.md)：改名后的索引摘要。`);

    await adapter.syncArchiveCards();

    expect(store.db.prepare("SELECT id,title FROM workbench_cards WHERE project_name=? AND responsible_agent_id='dsh-workbench-default-org-v1-project-manager' AND deleted_at IS NULL").all(ACTIVE_PROJECT_NAME))
      .toEqual([{ id: card.id, title: ACTIVE_PROJECT_NAME }]);
    const sources = await adapter.listArchiveCardSources(card.id);
    expect(sources).toEqual(expect.arrayContaining([
      { relativePath: `02-项目档案/${ACTIVE_PROJECT_NAME}`, label: ACTIVE_PROJECT_NAME },
      { relativePath: `02-项目档案/${ACTIVE_PROJECT_NAME}/README.md`, label: '项目说明' },
    ]));
    expect(sources).not.toEqual(expect.arrayContaining([
      { relativePath: '02-项目档案/AI工作台', label: ACTIVE_PROJECT_NAME },
    ]));
  });

  it('reuses a legacy imported project key and normalizes the saved legacy source label', async () => {
    const { adapter, store, base, servedRoot } = await setup();
    const at = new Date().toISOString();
    const defaultId = 'dsh-workbench-default-card-v1-workbench';
    store.deleteCard(defaultId);
    store.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run('legacy-imported-active-project', ACTIVE_PROJECT_NAME, ACTIVE_PROJECT_NAME,
      'dsh-workbench-default-org-v1-project-manager', 'Keep imported card identity', at, at);
    store.db.prepare('INSERT INTO archive_workspace_sync_keys (stable_key,card_id,agent_id,created_at) VALUES (?,?,?,?)')
      .run('project:AI工作台', 'legacy-imported-active-project', 'dsh-workbench-default-org-v1-project-manager', at);

    const result = await adapter.syncArchiveCards();
    expect(result).toMatchObject({ skipped: 0 });
    expect(store.db.prepare('SELECT card_id FROM archive_workspace_sync_keys WHERE stable_key=?').get(`project:${ACTIVE_PROJECT_NAME}`).card_id)
      .toBe('legacy-imported-active-project');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_cards WHERE project_name=? AND deleted_at IS NULL').get(ACTIVE_PROJECT_NAME).count).toBe(1);
    const existingSources = await adapter.listArchiveCardSources('legacy-imported-active-project');
    expect(existingSources).toEqual(expect.arrayContaining([
      { relativePath: '02-项目档案/AI工作台', label: ACTIVE_PROJECT_NAME },
      { relativePath: `02-项目档案/${ACTIVE_PROJECT_NAME}`, label: ACTIVE_PROJECT_NAME },
    ]));

    store.db.prepare("UPDATE archive_workspace_card_sources SET label='AI工作台' WHERE card_id=? AND relative_path='02-项目档案/AI工作台'")
      .run('legacy-imported-active-project');
    const restartedWorkspace = createArchiveWorkspace({ store, stateDir: path.join(base, 'state'), servedRoot, documentsDir: path.join(base, 'Documents') });
    expect(await restartedWorkspace.listArchiveCardSources('legacy-imported-active-project')).toEqual(existingSources);
  });

  it('routes explicit synchronization and source reads through the preview API', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-card-sync-api-'));
    temporary.push(base);
    const stateDir = path.join(base, 'state');
    const servedRoot = path.join(base, 'served');
    const root = path.join(base, 'archive');
    await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(path.join(root, '00-入口'), { recursive: true }), fs.mkdir(path.join(root, '02-项目档案', '项目甲'), { recursive: true })]);
    await fs.writeFile(path.join(root, '00-入口', '00-开始这里.md'), '# 合成入口');
    await fs.writeFile(path.join(root, '02-项目档案', '项目甲', '文件.txt'), 'Synthetic');
    const api = await createPreviewApi({
      WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir, modelAdapter: null,
      archiveWorkspaceFactory: ({ store, stateDir: currentState }) => createArchiveWorkspace({ store, stateDir: currentState, servedRoot, documentsDir: path.join(base, 'Documents') }),
    });
    try {
      await api.call('bindArchiveLocation', [root]);
      const { bindingId } = await api.call('getArchiveLocation', []);
      await expect(api.call('syncArchiveCards', [])).rejects.toThrow('archive-connection-preview-required');
      const { digest } = await api.call('previewArchiveConnection', [bindingId]);
      await expect(api.call('syncArchiveCards', [bindingId, digest])).resolves.toMatchObject({ created: 3, matched: 1, skipped: 0 });
      const workspace = await api.call('getWorkspace', []);
      const card = workspace.cards.find((item) => item.projectName === '项目甲' && item.responsibleAgentId === 'dsh-workbench-default-org-v1-project-manager');
      await expect(api.call('listArchiveCardSources', [card.id])).resolves.toEqual([{ relativePath: '02-项目档案/项目甲', label: '项目甲' }]);
    } finally { api.close(); }
  });
});
