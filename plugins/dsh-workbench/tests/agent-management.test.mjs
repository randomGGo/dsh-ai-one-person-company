import { describe, expect, it } from 'vitest';

import { agentCreationDraft, agentManagementDraftDirty, agentManagementDraftFromProfile, applyAgentProfileVersionToDraft, eligibleAgentManagers, rebaseAgentManagementDraft } from '../src/client/agent-management.mjs';
import { agentDraftFromSkillFile, skillFileFromAgentDraft, skillLicenseSourceUrl } from '../src/client/agent-skill-file.mjs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentManagement } from '../src/client/AgentManagement.jsx';
import { PresetSkillReferences } from '../src/client/StaffingProposalPanel.jsx';
import { openAgentSettings } from '../src/client/Workbench.jsx';
import { SAMPLE_POSITIONS, SAMPLE_SKILLS } from '../../../src/shared/org-types.ts';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

describe('Agent management draft helpers', () => {
  const agents = [
    { id: 'ceo', name: 'CEO', managerId: null },
    { id: 'archive', name: '档案', managerId: 'ceo' },
    { id: 'project', name: '项目', managerId: 'ceo' },
    { id: 'child', name: '子级', managerId: 'archive' },
  ];

  it('marks only changed Agent fields as unsaved and treats a new manager choice as a draft', () => {
    expect(agentManagementDraftDirty(null, agents)).toBe(false);
    expect(agentManagementDraftDirty({ id: 'ceo', name: 'CEO', description: '', managerId: null }, agents)).toBe(false);
    expect(agentManagementDraftDirty({ id: 'ceo', name: 'CEO', description: '', managerId: 'archive' }, agents)).toBe(true);
    expect(agentManagementDraftDirty({ id: null, name: '', description: '', managerId: null }, agents)).toBe(false);
    expect(agentManagementDraftDirty({ id: null, name: '', description: '', managerId: 'ceo' }, agents)).toBe(true);
    const configured = { id: 'configured', name: '已配置', description: '', managerId: null, positionId: 'position-a', skillIds: ['skill-a'] };
    expect(agentManagementDraftDirty({ ...configured }, [configured])).toBe(false);
    expect(agentManagementDraftDirty({ ...configured, positionId: null }, [configured])).toBe(true);
    expect(agentManagementDraftDirty({ ...configured, skillIds: ['skill-a', 'skill-b'] }, [configured])).toBe(true);
  });

  it('flags a stale template reference without overwriting a current version by default', () => {
    const reference = version => ({ templateId: 'local:fixture', version, digest: String(version).repeat(64) });
    const agent = { id: 'agent-a', name: '合成实例', description: '当前', templateSource: reference(2) };
    const snapshot = value => agentManagementDraftFromProfile(value, { includeTemplateSource: true });
    const previous = snapshot(agent);
    const current = snapshot({ ...agent, templateSource: reference(3) });
    const mine = { ...agentManagementDraftFromProfile(agent), description: '独立修改', templateSource: reference(1) };
    const result = rebaseAgentManagementDraft(previous, mine, current);
    expect(result.conflicts).toEqual(['templateSource']);
    expect(result.draft.description).toBe('独立修改');
    expect(result.draft).not.toHaveProperty('templateSource');
    expect(rebaseAgentManagementDraft(previous, mine, current, true).draft.templateSource).toEqual(reference(1));
  });

  it('offers only managers outside the edited Agent subtree', () => {
    expect(eligibleAgentManagers('archive', agents).map((agent) => agent.id)).toEqual(['ceo', 'project']);
    expect(eligibleAgentManagers(null, agents).map((agent) => agent.id)).toEqual(['ceo', 'archive', 'project', 'child']);
  });

  it('starts manual template drafts with the shared editable profile fields', () => {
    expect(agentCreationDraft({ name: '项目管理 Agent', description: '职责' }, [{ name: '项目管理 Agent' }])).toMatchObject({
      name: '项目管理 Agent（新建）', description: '职责', managerId: 'dsh-workbench-default-org-v1-ceo',
      projectName: null, positionId: null, skillIds: [], color: null, cardIds: [], archiveGrants: [], instructions: '',
    });
  });

  it('restores only editable profile fields and keeps current project, reporting and access bindings', () => {
    const draft = { id: 'agent-a', name: '当前名称', description: '当前职责', deliverables: '当前交付', color: '#010203',
      positionId: null, skillIds: [], instructions: '当前指令', projectName: '当前项目', managerId: 'manager-now',
      cardIds: ['card-now'], archiveGrants: [{ path: 'current-only' }], status: 'disabled' };
    const restored = applyAgentProfileVersionToDraft(draft, { agentId: 'agent-a', profile: {
      name: '旧名称', description: '旧职责', deliverables: '旧交付', color: '#AABBCC', positionId: 'position-old', skillIds: ['skill-old'],
    }, instructions: '旧指令' }, { positions: [{ id: 'position-old' }], skills: [{ id: 'skill-old' }] });
    expect(restored).toMatchObject({ id: 'agent-a', name: '旧名称', description: '旧职责', deliverables: '旧交付',
      color: '#AABBCC', positionId: 'position-old', skillIds: ['skill-old'], instructions: '旧指令',
      projectName: '当前项目', managerId: 'manager-now', cardIds: ['card-now'], archiveGrants: [{ path: 'current-only' }], status: 'disabled' });
    expect(() => applyAgentProfileVersionToDraft(draft, { agentId: 'agent-a', profile: { ...restored, positionId: 'missing', skillIds: [] }, instructions: '' }, { positions: [], skills: [] }))
      .toThrow('agent-profile-version-position-unavailable');
    expect(() => applyAgentProfileVersionToDraft(draft, { agentId: 'agent-a', profile: { ...restored, positionId: null, skillIds: ['missing'] }, instructions: '' }, { positions: [], skills: [] }))
      .toThrow('agent-profile-version-skill-unavailable');
    expect(() => applyAgentProfileVersionToDraft(draft, { agentId: 'other-agent', profile: restored, instructions: '' }, { positions: [], skills: [] }))
      .toThrow('agent-profile-version-invalid');
    const catalog = { positions: [{ id: 'position-old' }], skills: [{ id: 'skill-old', catalog: { status: 'disabled' } }] };
    const version = { agentId: 'agent-a', profile: restored, instructions: restored.instructions };
    expect(() => applyAgentProfileVersionToDraft(draft, version, catalog)).toThrow('agent-profile-version-skill-unavailable');
    expect(applyAgentProfileVersionToDraft({ ...draft, skillIds: ['skill-old'] }, version, catalog).skillIds).toEqual(['skill-old']);
  });

  it('offers explicit profile history controls only when the Owner adapter methods are present', () => {
    const agent = { id: 'agent-history', name: '有历史的 Agent', description: '职责', status: 'enabled', managerId: null };
    const props = { agents: [agent], cards: [], draft: { ...agent, deliverables: '', color: null, positionId: null, skillIds: [], cardIds: [], archiveGrants: [], instructions: '' },
      busy: false, onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {} };
    const unavailable = renderToStaticMarkup(React.createElement(AgentManagement, props));
    expect(unavailable).not.toContain('查看保存版本');
    const available = renderToStaticMarkup(React.createElement(AgentManagement, { ...props,
      onListAgentProfileVersions: async () => [], onGetAgentProfileVersion: async () => null }));
    expect(available).toContain('保存版本');
    expect(available).toContain('查看保存版本');
    expect(available).toContain('后续手动保存开始');
    expect(available).not.toContain('读取所选版本');
  });

  it('shows the explicit status-only reactivation preview for inactive directory members', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [], cards: [], draft: null, busy: false, previewHierarchy: false,
      organizationCatalog: { positions: [], skills: [], samplePositions: [], sampleSkills: [],
        inactiveAgents: [{ id: 'inactive-a', name: '停用成员', status: 'disabled', projectName: '合成项目',
          managerId: 'manager-a', positionId: 'position-a', skillIds: ['skill-a'] }] },
      onPreviewAgentReactivation() {}, onReactivateAgent() {}, onSelectCard() {}, onDraftChange() {},
      onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup).toContain('停用成员');
    expect(markup).toContain('已归档 / 已停用');
    expect(markup).toContain('预览重新启用');
    expect(markup).toContain('当前卡片责任、上下级关系、配置声明、任务和授权保持原样');
  });

  it('keeps the team roster ahead of secondary controls and reads member status in text', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [{ id: 'active', name: '测试执行成员', status: 'enabled' }],
      cards: [], draft: null, busy: false, previewHierarchy: true,
    }));
    expect(markup).toContain('<h3>Agent 列表</h3>');
    expect(markup).toContain('1 位成员');
    expect(markup).toContain('已启用');
    expect(markup.indexOf('agent-desktop-roster"><article')).toBeLessThan(markup.indexOf('团队与权限工具'));
    expect(markup.match(/>新增 Agent<\/button>/g)).toHaveLength(1);
  });

  it('offers the archive entry only for enabled non-CEO members when retirement controls are available', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [
        { id: 'enabled', name: '可归档成员', status: 'enabled' },
        { id: 'disabled', name: '已停用成员', status: 'disabled' },
        { id: 'dsh-workbench-default-org-v1-ceo', name: 'CEO', status: 'enabled' },
      ],
      cards: [], draft: null, busy: false,
      onPreviewAgentRetirement() {}, onRetireAgent() {}, onStartEdit() {},
    }));
    expect(markup).toContain('归档 Agent：可归档成员');
    expect(markup.match(/>归档 Agent<\/button>/g)).toHaveLength(1);
    expect(markup).toContain('打开成员并自动预览任务与交接，再确认归档');
  });

  it('shows saved role, scope, assigned card ownership and status without implying runtime access', () => {
    const longRole = '跨项目角色'.repeat(12);
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [
        { id: 'active', name: '执行成员', projectName: '甲项目', status: 'enabled', positionId: 'role-a', roleLabel: '旧岗位' },
        { id: 'disabled', name: '停用备用成员', status: 'disabled', positionId: 'unknown' },
      ],
      cards: [{ id: 'mine', title: '负责事项', responsibleAgentId: 'active' }, { id: 'unassigned', title: '未归属事项' }],
      organizationCatalog: { positions: [{ id: 'role-a', name: longRole }], skills: [] },
      busy: false, previewHierarchy: true,
    }));
    expect(markup).toContain(`<dt>岗位</dt><dd>${longRole}</dd>`);
    expect(markup).toContain('<dt>范围</dt><dd>甲项目</dd>');
    expect(markup).toContain('<dt>范围</dt><dd>全局（未绑定项目）</dd>');
    expect(markup).toContain('当前岗位不可用');
    expect(markup).toContain('已启用');
    expect(markup).toContain('已停用');
    expect(markup).toContain('查看负责的 1 张卡');
    expect(markup).toContain('暂无负责卡片');
    expect(markup).not.toContain('未归属事项</button>');
    expect(markup).toContain('岗位和归属不等于任务权限');
  });

  it('keeps technical skill import and preview out of the default member list', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [], cards: [], draft: null, busy: false, previewHierarchy: true,
      organizationCatalog: { positions: [], skills: [], samplePositions: [], sampleSkills: [] },
      onListPublicSkillSources: async () => [], onPreviewPublicSkillSource: async () => ({}),
      onStartCreate() {}, onSavePosition() {}, onSaveSkill() {},
    }));
    expect(markup).toContain('新增 Agent');
    expect(markup).not.toContain('查看公开技能（来自 GitHub）');
    expect(markup).not.toContain('公开 GitHub SKILL.md Blob URL');
    expect(markup).not.toContain('type="file"');
  });

  it('keeps a newly chosen team project visible in the ordinary Agent form', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [], cards: [], draft: { id: null, name: '视频导演 Agent', description: '导演', projectName: '新视频项目', managerId: null, deliverables: '脚本', instructions: '岗位指令' },
      busy: false, previewHierarchy: true, onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup.match(/<label>项目[\s\S]*?<\/label>/)?.[0]).toContain('新视频项目（已有配置）');
    expect(markup).toContain('>项目<select');
    expect(markup).toContain('aria-expanded="false">预览导出 Agent 配置包</button>');
    expect(markup).not.toContain('确认下载配置包');
  });
});

