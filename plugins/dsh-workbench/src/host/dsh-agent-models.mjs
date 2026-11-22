const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 240;

function normalizeSelection(value) {
  if (value === null) return null;
  if (!value || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
    || Reflect.ownKeys(value).some((key) => !['provider', 'model'].includes(key))
    || !validId(value.provider) || !validId(value.model)) throw new Error('invalid-agent-model-selection');
  return { provider: value.provider, model: value.model };
}

function selectionKey(value) {
  return value ? JSON.stringify([value.provider, value.model]) : null;
}

function sanitizeCatalog(raw) {
  if (!raw || !Array.isArray(raw.groups)) throw new Error('dsh-model-catalog-invalid');
  const groups = raw.groups.flatMap((group) => {
    if (!group || !validId(group.id) || typeof group.name !== 'string' || !Array.isArray(group.models)) return [];
    const models = group.models.flatMap((model) => validId(model?.id) && typeof model.name === 'string'
      ? [{ id: model.id, name: model.name }] : []);
    return models.length ? [{ id: group.id, name: group.name, models }] : [];
  });
  const requestedDefault = raw.default && validId(raw.default.provider) && validId(raw.default.model)
    ? { provider: raw.default.provider, model: raw.default.model }
    : null;
  return { available: true, default: requestedDefault, groups };
}

export function createDshAgentModels({ store, getModelCatalog }) {
  if (!store?.db || typeof getModelCatalog !== 'function') throw new Error('dsh-agent-models-dependencies-invalid');

  const readCatalog = async () => {
    try {
      return sanitizeCatalog(await getModelCatalog());
    } catch {
      return { available: false, default: null, groups: [], error: 'DSH 模型目录暂不可用，请检查 DSH 模型设置。' };
    }
  };

  const getSelection = (agentId) => {
    const row = store.db.prepare('SELECT provider_id AS provider, model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(agentId);
    return row ? { provider: row.provider, model: row.model } : null;
  };

  const validateExecutionModelSelection = async (modelSelection) => {
    if (!modelSelection || Array.isArray(modelSelection) || Object.getPrototypeOf(modelSelection) !== Object.prototype
      || Reflect.ownKeys(modelSelection).some((key) => !['source', 'selection'].includes(key))) {
      throw new Error('invalid-execution-model-selection');
    }
    if (modelSelection.source === 'dsh-default' && modelSelection.selection === null) return { source: 'dsh-default', selection: null };
    if (modelSelection.source !== 'agent') throw new Error('invalid-execution-model-selection');
    const selection = normalizeSelection(modelSelection.selection);
    if (!selection) throw new Error('invalid-execution-model-selection');
    const catalog = await readCatalog();
    if (!catalog.available) throw new Error('dsh-model-catalog-unavailable');
    if (!catalog.groups.some((group) => group.id === selection.provider
      && group.models.some((model) => model.id === selection.model))) throw new Error('dsh-model-selection-unavailable');
    return { source: 'agent', selection };
  };

  const resolveExecutionModel = async (_agentId, frozenSelection) => {
    if (frozenSelection !== undefined) return validateExecutionModelSelection(frozenSelection);
    const selection = getSelection(_agentId);
    return validateExecutionModelSelection(selection
      ? { source: 'agent', selection }
      : { source: 'dsh-default', selection: null });
  };

  const listDshAgentModels = () => readCatalog();

  const getDshAgentModel = (agentId) => {
    if (!validId(agentId)) throw new Error('invalid-agent-id');
    return { agentId, selection: getSelection(agentId) };
  };

  const setDshAgentModel = async (input) => {
    if (!input || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype
      || Reflect.ownKeys(input).some((key) => !['agentId', 'expectedSelection', 'selection'].includes(key))
      || !validId(input.agentId)) throw new Error('invalid-agent-model-selection');
    const expectedSelection = normalizeSelection(input.expectedSelection);
    const selection = normalizeSelection(input.selection);
    const agent = store.db.prepare("SELECT id FROM agents WHERE id=? AND status='enabled'").get(input.agentId);
    if (!agent) throw new Error('agent-unavailable');

    if (selection) {
      const catalog = await readCatalog();
      if (!catalog.available) throw new Error('dsh-model-catalog-unavailable');
      if (!catalog.groups.some((group) => group.id === selection.provider
        && group.models.some((model) => model.id === selection.model))) throw new Error('dsh-model-selection-unavailable');
    }

    return store.transaction(() => {
      if (!store.db.prepare("SELECT 1 FROM agents WHERE id=? AND status='enabled'").get(input.agentId)) throw new Error('agent-unavailable');
      const current = getSelection(input.agentId);
      if (selectionKey(current) !== selectionKey(expectedSelection)) throw new Error('agent-model-selection-conflict');
      if (!selection) {
        store.db.prepare('DELETE FROM workbench_agent_model_selections WHERE agent_id=?').run(input.agentId);
      } else {
        store.db.prepare(`INSERT INTO workbench_agent_model_selections(agent_id,provider_id,model_id,updated_at)
          VALUES(?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET provider_id=excluded.provider_id,
          model_id=excluded.model_id,updated_at=excluded.updated_at`)
          .run(input.agentId, selection.provider, selection.model, new Date().toISOString());
      }
      return { agentId: input.agentId, selection: getSelection(input.agentId) };
    });
  };

  return { listDshAgentModels, getDshAgentModel, setDshAgentModel, resolveExecutionModel, validateExecutionModelSelection };
}
