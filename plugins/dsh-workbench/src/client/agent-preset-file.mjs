import { resolveAgentPresetSkills } from '../shared/agent-preset-skills.mjs';
import { agentPresetFromProfile, parseAgentPresetPackage } from '../shared/agent-preset.mjs';
import { agentCreationDraft } from './agent-management.mjs';

const presetImportHints = new Map([
  ['Package must contain valid JSON.', '文件内容不是有效的 JSON，请重新导出配置包后再试。'],
  ['Package must be valid JSON no larger than 64 KiB.', '请选择不超过 64 KiB 的 JSON 配置包。'],
  ['Package must be no larger than 64 KiB when serialized.', '配置包过大，请精简内容至 64 KiB 以内。'],
  ['Unsupported schema version.', '目前仅支持 v1 配置包，请使用兼容版本重新导出。'],
  ['Name must be 1 to 80 characters.', '请填写成员名称，长度为 1 至 80 个字符。'],
  ['Description must be at most 600 characters.', '请提供职责说明，最多 600 个字符；没有内容可留空。'],
  ['Instructions must be at most 20000 characters.', '请提供工作指令，最多 20000 个字符；没有内容可留空。'],
  ['Deliverables must be at most 2000 characters.', '请提供交付要求，最多 2000 个字符；没有内容可留空。'],
  ['Skill names must be unique.', '技能名称重复，请去重后重新导出。'],
]);
function presetImportError(errors) {
  // Only translate a single known validation failure; retain the strict package
  // boundary for mixed, unsupported-field or unknown errors. Never echo file text.
  const hint = errors?.length === 1 ? presetImportHints.get(errors[0]) : null;
  return `配置包格式无效：${hint || '仅支持 64 KiB 内的 v1 Agent JSON 配置包，不接受身份、模型或权限字段。'}`;
}

export function agentPresetProfileFromFile(text) {
  const result = parseAgentPresetPackage(text);
  if (!result.valid) throw new Error(presetImportError(result.errors));
  return result.preset.profile;
}

export function agentDraftPreviewFromPresetFile(text, agents, skills = [], options) {
  const profile = agentPresetProfileFromFile(text);
  const { skillIds, unresolvedSkills, requiresSkillSelection } = resolveAgentPresetSkills(profile.skills, skills, options);
  return {
    profile,
    unresolvedSkills,
    requiresSkillSelection,
    draft: { ...agentCreationDraft(profile, agents), instructions: profile.instructions,
      deliverables: profile.deliverables, skillIds },
  };
}

export function presetFileFromAgentDraft(draft, skills = []) {
  const names = (draft.skillIds ?? []).map((id) => {
    const matches = skills.filter((skill) => skill.id === id);
    if (matches.length !== 1) throw new Error('存在不可用技能，请先核对技能配置后再导出。');
    return matches[0].name;
  });
  const result = agentPresetFromProfile(draft, names);
  if (!result.valid) throw new Error('当前草稿无法导出，请核对名称、字段长度和技能名称；配置包最多 64 KiB。');
  return JSON.stringify(result.preset);
}
