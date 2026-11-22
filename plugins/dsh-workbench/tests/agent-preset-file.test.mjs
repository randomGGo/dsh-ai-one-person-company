import { describe, expect, it } from 'vitest';
import { agentDraftPreviewFromPresetFile, presetFileFromAgentDraft } from '../src/client/agent-preset-file.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const profile = { name: '软件执行者', description: '生成约定的软件成果', instructions: '按任务范围执行并报告证据', deliverables: '代码与验证文件', skills: ['编程', '缺失技能', '重名技能'] };
const text = JSON.stringify({ schemaVersion: 1, type: 'agent-preset', profile });

describe('Agent preset files and editable drafts', () => {
  it('previews a new CEO report with only unique local skills and no imported bindings', () => {
    const preview = agentDraftPreviewFromPresetFile(text, [{ name: profile.name }], [
      { id: 'coding', name: '编程' }, { id: 'a', name: '重名技能' }, { id: 'b', name: '重名技能' },
    ]);
    expect(preview.unresolvedSkills).toEqual(['缺失技能', '重名技能']);
    expect(preview.draft).toEqual({ name: '软件执行者（新建）', description: profile.description,
      managerId: DEFAULT_CEO_AGENT_ID, projectName: null, positionId: null, skillIds: ['coding'],
      deliverables: profile.deliverables, color: null, cardIds: [], archiveGrants: [], instructions: profile.instructions });
    expect(preview.profile).toEqual(profile);
  });

  it('exports editable content without live identity, permissions, paths or secrets and round trips it', () => {
    const draft = { ...profile, skillIds: ['coding'], id: 'live-agent', model: 'private-route',
      workspacePath: 'private-workspace', archiveGrants: ['private-archive'], cardIds: ['real-card'], credential: 'secret' };
    const exported = presetFileFromAgentDraft(draft, [{ id: 'coding', name: '编程' }]);
    expect(JSON.parse(exported)).toEqual({ schemaVersion: 1, type: 'agent-preset', profile: { ...profile, skills: ['编程'] } });
    expect(agentDraftPreviewFromPresetFile(exported, [], [{ id: 'local-coding', name: '编程' }]).draft.skillIds).toEqual(['local-coding']);
  });

  it('rejects malformed packages, unavailable exported skills and too many matched skills', () => {
    expect(() => agentDraftPreviewFromPresetFile('{bad', [])).toThrow('配置包格式无效');
    expect(() => agentDraftPreviewFromPresetFile(JSON.stringify({ schemaVersion: 1, type: 'agent-preset', profile: { ...profile, archiveGrants: [] } }), [])).toThrow('配置包格式无效');
    expect(() => presetFileFromAgentDraft({ ...profile, skillIds: ['unknown'] })).toThrow('不可用技能');
    const skills = Array.from({ length: 13 }, (_, i) => ({ id: `skill-${i}`, name: `技能${i}` }));
    const many = JSON.stringify({ schemaVersion: 1, type: 'agent-preset', profile: { ...profile, skills: skills.map((s) => s.name) } });
    expect(() => agentDraftPreviewFromPresetFile(many, [], skills)).toThrow('超过 12 项');
  });
});