it('opens the retirement preview from the roster and checks the original confirmation after a lost reply', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { AgentManagement } from './AgentManagement.jsx';
      const agent = { id: 'archive-target', name: '合成归档成员', status: 'enabled', description: '职责', deliverables: '',
        managerId: null, positionId: null, skillIds: [], projectName: null, cardIds: [], archiveGrants: [], instructions: '', color: null };
      function Harness() {
        const [draft, setDraft] = React.useState(null);
        window.previewCalls ??= [];
        window.lifecycleCalls ??= [];
        return React.createElement(AgentManagement, { agents: [agent], cards: [], draft, busy: false,
          onStartEdit: (item) => { setDraft({ ...item }); return true; }, onCancel: () => setDraft(null),
          onPreviewAgentRetirement: async (id) => { window.previewCalls.push(id); return {
            retirementAllowed: true, cards: [], reports: [], handoffs: [], subagentRuns: [], continuationReceipts: [],
            requiresSuccessor: true, successorCandidates: [{ id: 'first', name: '合成接任甲' }, { id: 'second', name: '合成接任乙' }],
            previewDigest: 'synthetic-digest' };
          }, onRetireAgent: async (input, reportError, check) => {
            window.lifecycleCalls.push({ input, check });
            if (!check) { reportError('核对原归档操作', 'check'); return false; }
            return true;
          } });
      }
      createRoot(document.getElementById('root')).render(React.createElement(Harness));
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser',
    format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: bundle });
    await page.getByRole('button', { name: '归档 Agent：合成归档成员' }).click();
    const previewHeading = page.getByRole('heading', { name: '归档 Agent · 停用与交接预览' });
    await previewHeading.waitFor();
    await expect.poll(() => page.evaluate(() => window.previewCalls)).toEqual(['archive-target']);
    expect(await previewHeading.evaluate((heading) => heading === document.activeElement)).toBe(true);
    const successor = page.getByLabel('接任 Agent');
    await successor.selectOption('first');
    await page.getByRole('button', { name: '确认归档并交接（停用）' }).click();
    await page.getByRole('alert').filter({ hasText: '核对原归档操作' }).waitFor();
    await successor.selectOption('second');
    await page.getByRole('button', { name: '核对原回执' }).click();
    await previewHeading.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.lifecycleCalls)).toEqual([false, true].map((check) => ({
      check, input: { agentId: 'archive-target', successorAgentId: 'first', expectedPreviewDigest: 'synthetic-digest' },
    })));
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '继续配置成员：合成归档成员' }).click();
    await page.getByRole('heading', { name: '编辑 Agent' }).waitFor();
    expect(await page.getByRole('heading', { name: '归档 Agent · 停用与交接预览' }).count()).toBe(0);
    expect(await page.evaluate(() => window.previewCalls)).toEqual(['archive-target']);
  } finally {
    await context.close();
    await browser.close();
  }
});

