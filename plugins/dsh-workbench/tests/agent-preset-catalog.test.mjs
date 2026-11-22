import { describe, expect, it } from 'vitest';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';
import { validateAgentPreset } from '../src/shared/agent-preset.mjs';
import { agentDraftPreviewFromPresetFile, presetFileFromAgentDraft } from '../src/client/agent-preset-file.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

describe('built-in Agent template packages', () => {
  it('has stable unique keys and valid portable v1 profiles, not runtime installations', () => {
    expect(BUILTIN_AGENT_PRESETS).toHaveLength(4);
    expect(new Set(BUILTIN_AGENT_PRESETS.map((item) => item.key)).size).toBe(4);
    for (const { preset } of BUILTIN_AGENT_PRESETS) {
      expect(validateAgentPreset(preset)).toEqual({ valid: true, preset });
      expect(preset.profile.instructions).toContain('输入：');
      expect(preset.profile.instructions).toContain('完成标准：');
      expect(preset.profile.instructions).toContain('边界：');
    }
  });

  it('reuses import and export without carrying identity, bindings or granting access', () => {
    for (const { preset } of BUILTIN_AGENT_PRESETS) {
      const original = JSON.stringify(preset);
      const { draft, profile, unresolvedSkills } = agentDraftPreviewFromPresetFile(original, []);
      expect(profile).toEqual(preset.profile);
      expect(unresolvedSkills).toEqual([]);
      expect(draft).toEqual({ name: profile.name, description: profile.description,
        managerId: DEFAULT_CEO_AGENT_ID, projectName: null, positionId: null, skillIds: [],
        deliverables: profile.deliverables, color: null, cardIds: [], archiveGrants: [], instructions: profile.instructions });
      expect(JSON.parse(presetFileFromAgentDraft(draft))).toEqual(preset);
      draft.name = '用户修改的名称';
      draft.skillIds.push('local-only');
      expect(JSON.stringify(preset)).toBe(original);
      expect(agentDraftPreviewFromPresetFile(original, []).draft.name).toBe(profile.name);
    }
  });

  it('rechecks local skill dependencies and duplicate names on each preview', () => {
    const source = { ...BUILTIN_AGENT_PRESETS[0].preset, profile: {
      ...BUILTIN_AGENT_PRESETS[0].preset.profile, skills: ['唯一', '缺失', '重名'],
    } };
    const skills = [{ id: 'one', name: '唯一' }, { id: 'a', name: '重名' }, { id: 'b', name: '重名' }];
    const first = agentDraftPreviewFromPresetFile(JSON.stringify(source), [], skills);
    expect(first.draft.skillIds).toEqual(['one']);
    expect(first.unresolvedSkills).toEqual(['缺失', '重名']);
    const next = agentDraftPreviewFromPresetFile(JSON.stringify(source), [{ name: source.profile.name }], []);
    expect(next.draft.skillIds).toEqual([]);
    expect(next.unresolvedSkills).toEqual(source.profile.skills);
    expect(next.draft.name).toContain('（新建）');
  });
});
