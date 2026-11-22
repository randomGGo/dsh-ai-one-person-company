import http from 'node:http';
import { AGENT_ASSISTANT_RULES, AGENT_PRESETS, AGENT_PROFILE_SCHEMA } from '../../shared/agent-assistant.mjs';

function requestLocalJson(url, body, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const request = http.request(url, {
      method: 'POST', agent: new http.Agent({ keepAlive: false }), timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
    }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400) { response.resume(); reject(new Error('assistant-local-model-redirect-rejected')); return; }
      const chunks = []; let size = 0;
      response.on('data', (chunk) => { size += chunk.length; if (size > 1024 * 1024) { request.destroy(new Error('assistant-local-model-response-too-large')); return; } chunks.push(chunk); });
      response.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (response.statusCode < 200 || response.statusCode >= 300) throw new Error('assistant-local-model-request-failed');
          resolve(result);
        } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('assistant-local-model-timeout')));
    request.on('error', reject);
    request.end(payload);
  });
}

export function createOllamaLocalAdapter({ endpoint, modelId, requestJson = requestLocalJson }) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port.length === 0 || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('assistant-local-model-endpoint-must-be-root-loopback-http');
  }
  if (!modelId || /cloud|:latest-cloud/i.test(modelId) || /[\s/]/.test(modelId)) throw new Error('assistant-local-model-id-required');
  return {
    id: `ollama-local:${modelId}`,
    async generate({ prompt, context, rules = AGENT_ASSISTANT_RULES, presets = AGENT_PRESETS, schema = AGENT_PROFILE_SCHEMA }) {
      const model = await requestJson(new URL('/api/show', url), { model: modelId });
      if (model.remote_model || model.remote_host || /cloud/i.test(modelId)) throw new Error('assistant-remote-model-rejected');
      const response = await requestJson(new URL('/api/chat', url), {
        model: modelId, stream: false, format: schema,
        messages: [
          { role: 'system', content: `${rules} Presets: ${JSON.stringify(presets)}` },
          { role: 'user', content: JSON.stringify({ request: prompt, authorizedContext: context }) },
        ],
      }, 30_000);
      return JSON.parse(response.message?.content ?? 'null');
    },
  };
}

export function createConfiguredLocalAssistant({ env = process.env, requestJson = requestLocalJson } = {}) {
  if (env.DSH_WORKBENCH_MODEL_PROVIDER !== 'ollama-local' || !env.DSH_WORKBENCH_MODEL_ID || !env.DSH_WORKBENCH_MODEL_ENDPOINT) return null;
  return createOllamaLocalAdapter({ endpoint: env.DSH_WORKBENCH_MODEL_ENDPOINT, modelId: env.DSH_WORKBENCH_MODEL_ID, requestJson });
}