describe('Agent management permission status', () => {
  it('shows a project-scoped HR template proposal from saved members and keeps the next role as a draft', () => {
    const agents = [
      { id: 'hr', name: '人力资源 Agent', roleLabel: '人力资源', status: 'enabled' },
      { id: 'pm', name: '项目管理 Agent', roleLabel: '项目管理', status: 'enabled', projectName: null },
      { id: 'dev', name: '软件开发 Agent', projectName: 'AI一人公司', status: 'enabled' },
      { id: 'elsewhere', name: '技术复核 Agent', projectName: '别的项目', status: 'enabled' },
    ];
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents, cards: [{ id: 'card', title: 'AI一人公司', projectName: 'AI一人公司' }],
      draft: { id: 'hr', name: agents[0].name, description: '', managerId: null }, busy: false, previewHierarchy: true,
      onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup).toContain('人事团队模板与缺岗提案');
    expect(markup).toContain('已在岗：软件开发 Agent');
    expect(markup).toContain('缺岗 · 本项目暂无匹配成员');
    expect(markup).toContain('准备成员草稿：技术复核');
    expect(markup).not.toContain('准备成员草稿：软件开发');
    expect(markup).toContain('本提案不授予权限');
    expect(markup).toContain('保存后才加入团队');
  });

  it('distinguishes a disabled role from a staffed team when no positions remain creatable', () => {
    const agents = [
      { id: 'hr', name: 'HR', roleLabel: '人力资源', status: 'enabled' },
      { id: 'pm', name: 'PM', roleLabel: '项目管理', status: 'enabled' },
      { id: 'dev', name: 'Dev', roleLabel: '软件开发', projectName: '单项目', status: 'enabled' },
    ];
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents, cards: [{ id: 'card', title: '单项目', projectName: '单项目' }],
      teamProposalAgents: [{ id: 'review', name: 'Review', roleLabel: '技术复核', projectName: '单项目', status: 'disabled', teamRoleMarkers: [] }],
      draft: { id: 'hr', name: 'HR', description: '', managerId: null }, busy: false, previewHierarchy: true,
      onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup).toContain('已停用：Review');
    expect(markup).not.toContain('准备成员草稿：技术复核');
    expect(markup).toContain('模板岗位均有配置，但包含停用或不可用成员');
    expect(markup).not.toContain('模板岗位均已有人在岗');
  });

  it('opens the exact project and video template from the staffing entry', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [
        { id: 'pm', name: '项目管理 Agent', roleLabel: '项目管理', projectName: null, status: 'enabled' },
        { id: 'editor', name: '原项目剪辑', roleLabel: '视频剪辑', projectName: '视频项目', status: 'enabled' },
        { id: 'other', name: '其他项目整理员', roleLabel: '素材整理', projectName: '其他项目', status: 'enabled' },
      ],
      teamProposalAgents: [
        { id: 'reviewer', name: '暂停复核员', roleLabel: '内容审核', projectName: '视频项目', status: 'disabled' },
      ],
      cards: [], draft: null, busy: false, previewHierarchy: true,
      initialTeamProposal: { templateId: 'video-existing-footage-edit', projectName: '视频项目', goal: '用已有素材剪成片' },
      onStartCreate() { throw Error('Entering the proposal must not open a creation draft'); },
    }));
    expect(markup).toContain('open=""><summary>项目团队建议与补岗</summary>');
    const proposal = markup.match(/<section[^>]+aria-label="人事团队模板与缺岗提案"[\s\S]*?<\/section>/)?.[0];
    expect(proposal).toContain('value="video-existing-footage-edit" selected=""');
    expect(proposal).toContain('value="视频项目"');
    expect(proposal).toContain('已在岗：原项目剪辑');
    expect(proposal).toContain('已停用：暂停复核员');
    expect(proposal).toContain('准备成员草稿：素材整理');
    expect(proposal).not.toContain('其他项目整理员');
  });

  it('states the current permission boundary without offering a permission toggle', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [], cards: [], draft: null, busy: false, onSelectCard() {}, onDraftChange() {},
      onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup).toContain('保存配置本身不会授予 Agent 权限。');
    expect(markup).not.toContain('权限开关');
  });

  it('renders role and multi-skill selection within the Agent editor', () => {
    const agents = [
      { id: 'a', name: '中文长名称'.repeat(12), description: '真实职责优先'.repeat(12), roleLabel: '旧标签', managerId: null },
      { id: 'b', name: '上级', description: '', managerId: null },
    ];
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents, cards: [{ id: 'c1', title: '卡1', responsibleAgentId: 'a' }, { id: 'c2', title: '卡2', responsibleAgentId: 'a' }],
      organizationCatalog: { positions: [{ id: 'p', name: '岗位甲', description: '岗位说明' }], skills: [{ id: 's1', name: '技能甲', description: '技能说明' }, { id: 's2', name: '技能乙', description: '技能乙说明' }] },
      draft: { id: 'a', name: agents[0].name, description: agents[0].description, managerId: 'missing-parent', positionId: 'p', skillIds: ['s1'] }, busy: false,
      onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup.match(/class="agent-management-form"/g)).toHaveLength(1);
    expect(markup).toContain('>名称<input');
    expect(markup).toContain('>上级<select');
    expect(markup).toContain('>岗位<select');
    expect(markup).toContain('技能（可多选）');
    expect(markup).toContain('技能可留空。技能说明只介绍能力');
    expect(markup).toContain('岗位说明用于介绍工作，不改变权限。');
    expect(markup).toContain('技能说明只介绍能力，不加载文件或脚本，也不授予权限。');
    expect(markup).toContain('checked=""');
    expect(markup).toContain('技能乙说明');
    expect(markup).toContain('class="agent-management-core-text"');
    expect(markup).toContain('>职责<textarea');
    expect(markup.indexOf('>名称<input')).toBeLessThan(markup.indexOf('>上级<select'));
    expect(markup.indexOf('>职责<textarea')).toBeLessThan(markup.indexOf('岗位与组织'));
    expect(markup.indexOf('岗位与组织')).toBeLessThan(markup.indexOf('>上级<select'));
    expect(markup).toContain('无上级');
    expect(markup).toContain('当前上级配置不可用');
    expect(markup).toContain('>保存</button>');
    expect(markup).toContain('>取消</button>');
    expect(markup).toContain('>继续配置</button>');
    expect(markup.indexOf('agent-management-actions agent-desktop-draft-actions')).toBeLessThan(markup.indexOf('>名称<input'));
    expect(markup.indexOf('>取消</button>')).toBeLessThan(markup.indexOf('>继续配置</button>'));
    expect(markup).toContain('查看负责的 2 张卡');
    expect(markup).not.toContain(' · 2 张业务卡');
    expect(markup).toContain('真实职责优先');
    expect(markup).toContain('<dt>岗位</dt><dd>旧标签</dd>');
    expect(markup).not.toContain('agent-desktop-duty">旧标签');
    const busyMarkup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents, cards: [], draft: { id: 'a', name: 'A', description: '', managerId: null }, busy: true,
      onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(busyMarkup).toMatch(/保存<\/button>/);
    expect(busyMarkup).toMatch(/<button class="button button-primary" type="button" aria-disabled="true">保存/);
    const creationMarkup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents, cards: [], draft: null, busy: false, previewHierarchy: true, onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(creationMarkup).not.toContain('系统推荐');
  });

  it('shows editable sample drafts without implying that samples are saved automatically', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [], cards: [], draft: null, busy: false,
      organizationCatalog: { positions: [], skills: [], samplePositions: [{ name: '样例岗位', description: '草稿说明', isTemplate: true }], sampleSkills: [{ name: '样例技能', description: '草稿技能', isTemplate: true }] },
      onSavePosition() {}, onSaveSkill() {}, onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup).toContain('岗位样例草稿：样例岗位');
    expect(markup).toContain('技能样例草稿：样例技能');
    expect(markup).toContain('新建岗位');
    expect(markup).toContain('新建技能');
    expect(markup).toContain('样例只进入草稿，保存后才加入可选项。');
    expect(markup).toContain('岗位和技能仅是任务说明，不授予模型、工具、档案或其他资料权限。');
  });

  it('lists the D101 contracts as editable text samples within the description limit', () => {
    const positions = SAMPLE_POSITIONS.filter((item) => item.name === '示例·任务交付复核');
    const skills = SAMPLE_SKILLS.filter((item) => item.name === '示例·轻量验收记录');
    expect(positions).toHaveLength(1);
    expect(skills).toHaveLength(1);
    for (const item of [...positions, ...skills]) {
      expect(item.description.length).toBeLessThanOrEqual(600);
      expect(item.description).toContain('设计参考 gstack R01，自写。');
      expect(item.description).toContain('不授予权限');
      expect(item.description).toMatch(/目标：.+输入：.+交付：.+停止：.+验收：/);
    }
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [], cards: [], draft: null, busy: false,
      organizationCatalog: { positions: [], skills: [], samplePositions: positions.map((item) => ({ ...item, isTemplate: true })), sampleSkills: skills.map((item) => ({ ...item, isTemplate: true })) },
      onSavePosition() {}, onSaveSkill() {}, onSelectCard() {}, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup).toContain('岗位样例草稿：示例·任务交付复核');
    expect(markup).toContain('技能样例草稿：示例·轻量验收记录');
    expect(markup).toContain('样例只进入草稿，保存后才加入可选项。');
    expect(markup).toContain('岗位和技能仅是任务说明，不授予模型、工具、档案或其他资料权限。');
  });
});

