import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { OrganizationSuggestionsPanel } from '../src/client/OrganizationSuggestionsPanel.jsx';
import { suggestOrganizationForTask } from '../src/shared/organization-suggestions.mjs';

const catalog = {
  positions: [
    { id: 'position-research', name: '资料研究', description: '核对资料来源', isTemplate: false },
    { id: 'position-data', name: '数据治理', description: '维护数据质量', isTemplate: false },
    { id: 'position-foreign', name: '外部项目岗位', description: '不得展示', isTemplate: false },
  ],
  skills: [
    { id: 'skill-source-check', name: '来源核验', description: '核对来源记录', isTemplate: false },
    { id: 'skill-index', name: '索引维护', description: '维护目录索引', isTemplate: false },
    { id: 'skill-unmentioned', name: '未提及技能', description: '不得展示', isTemplate: false },
  ],
};

describe('evidence-based organization suggestions', () => {
  it('uses Owner-selected catalog IDs without requiring role or skill names in the goal and ranks complete matches first', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: 'Prepare the quarterly deliverable',
      requestedPositionIds: ['position-research'], requestedSkillIds: ['skill-source-check', 'skill-index'],
      agents: [
        { id: 'partial-skill', name: '部分技能研究员', status: 'enabled', projectName: 'Project A', positionId: 'position-research', skillIds: ['skill-source-check'], managerId: null },
        { id: 'complete', name: '完整覆盖研究员', status: 'enabled', projectName: 'Project A', positionId: 'position-research', skillIds: ['skill-source-check', 'skill-index'], managerId: null },
        { id: 'partial-role', name: '岗位不同研究员', status: 'enabled', projectName: 'Project A', positionId: 'position-data', skillIds: ['skill-source-check', 'skill-index'], managerId: null },
        { id: 'foreign', name: '外部研究员', status: 'enabled', projectName: 'Project B', positionId: 'position-research', skillIds: ['skill-source-check', 'skill-index'], managerId: null },
      ],
      cards: [], organizationCatalog: catalog,
    });
    const reuse = result.recommendations.filter((item) => item.kind === 'reuse-agent');
    const partialSkill = result.recommendations.find((item) => item.kind === 'add-existing-skill' && item.agentId === 'partial-skill');

    expect(reuse.map((item) => item.agentId)).toEqual(['complete', 'partial-role', 'partial-skill']);
    expect(reuse[0].evidence.coverage).toBe('complete');
    expect(reuse[1].evidence).toMatchObject({ coverage: 'partial', missingPositionIds: ['position-research'], missingSkillIds: [] });
    expect(reuse[2].evidence).toMatchObject({ coverage: 'partial', missingPositionIds: [], missingSkillIds: ['skill-index'] });
    expect(partialSkill.evidence.skills.map((skill) => skill.id)).toEqual(['skill-index']);
    expect(result.recommendations.some((item) => item.kind === 'conditional-long-term-role')).toBe(false);
    expect(JSON.stringify(result)).not.toContain('外部研究员');
  });

  it('stops with a catalog refresh clarification when a selected role or skill ID is stale', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: 'Prepare the quarterly deliverable',
      requestedPositionIds: ['position-data', 'unknown-position'], requestedSkillIds: ['skill-index', 'unknown-skill'],
      agents: [], cards: [], organizationCatalog: catalog,
    });

    expect(result.recommendations).toEqual([]);
    expect(result.needsClarification).toEqual(['岗位或技能目录已变化；请重新选择当前已保存的需求后再查看建议。']);
    expect(JSON.stringify(result)).not.toContain('unknown-position');
    expect(JSON.stringify(result)).not.toContain('unknown-skill');
  });

  it('omits retired skills from the picker and from new recommendations while honoring legacy active skills', () => {
    const retired = { id: 'skill-retired', name: '停用校对技能', catalog: { status: 'disabled' } };
    const organizationCatalog = { ...catalog, skills: [...catalog.skills, retired] };
    const agents = [
      { id: 'retired-skill-agent', name: '已有旧关联的成员', status: 'enabled', projectName: 'Project A', skillIds: [retired.id] },
      { id: 'active-skill-agent', name: '可用技能成员', status: 'enabled', projectName: 'Project A', skillIds: ['skill-source-check'] },
    ];
    const input = { projectName: 'Project A', goal: '需要停用校对技能和来源核验', agents, organizationCatalog };
    const byName = suggestOrganizationForTask(input);
    expect(byName.recommendations.map((item) => item.agentId)).toEqual(['active-skill-agent']);
    expect(JSON.stringify(byName)).not.toContain(retired.id);

    const stale = suggestOrganizationForTask({ ...input, requestedSkillIds: [retired.id] });
    expect(stale.recommendations).toEqual([]);
    expect(stale.needsClarification[0]).toContain('技能目录已变化');

    const markup = renderToStaticMarkup(React.createElement(OrganizationSuggestionsPanel, { organizationCatalog }));
    expect(markup).toContain('来源核验');
    expect(markup).not.toContain(retired.name);
  });

  it('offers a conditional long-term draft when valid explicit catalog needs have no matching agent', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: 'Prepare the quarterly deliverable',
      requestedPositionIds: ['position-data'], requestedSkillIds: ['skill-index'],
      agents: [], cards: [], organizationCatalog: catalog,
    });
    const proposal = result.recommendations.find((item) => item.kind === 'conditional-long-term-role');

    expect(proposal.draft).toMatchObject({ positionId: 'position-data', skillIds: ['skill-index'], projectName: 'Project A' });
    expect(proposal.evidence.noReusableEnabledAgent).toBe(true);
  });

  it('suggests existing agents and an existing skill from exact scoped evidence without mutating inputs', () => {
    const input = {
      projectName: 'Project A',
      goal: '整理研究报告，使用来源核验',
      agents: [
        { id: 'owner-a', name: '项目负责人', status: 'enabled', projectName: 'Project A', positionId: null, skillIds: [], managerId: 'global-lead' },
        { id: 'global-lead', name: '全局研究员', status: 'enabled', projectName: null, positionId: 'position-research', skillIds: ['skill-source-check'], managerId: null },
        { id: 'global-unrelated', name: '无关联全局人员', status: 'enabled', projectName: null, positionId: 'position-research', skillIds: ['skill-source-check'], managerId: null },
        { id: 'foreign-agent', name: '外部人员', status: 'enabled', projectName: 'Project B', positionId: 'position-research', skillIds: ['skill-source-check'], managerId: null },
      ],
      cards: [
        { id: 'card-a', title: '研究报告', projectName: 'Project A', responsibleAgentId: 'owner-a' },
        { id: 'card-b', title: '外部研究报告', projectName: 'Project B', responsibleAgentId: 'foreign-agent' },
      ],
      organizationCatalog: catalog,
    };
    const before = structuredClone(input);

    const result = suggestOrganizationForTask(input);

    expect(result.recommendations.map((item) => item.kind)).toContain('reuse-agent');
    expect(result.recommendations).toContainEqual(expect.objectContaining({ kind: 'reuse-agent', agentId: 'global-lead' }));
    expect(result.recommendations).toContainEqual(expect.objectContaining({ kind: 'add-existing-skill', agentId: 'owner-a' }));
    expect(JSON.stringify(result)).not.toContain('global-unrelated');
    expect(JSON.stringify(result)).not.toContain('foreign-agent');
    expect(JSON.stringify(result)).not.toContain('skill-unmentioned');
    expect(JSON.stringify(result)).not.toContain('不得展示');
    expect(input).toEqual(before);
  });

  it('offers a conditional long-term draft only with an exact catalog hit and leaves authority fields empty', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: '需要数据治理与索引维护',
      agents: [{ id: 'agent-a', name: '现有编辑', status: 'enabled', projectName: 'Project A', positionId: null, skillIds: [], managerId: null }],
      cards: [{ id: 'card-a', title: '内容编辑', projectName: 'Project A', responsibleAgentId: 'agent-a' }],
      organizationCatalog: catalog,
    });
    const suggestion = result.recommendations.find((item) => item.kind === 'conditional-long-term-role');

    expect(suggestion).toMatchObject({ requiresOwnerConfirmation: true, evidence: {
      noReusableEnabledAgent: true, noDisabledSameRoleToReview: true,
    }, draft: {
      name: '数据治理', projectName: 'Project A', positionId: 'position-data', skillIds: ['skill-index'], cardIds: [], archiveGrants: [],
    } });
    expect(suggestion).not.toHaveProperty('draft.instructions');
    expect(suggestion).not.toHaveProperty('draft.permissions');
    expect(suggestion.evidence.positions.map((item) => item.id)).toEqual(['position-data']);
    expect(suggestion.evidence.skills.map((item) => item.id)).toEqual(['skill-index']);
  });

  it('asks the Owner to review a disabled same-role agent instead of proposing a duplicate role', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: '安排旧数据岗位的数据治理',
      agents: [{ id: 'disabled-data', name: '旧数据岗位', status: 'disabled', projectName: 'Project A', positionId: 'position-data', skillIds: [], managerId: null }],
      cards: [], organizationCatalog: catalog,
    });

    expect(result.recommendations).toContainEqual(expect.objectContaining({ kind: 'review-disabled-agent', agentId: 'disabled-data' }));
    expect(result.recommendations.some((item) => item.kind === 'conditional-long-term-role')).toBe(false);
  });

  it('suggests a temporary executor only for a named project card with an enabled exact-match candidate', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: '维护月度索引，使用索引维护',
      agents: [
        { id: 'disabled-owner', name: '已停用负责人', status: 'disabled', projectName: 'Project A', positionId: null, skillIds: [], managerId: null },
        { id: 'enabled-candidate', name: '索引专员', status: 'enabled', projectName: 'Project A', positionId: null, skillIds: ['skill-index'], managerId: null },
      ],
      cards: [{ id: 'card-monthly', title: '月度索引', projectName: 'Project A', responsibleAgentId: 'disabled-owner' }],
      organizationCatalog: catalog,
    });

    expect(result.recommendations).toContainEqual(expect.objectContaining({
      kind: 'temporary-executor', cardId: 'card-monthly', evidence: expect.objectContaining({ candidateAgentIds: ['enabled-candidate'] }),
    }));
    expect(result.recommendations.some((item) => item.kind === 'conditional-long-term-role')).toBe(false);
  });

  it('keeps global matches for reuse but never chooses them as temporary executors, while retaining a foreign owner ID only as card evidence', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: '处理跨项目卡片并用索引维护',
      agents: [
        { id: 'foreign-owner', name: '外部项目负责人', status: 'enabled', projectName: 'Project B', positionId: null, skillIds: ['skill-index'], managerId: null },
        { id: 'project-lead', name: '本项目负责人', status: 'enabled', projectName: 'Project A', positionId: null, skillIds: [], managerId: 'global-manager' },
        { id: 'project-candidate', name: '本项目索引员', status: 'enabled', projectName: 'Project A', positionId: null, skillIds: ['skill-index'], managerId: null },
        { id: 'global-manager', name: '关联全局上级', status: 'enabled', projectName: null, positionId: null, skillIds: ['skill-index'], managerId: null },
        { id: 'unrelated-global', name: '无关联全局人员', status: 'enabled', projectName: null, positionId: null, skillIds: ['skill-index'], managerId: null },
      ],
      cards: [{ id: 'card-cross', title: '跨项目卡片', projectName: 'Project A', responsibleAgentId: 'foreign-owner' }],
      organizationCatalog: catalog,
    });
    const temporary = result.recommendations.find((item) => item.kind === 'temporary-executor');

    expect(temporary.evidence.candidateAgentIds).toEqual(['project-candidate']);
    expect(temporary.evidence.card.responsibleAgentId).toBe('foreign-owner');
    expect(JSON.stringify(result)).toContain('关联全局上级');
    expect(JSON.stringify(result)).not.toContain('外部项目负责人');
    expect(JSON.stringify(result)).not.toContain('无关联全局人员');
  });

  it('returns a clarification when no scoped metadata name matches the goal', () => {
    const result = suggestOrganizationForTask({
      projectName: 'Project A', goal: '做一些工作并核对外链卡片',
      agents: [{ id: 'foreign-agent', name: '工作助手', status: 'enabled', projectName: 'Project B', positionId: null, skillIds: [], managerId: null }],
      cards: [
        { id: 'foreign-card', title: '其他项目工作', projectName: 'Project B', responsibleAgentId: 'foreign-agent' },
        { id: 'cross-project-owner-card', title: '外链卡片', projectName: 'Project A', responsibleAgentId: 'foreign-agent' },
      ],
      organizationCatalog: catalog,
    });

    expect(result).toMatchObject({ projectName: 'Project A', recommendations: [], needsClarification: [expect.any(String)] });
    expect(JSON.stringify(result)).not.toContain('Project B');
    expect(JSON.stringify(result)).not.toContain('foreign-agent');
  });

  it('renders the folded guidance panel with bounded inputs and no direct persistence control', () => {
    const markup = renderToStaticMarkup(React.createElement(OrganizationSuggestionsPanel, {
      agents: [], cards: [{ id: 'card-a', title: '项目A', projectName: 'Project A', responsibleAgentId: null }],
      organizationCatalog: catalog,
    }));

    expect(markup).toContain('组织配置建议（依据现有配置）');
    expect(markup).toContain('规则不代表AI语义理解、能力或权限判断');
    expect(markup).toContain('maxLength="500"');
    expect(markup).toContain('明确岗位需求（可选）');
    expect(markup).toContain('明确技能需求（可多选）');
    expect(markup).toContain('查看配置建议');
    expect(markup).toContain('先选择项目，再输入目标');
    expect(markup).not.toContain('保存配置');
  });
});
