import { MODEL_TRIAL_PROMPT, MODEL_TRIAL_PROMPT_ID } from '../shared/model-trial.mjs';
import { SYNTHETIC_OFFLINE_CONTRACT, SYNTHETIC_OFFLINE_REPLY, SYNTHETIC_OFFLINE_PROVIDER_ID, SYNTHETIC_OFFLINE_CONTRACT_ID, validateSyntheticOfflineInput } from '../shared/synthetic-offline-trial.mjs';

const EXPECTED_REQUEST = Object.freeze({
  providerId: SYNTHETIC_OFFLINE_PROVIDER_ID,
  contractId: SYNTHETIC_OFFLINE_CONTRACT_ID,
  promptId: MODEL_TRIAL_PROMPT_ID,
  prompt: MODEL_TRIAL_PROMPT,
  syntheticOnly: true,
  realSend: false,
  requestCount: 1,
});

async function inProcessFakeTransport(request) {
  if (Reflect.ownKeys(request).length !== Object.keys(EXPECTED_REQUEST).length
    || Object.keys(EXPECTED_REQUEST).some((key) => request[key] !== EXPECTED_REQUEST[key])) throw new Error('synthetic-offline-request-rejected');
  return { status: 'simulated' };
}

export class SyntheticOfflineTrialService {
  constructor({ transport = inProcessFakeTransport, now = () => new Date() } = {}) {
    if (typeof transport !== 'function') throw new Error('synthetic-offline-transport-invalid');
    this.transport = transport;
    this.now = now;
    this.sequence = 0;
    this.latestReceipt = null;
    this.closed = false;
  }

  getCurrent() {
    this.#assertOpen();
    return { contract: { ...SYNTHETIC_OFFLINE_CONTRACT }, latestReceipt: this.latestReceipt ? structuredClone(this.latestReceipt) : null };
  }

  async run(input) {
    this.#assertOpen();
    validateSyntheticOfflineInput(input);
    this.latestReceipt = null;
    let validResponse = false;
    try {
      const response = await this.transport({ ...EXPECTED_REQUEST });
      validResponse = Boolean(response && response.status === 'simulated');
    } catch {
      throw new Error('synthetic-offline-transport-failed');
    }
    this.#assertOpen();
    if (!validResponse) throw new Error('synthetic-offline-transport-invalid');
    const createdAt = this.now().toISOString();
    this.latestReceipt = {
      id: `synthetic-offline-${++this.sequence}`,
      mode: 'synthetic_offline',
      providerId: SYNTHETIC_OFFLINE_PROVIDER_ID,
      contractId: SYNTHETIC_OFFLINE_CONTRACT_ID,
      promptId: MODEL_TRIAL_PROMPT_ID,
      status: 'simulated',
      simulatedRequestCount: 1,
      actualRequestCount: 0,
      realServiceContacted: false,
      summary: SYNTHETIC_OFFLINE_REPLY,
      contract: { ...SYNTHETIC_OFFLINE_CONTRACT },
      createdAt,
    };
    return this.getCurrent();
  }

  close() {
    if (this.closed) return;
    this.latestReceipt = null;
    this.closed = true;
  }

  #assertOpen() {
    if (this.closed) throw new Error('synthetic-offline-session-expired');
  }
}
