export const MODEL_TRIAL_PROMPT_ID = 'synthetic-trial-v1';
export const MODEL_TRIAL_PROMPT = '请仅根据这组纯合成数据，用一句话总结：虚构测试账号在测试周期内有 12 次互动，其中 5 次为评论、7 次为点赞。只复述这些合成数字，不调用工具、不访问外部来源、不执行写入。';
export const MODEL_TRIAL_ROUTE_ASSURANCE = 'fixed-synthetic-text-no-tools-v1';
export const MODEL_TRIAL_CALL_CONTROLS = Object.freeze({ temperature: 0, maxTokens: 64 });

export function modelTrialCallConfig(providerId, modelId) {
  return Object.freeze({ provider: providerId, model: modelId, ...MODEL_TRIAL_CALL_CONTROLS });
}

export function modelTrialRequestPayload(providerId, modelId, config = modelTrialCallConfig(providerId, modelId)) {
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || (Object.getPrototypeOf(config) !== Object.prototype && Object.getPrototypeOf(config) !== null)
    || config.provider !== providerId || config.model !== modelId) throw new Error('invalid-model-trial-materialized-config');
  const snapshot = {};
  for (const key of Reflect.ownKeys(config)) {
    if (typeof key !== 'string' || !['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens'].includes(key)) {
      throw new Error('invalid-model-trial-materialized-config');
    }
    const descriptor = Object.getOwnPropertyDescriptor(config, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-model-trial-materialized-config');
    const value = descriptor.value;
    if (key === 'provider' || key === 'model') {
      if (typeof value !== 'string' || !value) throw new Error('invalid-model-trial-materialized-config');
    } else if (key === 'reasoningEffort') {
      if (typeof value !== 'string') throw new Error('invalid-model-trial-materialized-config');
    } else if (key === 'temperature') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('invalid-model-trial-materialized-config');
    } else if (key === 'maxTokens') {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('invalid-model-trial-materialized-config');
    }
    snapshot[key] = value;
  }
  const frozenConfig = Object.freeze(snapshot);
  const messages = Object.freeze([Object.freeze({
    role: 'user', content: Object.freeze([Object.freeze({ type: 'text', text: MODEL_TRIAL_PROMPT })]),
  })]);
  return Object.freeze({ routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE, config: frozenConfig, messages, tools: Object.freeze([]), requestCount: 1 });
}
export const MODEL_TRIAL_BLOCKERS = [
  { code: 'approval_missing', label: '尚无本次明确批准。' },
  { code: 'cost_guard_unverified', label: '当前请求没有可核对的可信费率政策和完整计费上界。' },
];

export function prepareModelTrial(input) {
  const fields = ['providerId', 'modelId', 'currency', 'amountCeiling', 'billingBasis'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !fields.includes(key))) {
    throw new Error('invalid-model-trial-input');
  }
  const { providerId, modelId, currency, amountCeiling, billingBasis } = input;
  if (typeof providerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(providerId)) throw new Error('invalid-model-trial-provider-id');
  if (typeof modelId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,159}$/.test(modelId)) throw new Error('invalid-model-trial-model-id');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new Error('invalid-model-trial-currency');
  if (typeof amountCeiling !== 'string' || !/^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/.test(amountCeiling)) throw new Error('invalid-model-trial-amount-ceiling');
  if (typeof billingBasis !== 'string' || !billingBasis.trim() || billingBasis.trim().length > 400) throw new Error('invalid-model-trial-billing-basis');
  const decimal = amountCeiling.includes('.') ? amountCeiling.replace(/0+$/, '').replace(/\.$/, '') : amountCeiling;
  return { providerId, modelId, currency, amountCeiling: decimal, billingBasis: billingBasis.trim() };
}

export function modelTrialSignature(input) {
  const payload = modelTrialRequestPayload(input.providerId, input.modelId);
  return JSON.stringify({
    ...input,
    promptId: MODEL_TRIAL_PROMPT_ID,
    prompt: MODEL_TRIAL_PROMPT,
    requestCount: 1,
    request: payload,
  });
}

export function createBlockedModelTrial(input, { id, createdAt }) {
  const params = prepareModelTrial(input);
  return {
    id,
    ...params,
    promptId: MODEL_TRIAL_PROMPT_ID,
    prompt: MODEL_TRIAL_PROMPT,
    requestCount: 1,
    requestPayload: modelTrialRequestPayload(params.providerId, params.modelId),
    config: modelTrialCallConfig(params.providerId, params.modelId),
    billingBasisStatus: 'unverified',
    status: 'preflight_blocked',
    blockers: MODEL_TRIAL_BLOCKERS.map(({ code, label }) => ({ code, label })),
    requestSent: false,
    createdAt,
  };
}
