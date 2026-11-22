export const BUILTIN_ASSISTANT_IDENTITY = Object.freeze({
  id: 'dsh-workbench-agent-creation-assistant-v1',
  name: 'Agent 创建助手',
  role: '按用户明确选择的项目或卡片范围，拟定可编辑 Agent 配置草稿。',
});

export const AGENT_PRESETS = Object.freeze([
  { id: 'project-coordinator', label: '项目协调', deliverables: '项目进度摘要、待办和阻塞说明' },
  { id: 'research-organizer', label: '资料整理', deliverables: '来源清单、资料完整性检查和整理建议' },
  { id: 'card-specialist', label: '卡片执行', deliverables: '针对所选业务卡的检查清单和阶段结果' },
]);

export const AGENT_ASSISTANT_RULES = 'Use the supplied fixed role presets. Return only a profile matching the schema. Propose no archive grants, card assignments, manager, or permissions. Do not claim to have read data outside the supplied authorized context. Ask for authorization for anything outside that context.';

export const AGENT_PROFILE_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false,
  required: ['name', 'description', 'deliverables', 'instructions'],
  properties: {
    name: { type: 'string' }, description: { type: 'string' },
    deliverables: { type: 'string' }, instructions: { type: 'string' },
  },
});
