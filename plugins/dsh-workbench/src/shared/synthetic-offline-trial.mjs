import { MODEL_TRIAL_PROMPT_ID } from './model-trial.mjs';

export const SYNTHETIC_OFFLINE_PROVIDER_ID = 'synthetic-offline-provider-v1';
export const SYNTHETIC_OFFLINE_CONTRACT_ID = 'synthetic-offline-contract-v1';
export const SYNTHETIC_OFFLINE_CONTRACT = Object.freeze({
  providerId: SYNTHETIC_OFFLINE_PROVIDER_ID,
  contractId: SYNTHETIC_OFFLINE_CONTRACT_ID,
  supplier: '合成演练供应方（虚构）',
  chargePolicy: '仅在内存中模拟一次；本演练没有真实计费。正式服务价格未知，不代表免费。',
  retentionPolicy: '合成供应方不保留请求或响应正文；插件仅在当前 Host 进程保留最新白名单回执，Host 重启后清除。',
});

export const SYNTHETIC_OFFLINE_REPLY = '合成响应示例：虚构测试账号有 12 次互动，其中 5 次评论、7 次点赞。';

export function validateSyntheticOfflineInput(input) {
  const fields = ['providerId', 'contractId', 'promptId', 'contractReviewed', 'realSend'];
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid-synthetic-offline-input');
  const keys = Reflect.ownKeys(input);
  if (keys.length !== fields.length || keys.some((key) => typeof key !== 'string' || !fields.includes(key))) throw new Error('invalid-synthetic-offline-input');
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-synthetic-offline-input');
  }
  if (input.realSend !== false) throw new Error('synthetic-offline-real-send-forbidden');
  if (input.providerId !== SYNTHETIC_OFFLINE_PROVIDER_ID || input.contractId !== SYNTHETIC_OFFLINE_CONTRACT_ID
    || input.promptId !== MODEL_TRIAL_PROMPT_ID) throw new Error('synthetic-offline-contract-mismatch');
  if (input.contractReviewed !== true) throw new Error('synthetic-offline-contract-review-required');
}

export function buildSyntheticOfflineInput() {
  return {
    providerId: SYNTHETIC_OFFLINE_PROVIDER_ID,
    contractId: SYNTHETIC_OFFLINE_CONTRACT_ID,
    promptId: MODEL_TRIAL_PROMPT_ID,
    contractReviewed: true,
    realSend: false,
  };
}