describe('Agent Skills files', () => {
  it('reads standard multiline frontmatter and ignores all permissions and bindings', () => {
    const draft = agentDraftFromSkillFile('\uFEFF---\r\nname: project-review\r\ndescription: >-\r\n  核对进展\r\n  并整理结果\r\nlicense: Complete terms in LICENSE.txt\r\nallowed-tools: Bash\r\nmanagerId: ceo\r\narchiveGrants: [all]\r\n---\r\n\r\n# 核对指令\r\n');
    expect(draft).toEqual({ name: 'project-review', description: '核对进展 并整理结果', instructions: '# 核对指令', license: 'Complete terms in LICENSE.txt' });
    expect(skillLicenseSourceUrl('https://raw.githubusercontent.com/anthropics/skills/main/skills/docx/SKILL.md', draft.license))
      .toBe('https://github.com/anthropics/skills/blob/main/skills/docx/LICENSE.txt');
    expect(() => agentDraftFromSkillFile('---\nname: bad--name\ndescription: note\n---\nbody')).toThrow();
  });

  it('exports only the profile text and round trips YAML punctuation', () => {
    const file = skillFileFromAgentDraft({ name: 'Project Review', description: '检查: "任务"', instructions: '## 说明', archiveGrants: [{ path: 'secret' }] });
    expect(agentDraftFromSkillFile(file)).toEqual({ name: 'project-review', description: '检查: "任务"', instructions: '## 说明' });
    expect(file).not.toContain('secret');
  });
});

it('explains how to resolve template skill references without treating missing entries as global absence', () => {
  const markup = renderToStaticMarkup(React.createElement(PresetSkillReferences, { names: ['示例技能'], skills: [] }));
  expect(markup).toContain('岗位与技能配置」登记并保存技能');
  expect(markup).toContain('技能也可留空');
  expect(markup).toContain('这里按工作台已登记的技能名称匹配');
});

describe('Agent canvas settings navigation guard', () => {
  it('keeps the current tab when draft creation is refused and opens settings on success', () => {
    const tabChanges = [];
    const agent = { id: 'agent-a', name: 'Agent A' };
    expect(openAgentSettings(agent, () => false, (tab) => tabChanges.push(tab))).toBe(false);
    expect(tabChanges).toEqual([]);
    expect(openAgentSettings(agent, (target) => target === agent, (tab) => tabChanges.push(tab))).toBe(true);
    expect(tabChanges).toEqual(['agentSettings']);
  });
});
