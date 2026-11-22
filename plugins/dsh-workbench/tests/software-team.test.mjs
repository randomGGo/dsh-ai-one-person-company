import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { proposeProjectTeam } from '../src/shared/software-team.mjs';
import { softwareProjectFromGoal, teamProposalForTemplate, teamWorkflowForGoal, videoWorkflowForGoal } from '../src/shared/team-workflows.mjs';

const dirs = [];
const stores = [];
function openStore(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-software-team-'))) {
  dirs.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('software project team formation', () => {
  it('builds human resources proposals from the selected project and actual enabled roster', () => {
    const proposal = teamProposalForTemplate('software-build', '预约系统', '做用户登录和支付', [
      { id: 'dev', name: '软件开发 Agent', projectName: '预约系统', status: 'enabled' },
      { id: 'review', name: '技术复核 Agent', roleLabel: '技术复核', projectName: '预约系统', status: 'disabled' },
      { id: 'other', name: '后端开发 Agent', roleLabel: '后端开发', projectName: '另一个项目', status: 'enabled' },
    ]);
    expect(proposal.roles.map(({ roleLabel, existing, canCreate }) => ({ roleLabel, existing: existing?.status ?? null, canCreate }))).toEqual([
      { roleLabel: '技术负责人', existing: null, canCreate: true },
      { roleLabel: '后端开发', existing: null, canCreate: true },
      { roleLabel: '前端开发', existing: null, canCreate: true },
      { roleLabel: '技术复核', existing: 'disabled', canCreate: false },
    ]);
    expect(proposal.roles[0].instruction).toContain('Agency Agents');
    expect(proposal.roles[0].permissionNote).toContain('本提案不授予权限');
    expect(proposal.roles[3].description).toContain('独立检查');
    expect(teamWorkflowForGoal('修复预约系统登录问题', '预约系统', [
      { name: '软件开发 Agent', projectName: '预约系统', status: 'enabled' },
    ])).toMatchObject({ id: 'software-build', projectName: '预约系统' });
  });

  it('proposes both video teams from their shared real role and delivery templates', () => {
    const script = teamProposalForTemplate('video-script-storyboard', '钓鱼视频', '', []);
    const edit = teamProposalForTemplate('video-existing-footage-edit', '钓鱼视频', '', []);
    expect(script.roles.map((role) => role.roleLabel)).toEqual(['导演', '编剧', '分镜设计', '内容审核']);
    expect(edit.roles.map((role) => role.roleLabel)).toEqual(['素材整理', '视频剪辑', '内容审核']);
    expect(script.workflow.acceptance).toContain('镜头编号连续');
    expect(edit.workflow.acceptance).toContain('可播放');
    expect(script.roles[0].instruction).toContain('dsh-team-preset:video-script-storyboard');
  });

  it('requires clear build intent and a named software deliverable', () => {
    expect(softwareProjectFromGoal('做一个宠物预约小程序，支持登录和预约')).toEqual({ projectName: '宠物预约小程序', kind: 'mini-program' });
    expect(softwareProjectFromGoal('写一个小程序')).toBeNull();
    expect(softwareProjectFromGoal('开发一款宠物预约软件')).toEqual({ projectName: '宠物预约软件', kind: 'software' });
    expect(softwareProjectFromGoal('研究如何开发一个宠物预约小程序')).toBeNull();
    expect(softwareProjectFromGoal('规划一个新网站')).toBeNull();
    expect(softwareProjectFromGoal('如果需要，做一个宠物预约小程序')).toBeNull();
    expect(softwareProjectFromGoal('做一个产品调研网站')).toBeNull();
    expect(softwareProjectFromGoal('做一个网站运营方案')).toBeNull();
  });

  it('adds UX, deployment, and data roles only when the request names them', async () => {
    const store = openStore();
    const team = proposeProjectTeam(store, '开发一个宠物预约系统，做用户体验设计，加入 CI/CD 部署监控和多源数据同步');
    expect(team.missingRoles).toEqual(['技术负责人', '后端开发', '前端开发', '技术复核', '产品与 UX', '部署运维', '数据工程']);
  });

  it('keeps staffing suggestions stable across retries and restart without provisioning roles', () => {
    const store = openStore();
    const existingIds = store.listAgents().map((agent) => agent.id);
    const goal = '做一个宠物预约小程序，支持登录和预约';
    const first = proposeProjectTeam(store, goal);
    expect(first).toMatchObject({ projectName: '宠物预约小程序', agents: [], missingRoles: ['技术负责人', '后端开发', '前端开发', '技术复核'] });
    expect(proposeProjectTeam(store, goal)).toEqual(first);
    expect(store.listAgents().map((agent) => agent.id)).toEqual(existingIds);

    const stateDir = store.databasePath.replace(/[\\/][^\\/]+$/, '');
    store.close(); stores.splice(stores.indexOf(store), 1);
    const reopened = openStore(stateDir);
    expect(proposeProjectTeam(reopened, goal)).toEqual(first);
    expect(reopened.listAgents().map((agent) => agent.id)).toEqual(existingIds);
  });

  it('creates and links a project card with the team in one transaction, then resumes safely on retry', async () => {
    const store = openStore();
    const target = store.saveUnassignedTarget({ requestId: '673e9921-3a83-46cf-9b10-d5b950e13679', goal: '做一个宠物预约小程序' });
    const first = proposeProjectTeam(store, target.goal, target.id);
    const linked = store.getUnassignedTarget(target.id);
    expect(linked.cardId).toBe(first.cardId);
    expect(store.getCard(first.cardId)).toMatchObject({ title: '宠物预约小程序', projectName: '宠物预约小程序', responsibleAgentId: 'dsh-workbench-default-org-v1-project-manager' });
    expect(store.listHandoffs()).toEqual([]);
    expect(proposeProjectTeam(store, target.goal, target.id)).toEqual(first);
    expect(store.listCards().filter((card) => card.projectName === '宠物预约小程序')).toHaveLength(1);
  });

  it('leaves a duplicate exact project match pending for manual selection', async () => {
    const store = openStore();
    store.saveCard({ title: '方案卡 A', projectName: '重复项目网站' });
    store.saveCard({ title: '方案卡 B', projectName: '重复项目网站' });
    const target = store.saveUnassignedTarget({ requestId: 'd4e3fc15-0e68-49a1-90d8-9982bb6c4e8f', goal: '做一个重复项目网站' });
    const result = proposeProjectTeam(store, target.goal, target.id);
    expect(result.pendingQuestion).toContain('对应多张卡片');
    expect(store.getUnassignedTarget(target.id).cardId).toBeNull();
    expect(store.listCards()).toHaveLength(5);
    expect(store.db.prepare("SELECT count(*) AS count FROM agents WHERE project_name='重复项目网站'").get().count).toBe(0);
  });

  it('reuses an exact project role without changing its manual name or manager', async () => {
    const store = openStore();
    const at = new Date().toISOString();
    store.db.prepare(`INSERT INTO agents (id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at)
      VALUES ('manual-developer','自定义开发负责人','手工配置','宠物官网网站',NULL,'dsh-workbench-default-org-v1-ceo','软件开发','enabled',?,?)`).run(at, at);
    const team = proposeProjectTeam(store, '做一个宠物官网网站');
    expect(team.agents.find((agent) => agent.roleLabel === '软件开发')).toMatchObject({ id: 'manual-developer', name: '自定义开发负责人' });
    expect(store.db.prepare("SELECT manager_id,name FROM agents WHERE id='manual-developer'").get()).toEqual({ manager_id: 'dsh-workbench-default-org-v1-ceo', name: '自定义开发负责人' });
    expect(team.missingRoles).toEqual(['技术复核']);
    expect(store.db.prepare("SELECT count(*) AS count FROM agents WHERE project_name='宠物官网网站'").get().count).toBe(1);
  });

  it('reuses a renamed manually created role from its shared instruction marker', async () => {
    const store = openStore();
    store.saveCard({ title: '宠物预约小程序', projectName: '宠物预约小程序' });
    const manual = await store.createAgent({
      name: '自定义界面负责人', description: '用户自定名称', projectName: '宠物预约小程序',
      managerId: 'dsh-workbench-default-org-v1-project-manager',
      instructions: '<!-- dsh-team-preset:software-build:前端开发 -->\n# 前端开发 · 宠物预约小程序\n职责与交付。',
    });
    expect(store.db.prepare('SELECT role_label FROM agents WHERE id=?').get(manual.id)).toEqual({ role_label: null });
    const team = proposeProjectTeam(store, '开发一个宠物预约小程序，支持登录');
    expect(team.agents.filter((agent) => agent.roleLabel === '前端开发')).toEqual([
      { id: manual.id, name: '自定义界面负责人', roleLabel: '前端开发' },
    ]);
    expect(teamWorkflowForGoal('修复预约界面问题', '宠物预约小程序', [manual])).toMatchObject({ id: 'software-build' });
    expect(store.db.prepare("SELECT count(*) AS count FROM agents WHERE project_name='宠物预约小程序' AND role_label='前端开发'").get().count).toBe(0);
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(manual.id);
    const roster = store.listTeamProposalAgents();
    expect(roster.find((agent) => agent.id === manual.id)).toEqual({
      id: manual.id, name: '自定义界面负责人', projectName: '宠物预约小程序', roleLabel: null,
      status: 'disabled', teamRoleMarkers: ['前端开发'],
    });
    expect(roster.some((agent) => agent.id === 'dsh-workbench-default-org-v1-project-manager')).toBe(false);
    expect(store.listAgents().some((agent) => agent.id === manual.id)).toBe(false);
  });

  it('uses the linked project identity and reuses one exact canonical unlabelled role', async () => {
    const store = openStore();
    const at = new Date().toISOString();
    store.db.prepare(`INSERT INTO agents (id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at)
      VALUES ('manual-developer','软件开发 Agent','用户的现有 Agent','已命名项目',NULL,'dsh-workbench-default-org-v1-ceo',NULL,'enabled',?,?)`).run(at, at);
    const card = store.saveCard({ title: '用户项目卡', projectName: '已命名项目', responsibleAgentId: 'manual-developer' });
    const target = store.saveUnassignedTarget({ requestId: '01d4ff19-0268-4b18-9d58-a3e3cba30ea9', goal: '开发一个新名字网站' });
    store.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
    const team = proposeProjectTeam(store, target.goal, target.id);
    expect(team.projectName).toBe('已命名项目');
    expect(team.agents.find((agent) => agent.roleLabel === '软件开发')).toMatchObject({ id: 'manual-developer', name: '软件开发 Agent' });
    expect(store.db.prepare("SELECT project_name FROM agents WHERE id='manual-developer'").get().project_name).toBe('已命名项目');
    expect(store.getCard(card.id).responsibleAgentId).toBe('manual-developer');
    expect(store.db.prepare("SELECT count(*) AS count FROM agents WHERE project_name='新名字网站'").get().count).toBe(0);
  });

  it('does not reactivate or replace a disabled project role', async () => {
    const store = openStore();
    store.saveCard({ title: '作品集网站', projectName: '作品集网站' });
    const reviewer = await store.createAgent({ name: '技术复核 Agent', projectName: '作品集网站' });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(reviewer.id);
    const retried = proposeProjectTeam(store, '做一个作品集网站');
    expect(retried.agents).toEqual([]);
    expect(retried.missingRoles).toEqual(['软件开发', '技术复核']);
    expect(store.db.prepare("SELECT count(*) AS count FROM agents WHERE project_name='作品集网站'").get().count).toBe(1);
    expect(store.db.prepare('SELECT status FROM agents WHERE id=?').get(reviewer.id).status).toBe('disabled');
  });

  it('leaves disabled HR members untouched while suggesting project roles', async () => {
    const store = openStore();
    const hr = await store.createAgent({ name: '人力资源 Agent' });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(hr.id);
    const retry = proposeProjectTeam(store, '做一个猫咪预约小程序');
    expect(retry.missingRoles).toEqual(['技术负责人', '后端开发', '前端开发', '技术复核']);
    expect(retry.agents).toEqual([]);
    expect(store.db.prepare('SELECT status FROM agents WHERE id=?').get(hr.id).status).toBe('disabled');
  });

  it('recognizes only clear video jobs and normalizes both variants to the same named project', () => {
    expect(videoWorkflowForGoal('给新钓场做一期视频脚本和分镜')).toMatchObject({ projectName: '新钓场', id: 'video-script-storyboard' });
    expect(videoWorkflowForGoal('用已有的新钓场实拍素材剪成片')).toMatchObject({ projectName: '新钓场', id: 'video-existing-footage-edit' });
    expect(videoWorkflowForGoal('用我拍的新钓场素材剪一期视频')).toMatchObject({ projectName: '新钓场', id: 'video-existing-footage-edit' });
    expect(videoWorkflowForGoal('只记录一个想法：给「新钓场」写一期视频脚本和分镜')).toBeNull();
    expect(videoWorkflowForGoal('研究一下给新钓场写一期视频脚本和分镜')).toBeNull();
    expect(videoWorkflowForGoal('如果需要，给新钓场写一期视频脚本和分镜')).toBeNull();
    expect(videoWorkflowForGoal('视频「脚本与分镜」')).toBeNull();
  });

  it('persists distinct video role guidance, shares global HR and reviewer, and preserves manual profile edits', async () => {
    const store = openStore();
    const scriptTarget = store.saveUnassignedTarget({ requestId: 'd244a1cb-8ff6-43f0-99e6-20a7a6a4c2bc', goal: '给新钓场做一期视频脚本和分镜' });
    const script = proposeProjectTeam(store, scriptTarget.goal, scriptTarget.id);
    expect(script.missingRoles).toEqual(['导演', '编剧', '分镜设计', '内容审核']);
    expect(script.workflow.output).toContain('逐镜分镜表');
    const reviewerRole = teamProposalForTemplate('video-script-storyboard', '新钓场').roles.find((role) => role.roleLabel === '内容审核');
    const reviewer = await store.createAgent({ name: reviewerRole.name, projectName: '新钓场', instructions: reviewerRole.instruction });
    expect(reviewer.instructions).toContain('脚本与分镜');
    expect(reviewer.instructions).toContain('DirectorX');
    const edited = await store.updateAgent({ id: reviewer.id, name: reviewer.name, description: reviewer.description, managerId: reviewer.managerId, projectName: reviewer.projectName, deliverables: reviewer.deliverables, color: reviewer.color, cardIds: reviewer.cardIds, archiveGrants: reviewer.archiveGrants, instructions: '# 手工复核规范\n用户编辑内容' });
    const editTarget = store.saveUnassignedTarget({ requestId: '3ed7aa13-fc2d-48bd-b518-a58182810a1e', goal: '用已有的新钓场实拍素材剪成片' });
    const edit = proposeProjectTeam(store, editTarget.goal, editTarget.id);
    expect(edit.projectName).toBe(script.projectName);
    expect(edit.workflow.output).toContain('可播放成片');
    expect(edit.workflow.output).toContain('素材来源/时间码');
    expect(edit.agents.filter((agent) => agent.roleLabel === '内容审核')).toHaveLength(1);
    expect(store.listAgents().find((agent) => agent.id === edited.id).instructions).toBe('# 手工复核规范\n用户编辑内容');
    expect(store.listCards().filter((card) => card.projectName === '新钓场')).toHaveLength(1);
    const stateDir = store.databasePath.replace(/[\\/][^\\/]+$/, '');
    store.close(); stores.splice(stores.indexOf(store), 1);
    const reopened = openStore(stateDir);
    const savedTarget = reopened.getUnassignedTarget(editTarget.id);
    const card = reopened.getCard(savedTarget.cardId);
    expect(teamWorkflowForGoal(savedTarget.goal, card.projectName, reopened.listAgents())).toMatchObject({ id: 'video-existing-footage-edit', projectName: '新钓场' });
    expect(reopened.listAgents().find((agent) => agent.id === edited.id).instructions).toBe('# 手工复核规范\n用户编辑内容');
  });

  it('shows the software handoff workflow and WeChat guidance without changing the required roster', async () => {
    const store = openStore();
    const goal = '做一个钓场预约小程序，支持微信登录';
    const team = proposeProjectTeam(store, goal);
    expect(team.missingRoles).toEqual(['技术负责人', '后端开发', '前端开发', '技术复核']);
    expect(teamWorkflowForGoal(goal, team.projectName, store.listAgents())).toMatchObject({ id: 'software-build' });
    const proposal = teamProposalForTemplate('software-build', team.projectName, goal);
    const frontend = proposal.roles.find((role) => role.roleLabel === '前端开发');
    const backend = proposal.roles.find((role) => role.roleLabel === '后端开发');
    expect(frontend.instruction).toContain('微信小程序补充检查');
    expect(frontend.instruction).toContain('Agency Agents');
    expect(backend.instruction).toContain('接口与数据变更说明');
  });
});
