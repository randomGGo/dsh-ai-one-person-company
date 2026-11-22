import { randomUUID, createHash } from 'node:crypto';
import { AGENT_ASSISTANT_RULES, AGENT_PRESETS, AGENT_PROFILE_SCHEMA } from '../shared/agent-assistant.mjs';

const taskContext = (store, scope) => {
  if (scope?.kind === 'none') return { kind: 'none', projectName: null };
  if (scope?.kind === 'card') {
    const card = store.db.prepare('SELECT id,title,project_name,responsible_agent_id FROM workbench_cards WHERE id=? AND deleted_at IS NULL').get(scope.cardId);
    if (!card) throw new Error('assistant-scope-not-found');
    const owner = card.responsible_agent_id ? store.db.prepare('SELECT name,description FROM agents WHERE id=? AND status=\'enabled\'').get(card.responsible_agent_id) : null;
    return {
      kind: 'card', projectName: card.project_name ?? null,
      card: { id: card.id, title: card.title, projectName: card.project_name ?? null },
      currentAgent: owner ? { name: owner.name, description: owner.description ?? '' } : null,
    };
  }
  if (scope?.kind === 'project' && typeof scope.projectName === 'string' && scope.projectName.trim()) {
    const projectName = scope.projectName.trim();
    const cards = store.db.prepare('SELECT id,title FROM workbench_cards WHERE project_name=? AND deleted_at IS NULL ORDER BY id LIMIT 30').all(projectName);
    if (!cards.length) throw new Error('assistant-scope-not-found');
    const agents = store.db.prepare('SELECT name,description FROM agents WHERE status=\'enabled\' AND (project_name IS NULL OR project_name=?) ORDER BY name LIMIT 40').all(projectName);
    return { kind: 'project', projectName, cards: cards.map((card) => ({ id: card.id, title: card.title })), agents: agents.map((agent) => ({ name: agent.name, description: agent.description ?? '' })) };
  }
  throw new Error('assistant-scope-invalid');
};

function validateProfile(value, projectName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('assistant-profile-invalid');
  if (Object.keys(value).some((key) => !['name', 'description', 'deliverables', 'instructions'].includes(key))) throw new Error('assistant-profile-invalid');
  const result = {};
  for (const field of ['name', 'description', 'deliverables', 'instructions']) {
    const maxLength = { name: 80, description: 600, deliverables: 2000, instructions: 20000 }[field];
    if (typeof value[field] !== 'string' || !value[field].trim() || value[field].length > maxLength) {
      throw new Error('assistant-profile-invalid');
    }
    result[field] = value[field].trim();
  }
  return { ...result, managerId: null, projectName, color: null, cardIds: [], archiveGrants: [] };
}

export function createSyntheticAssistantAdapter() {
  return {
    id: 'synthetic-preview-model-v1',
    async generate({ prompt, context }) {
      const lower = prompt.toLocaleLowerCase();
      const preset = /资料|档案|整理|归档/.test(prompt) ? AGENT_PRESETS[1]
        : /项目|进度|协调/.test(prompt) ? AGENT_PRESETS[0] : AGENT_PRESETS[2];
      const projectName = context.projectName;
      const cardTitle = context.card?.title;
      return {
        name: preset.label === '资料整理' ? '资料整理助手' : preset.label === '项目协调' ? '项目协调助手' : '卡片执行助手',
        description: `${projectName ? `服务于${projectName}；` : ''}${cardTitle ? `围绕“${cardTitle}”；` : ''}根据用户给定范围${lower.includes('来源') ? '核对资料来源并' : ''}整理任务、记录待确认事项并提交可复核结果。`,
        deliverables: preset.deliverables,
        instructions: `只处理用户明确授权的${projectName ? `“${projectName}”项目` : '所选卡片'}范围；遇到范围外资料或操作需求时先列为待授权，不搜索或读取其他项目。`,
      };
    },
  };
}

export function createAgentAssistant({ store, modelAdapter = null, syntheticAdapter = createSyntheticAssistantAdapter() }) {
  const tasks = new Map();
  const requests = new Map();
  return {
    modelId: modelAdapter?.id ?? null,
    syntheticModelId: syntheticAdapter.id,
    modelInfo: () => ({ syntheticModelId: syntheticAdapter.id, localModelAvailable: Boolean(modelAdapter), localModelId: modelAdapter?.id ?? null }),
    createTask({ scope }) {
      const context = taskContext(store, scope);
      const taskId = randomUUID();
      if (tasks.size >= 200) for (const [oldId, task] of tasks) if (task.expiresAt < Date.now()) tasks.delete(oldId);
      if (tasks.size >= 200) throw new Error('assistant-task-limit-reached');
      tasks.set(taskId, { context, scope: { ...scope }, expiresAt: Date.now() + 20 * 60_000 });
      return { taskId, scope: { kind: context.kind, projectName: context.projectName ?? null, cardId: context.card?.id ?? null } };
    },
    async generate({ taskId, prompt, requestId, mode }) {
      const task = tasks.get(taskId);
      if (typeof taskId !== 'string' || !task || task.expiresAt < Date.now()) { tasks.delete(taskId); throw new Error('assistant-task-not-authorized'); }
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 1200) throw new Error('assistant-prompt-invalid');
      if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 100) throw new Error('assistant-request-id-required');
      const adapter = mode === 'synthetic' ? syntheticAdapter : mode === 'local-model' ? modelAdapter : null;
      if (!adapter) throw new Error(mode === 'local-model' ? 'assistant-model-unconfigured' : 'assistant-generation-mode-required');
      const currentContext = taskContext(store, task.scope);
      if (JSON.stringify(currentContext) !== JSON.stringify(task.context)) throw new Error('assistant-task-scope-changed');
      const signature = createHash('sha256').update(JSON.stringify([taskId, prompt, mode, currentContext])).digest('hex');
      const key = `${taskId}:${requestId}`;
      const prior = requests.get(key);
      if (prior) {
        if (prior.signature !== signature) throw new Error('assistant-request-id-conflict');
        return prior.promise;
      }
      if (requests.size >= 500) for (const [oldKey, item] of requests) if (item.expiresAt < Date.now()) requests.delete(oldKey);
      if (requests.size >= 500) throw new Error('assistant-request-limit-reached');
      const promise = Promise.resolve().then(async () => {
        const profile = validateProfile(await adapter.generate({ prompt: prompt.trim(), context: currentContext, rules: AGENT_ASSISTANT_RULES, presets: AGENT_PRESETS, schema: AGENT_PROFILE_SCHEMA }), currentContext.projectName ?? null);
        if (JSON.stringify(taskContext(store, task.scope)) !== JSON.stringify(currentContext)) throw new Error('assistant-task-scope-changed');
        return { profile, modelId: adapter.id, context: currentContext, pendingAuthorization: [], createMode: 'draft-only' };
      });
      requests.set(key, { signature, promise, expiresAt: Date.now() + 20 * 60_000 });
      try { return await promise; } catch (error) { requests.delete(key); throw error; }
    },
  };
}
