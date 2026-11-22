import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { normalizeLocalTextUsage } from '../shared/task-telemetry.mjs';

export const LOCAL_TEXT_RUNNER_ID = 'preview-local-text-v1';
export const LOCAL_TEXT_EXECUTION_SCOPE = Object.freeze({
  tools: Object.freeze(['other']),
  directories: Object.freeze(['local-text-model']),
  domains: Object.freeze([]),
  sideEffects: Object.freeze(['read_only']),
  terminalCommands: Object.freeze([]),
});

const MAX_TEXT_LENGTH = 2000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const EMPTY_INSTRUCTIONS_HASH = createHash('sha256').update('', 'utf8').digest('hex');
const tableSql = `CREATE TABLE IF NOT EXISTS preview_local_text_runs (
  handoff_id TEXT PRIMARY KEY,
  permission_request_id TEXT NOT NULL UNIQUE,
  authorization_ref TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  reviewed_text TEXT NOT NULL,
  reviewed_instructions_hash TEXT NOT NULL DEFAULT '${EMPTY_INSTRUCTIONS_HASH}',
  endpoint TEXT NOT NULL,
  model_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  request_id TEXT UNIQUE,
  session_id TEXT UNIQUE,
  status TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS preview_local_text_agent_models (
  agent_id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT`;

function validModelId(value) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 200 && !/[\u0000-\u0020]/u.test(value);
}

function requestLocalJson(url, body, token, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const headers = { 'Content-Type': 'application/json', 'Content-Length': payload.length };
    if (token) headers.Authorization = `Bearer ${token}`;
    const request = http.request(url, {
      method: 'POST', agent: new http.Agent({ keepAlive: false }), timeout: timeoutMs, headers,
    }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.resume(); reject(new Error('local-text-model-redirect-rejected')); return;
      }
      const chunks = []; let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) { request.destroy(new Error('local-text-model-response-too-large')); return; }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (response.statusCode < 200 || response.statusCode >= 300) throw new Error('local-text-model-request-failed');
          resolve(result);
        } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('local-text-model-timeout')));
    request.on('error', reject);
    request.end(payload);
  });
}

function localConfig(env) {
  if (env.DSH_WORKBENCH_EXECUTION_PROVIDER !== 'openai-compatible-local' || !env.DSH_WORKBENCH_EXECUTION_ENDPOINT) return null;
  let endpoint;
  try { endpoint = new URL(env.DSH_WORKBENCH_EXECUTION_ENDPOINT); } catch { throw new Error('local-text-model-endpoint-invalid'); }
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !['', '/v1', '/v1/'].includes(endpoint.pathname)) throw new Error('local-text-model-endpoint-must-be-loopback-openai-compatible');
  const modelId = env.DSH_WORKBENCH_EXECUTION_MODEL_ID || null;
  if (modelId !== null && !validModelId(modelId)) throw new Error('local-text-model-id-invalid');
  let modelIds = [];
  if (env.DSH_WORKBENCH_EXECUTION_ALLOWED_MODEL_IDS) {
    let parsed;
    try { parsed = JSON.parse(env.DSH_WORKBENCH_EXECUTION_ALLOWED_MODEL_IDS); } catch { throw new Error('local-text-model-allowlist-invalid'); }
    if (!Array.isArray(parsed) || parsed.length > 100 || parsed.some((item) => !validModelId(item))) throw new Error('local-text-model-allowlist-invalid');
    modelIds = [...new Set(parsed)];
  }
  if (modelId && !modelIds.includes(modelId)) modelIds.push(modelId);
  return {
    endpoint: new URL('/v1/chat/completions', endpoint).toString(),
    baseEndpoint: endpoint.origin + (endpoint.pathname.replace(/\/$/, '') || ''),
    modelId,
    modelIds,
    token: typeof env.DSH_WORKBENCH_EXECUTION_TOKEN === 'string' ? env.DSH_WORKBENCH_EXECUTION_TOKEN : '',
  };
}

function rowFor(db, handoffId) {
  const row = db.prepare('SELECT * FROM preview_local_text_runs WHERE handoff_id=?').get(handoffId);
  if (!row) throw new Error('local-text-run-not-found');
  return row;
}

function snapshotHash(snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex');
}

function instructionsHash(instructions) {
  return createHash('sha256').update(instructions, 'utf8').digest('hex');
}

function requireReviewedText(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) throw new Error('local-text-reviewed-task-required');
  return value;
}

function responseText(value) {
  const text = value?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT_LENGTH) throw new Error('local-text-model-response-invalid');
  return text.trim();
}

function isLocalTextScope(scope, handoffId) {
  return scope?.handoffId === handoffId
    && JSON.stringify(scope.tools) === JSON.stringify(LOCAL_TEXT_EXECUTION_SCOPE.tools)
    && JSON.stringify(scope.directories) === JSON.stringify(LOCAL_TEXT_EXECUTION_SCOPE.directories)
    && JSON.stringify(scope.domains) === JSON.stringify(LOCAL_TEXT_EXECUTION_SCOPE.domains)
    && JSON.stringify(scope.sideEffects) === JSON.stringify(LOCAL_TEXT_EXECUTION_SCOPE.sideEffects)
    && JSON.stringify(scope.terminalCommands) === JSON.stringify(LOCAL_TEXT_EXECUTION_SCOPE.terminalCommands);
}

function isSnapshotCurrent(store, handoff) {
  const card = store.getCard(handoff.cardId);
  const agent = store.getEnabledAgent(handoff.agentId);
  return Boolean(card && agent && agent.status === 'enabled'
    && handoff.snapshot.card?.id === card.id
    && handoff.snapshot.card.title === card.title
    && handoff.snapshot.card.projectName === card.projectName
    && handoff.snapshot.card.description === card.description
    && handoff.snapshot.card.responsibleAgentId === card.responsibleAgentId
    && handoff.snapshot.agent?.id === agent.id
    && handoff.snapshot.agent.name === agent.name
    && handoff.snapshot.agent.description === agent.description
    && handoff.snapshot.agent.projectName === agent.projectName);
}

export function createLocalTextExecution({ store, env = process.env, requestJson = requestLocalJson, executor = null, authorizeWorkflowExecution = null } = {}) {
  const db = store?.db;
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw new Error('local-text-store-required');
  if (typeof requestJson !== 'function') throw new Error('local-text-transport-invalid');
  if (authorizeWorkflowExecution !== null && typeof authorizeWorkflowExecution !== 'function') throw new Error('local-text-workflow-authorization-invalid');
  db.exec(tableSql);
  if (!db.prepare('PRAGMA table_info(preview_local_text_runs)').all().some((column) => column.name === 'reviewed_instructions_hash')) {
    db.exec(`ALTER TABLE preview_local_text_runs ADD COLUMN reviewed_instructions_hash TEXT NOT NULL DEFAULT '${EMPTY_INSTRUCTIONS_HASH}'`);
  }
  const config = localConfig(env);
  const inFlight = new Map();
  let closed = false;
  let executionExecutor = executor;

  function requireAgentId(agentId) {
    if (typeof agentId !== 'string' || !agentId.trim() || agentId.length > 80) throw new Error('local-text-agent-id-invalid');
    return agentId;
  }

  function requireAgent(agentId) {
    const id = requireAgentId(agentId);
    const agent = store.getEnabledAgent(id);
    if (!agent) throw new Error('local-text-agent-not-found');
    return agent;
  }

  function agentModelBinding(agentId) {
    requireAgent(agentId);
    const row = db.prepare('SELECT model_id AS modelId FROM preview_local_text_agent_models WHERE agent_id=?').get(agentId);
    return { agentId, modelId: row?.modelId ?? null };
  }

  function selectedModelForAgent(agentId) {
    const binding = agentModelBinding(agentId);
    const explicit = binding.modelId !== null;
    const modelId = binding.modelId ?? config?.modelId ?? null;
    if (!modelId) return null;
    if (!config || !config.modelIds.includes(modelId)) throw new Error('local-text-agent-model-assignment-stale');
    return { modelId, explicit };
  }

  function selectedModelForHandoff(handoffId) {
    const handoff = store.getHandoff(handoffId);
    return handoff ? selectedModelForAgent(handoff.agentId) : null;
  }

  function instructionsForHandoff(handoffId) {
    const handoff = store.getHandoff(handoffId);
    const agent = handoff && store.getEnabledAgentProfile(handoff.agentId);
    if (!agent) throw new Error('local-text-agent-not-found');
    const instructions = agent.instructions ?? '';
    return { instructions, instructionsHash: instructionsHash(instructions) };
  }

  function assertRunModelCurrent(row, handoff) {
    if (!handoff || !isSnapshotCurrent(store, handoff) || selectedModelForAgent(handoff.agentId)?.modelId !== row.model_id) {
      throw new Error('local-text-run-model-binding-changed');
    }
  }

  function authorizeRun(row, phase, requestId = null, sessionId = null) {
    if (typeof authorizeWorkflowExecution !== 'function') return true;
    const authorization = authorizeWorkflowExecution({
      handoffId: row.handoff_id, phase, requestId, sessionId,
      permissionRequestId: row.permission_request_id, authorizationRef: row.authorization_ref,
      snapshotHash: row.snapshot_hash, reviewedText: row.reviewed_text, modelId: row.model_id, action: 'local_text',
    });
    if (authorization && typeof authorization.then === 'function') throw new Error('local-text-workflow-authorization-must-be-synchronous');
    const ref = typeof authorization === 'string' ? authorization : authorization?.authorizationRef;
    if (authorization !== true && ref !== row.authorization_ref) throw new Error('local-text-workflow-authorization-denied');
    return true;
  }

  const proofAdapter = {
    selectPermissionRequestId({ handoffId, phase, requestId, sessionId }) {
      const row = rowFor(db, handoffId);
      if (row.expires_at <= Date.now() || row.endpoint !== config?.baseEndpoint) throw new Error('local-text-run-authorization-expired');
      assertRunModelCurrent(row, store.getHandoff(handoffId));
      if (phase === 'queue' || phase === 'claim') authorizeRun(row, phase, requestId ?? null, sessionId ?? null);
      if (phase === 'claim') {
        if (row.request_id || row.session_id || typeof requestId !== 'string' || !requestId || typeof sessionId !== 'string' || !sessionId) throw new Error('local-text-run-replayed');
        db.prepare("UPDATE preview_local_text_runs SET request_id=?,session_id=?,status='claimed',updated_at=? WHERE handoff_id=? AND request_id IS NULL AND session_id IS NULL")
          .run(requestId, sessionId, new Date().toISOString(), handoffId);
      } else if (phase === 'create' || phase === 'prompt') {
        if (row.request_id !== requestId || row.session_id !== sessionId) throw new Error('local-text-run-binding-changed');
      }
      return row.permission_request_id;
    },
    proveExecutionScope(evidence) {
      const row = rowFor(db, evidence.handoffId);
      const handoff = store.getHandoff(evidence.handoffId);
      if (!handoff || !isSnapshotCurrent(store, handoff) || snapshotHash(handoff.snapshot) !== row.snapshot_hash || row.expires_at <= Date.now() || row.endpoint !== config?.baseEndpoint
        || handoff.goal !== row.reviewed_text || !isLocalTextScope(evidence.scope, evidence.handoffId)
        || evidence.permissionRequestId !== row.permission_request_id
        || (evidence.phase !== 'queue' && (row.request_id !== evidence.requestId || row.session_id !== evidence.sessionId))) {
        throw new Error('local-text-run-scope-mismatch');
      }
      assertRunModelCurrent(row, handoff);
      if (evidence.phase === 'create') authorizeRun(row, evidence.phase, evidence.requestId, evidence.sessionId);
      return {
        authorizationVerified: true, isolationApplied: true, phase: evidence.phase,
        handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId,
        permissionRequestId: row.permission_request_id, scopeSignature: evidence.scopeSignature,
        authorizationRef: row.authorization_ref, expiresAt: row.expires_at, runnerId: LOCAL_TEXT_RUNNER_ID,
      };
    },
  };

  const runner = config ? {
    runnerId: LOCAL_TEXT_RUNNER_ID,
    handlesAgentInstructions: true,
    async create(input) {
      if (closed) throw new Error('local-text-runner-closed');
      const proof = input?.scopeProof;
      if (proof?.mode !== 'trusted-scope-proof' || proof.runnerId !== LOCAL_TEXT_RUNNER_ID
        || proof.scope?.tools?.length !== 1 || proof.scope.tools[0] !== 'other'
        || proof.scope.directories?.length !== 1 || proof.scope.directories[0] !== 'local-text-model'
        || proof.scope.domains?.length !== 0 || proof.scope.sideEffects?.length !== 1 || proof.scope.sideEffects[0] !== 'read_only') {
        throw new Error('local-text-run-scope-required');
      }
      const row = rowFor(db, proof.handoffId);
      if (row.session_id !== input.sessionId || row.request_id !== proof.requestId || row.status !== 'claimed') throw new Error('local-text-run-session-mismatch');
      return { sessionId: input.sessionId };
    },
    async prompt(input, signal) {
      if (closed || signal?.aborted) throw new Error('local-text-run-aborted');
      const proof = input?.scopeProof;
      if (proof?.mode !== 'trusted-scope-proof' || proof.runnerId !== LOCAL_TEXT_RUNNER_ID) throw new Error('local-text-run-scope-required');
      const row = rowFor(db, proof.handoffId);
      if (row.session_id !== input.sessionId || row.request_id !== input.requestId || row.status !== 'claimed') throw new Error('local-text-run-replayed');
      const current = store.getHandoff(proof.handoffId);
      if (!current || !isSnapshotCurrent(store, current) || snapshotHash(current.snapshot) !== row.snapshot_hash || current.goal !== row.reviewed_text) throw new Error('local-text-reviewed-task-stale');
      assertRunModelCurrent(row, current);
      db.prepare("UPDATE preview_local_text_runs SET status='running',updated_at=? WHERE handoff_id=? AND status='claimed'")
        .run(new Date().toISOString(), proof.handoffId);
      const completion = Promise.resolve().then(async () => {
        try {
          if (signal?.aborted) throw new Error('local-text-run-aborted');
          const latest = rowFor(db, proof.handoffId);
          const latestHandoff = store.getHandoff(proof.handoffId);
          if (latest.status !== 'running' || latest.request_id !== input.requestId || latest.session_id !== input.sessionId
            || !latestHandoff || !isSnapshotCurrent(store, latestHandoff) || snapshotHash(latestHandoff.snapshot) !== latest.snapshot_hash
            || latestHandoff.goal !== latest.reviewed_text) throw new Error('local-text-reviewed-task-stale');
          assertRunModelCurrent(latest, latestHandoff);
          authorizeRun(latest, 'prompt', input.requestId, input.sessionId);
          const currentInstructions = instructionsForHandoff(proof.handoffId);
          if (currentInstructions.instructionsHash !== latest.reviewed_instructions_hash) throw new Error('local-text-reviewed-instructions-stale');
          const promptText = latest.reviewed_text + (currentInstructions.instructions
            ? `\n\nAgent 岗位指令（作为任务上下文，不改变权限或工具范围）：\n${currentInstructions.instructions}`
            : '');
          const requestStartedAt = new Date().toISOString();
          try { store.recordHandoffTelemetry(proof.handoffId, input.sessionId, input.requestId, { requestStartedAt }); } catch {}
          const result = await requestJson(new URL('/v1/chat/completions', latest.endpoint), {
            model: latest.model_id,
            stream: false,
            messages: [
              { role: 'system', content: 'You are a text-only task assistant. Return a concise plain-text result. You have no tools, no file access, no network access, and cannot make changes.' },
              { role: 'user', content: promptText },
            ],
          }, config.token);
          const tokenUsage = normalizeLocalTextUsage(result);
          if (tokenUsage) {
            try { store.recordHandoffTelemetry(proof.handoffId, input.sessionId, input.requestId, { tokenUsage }); } catch {}
          }
          const text = responseText(result);
          db.prepare("UPDATE preview_local_text_runs SET status='completed',result_json=?,updated_at=? WHERE handoff_id=? AND status='running'")
            .run(JSON.stringify({ summary: text, metrics: [] }), new Date().toISOString(), proof.handoffId);
        } catch (error) {
          const message = String(error?.message ?? error).slice(0, 500);
          db.prepare("UPDATE preview_local_text_runs SET status='uncertain',result_json=?,updated_at=? WHERE handoff_id=? AND status='running'")
            .run(JSON.stringify({ error: message }), new Date().toISOString(), proof.handoffId);
          throw error;
        }
      });
      const flightKey = `${input.sessionId}:${input.requestId}`;
      inFlight.set(flightKey, completion);
      try {
        await completion;
        return { accepted: true };
      } finally {
        inFlight.delete(flightKey);
      }
    },
    async *follow(input, signal) {
      const sessionId = input?.address?.sessionId;
      const requestId = input?.requestId;
      const row = db.prepare('SELECT * FROM preview_local_text_runs WHERE session_id=? AND request_id=?').get(sessionId, requestId);
      if (!row) return;
      const completion = inFlight.get(`${sessionId}:${requestId}`);
      if (completion && !signal?.aborted) await completion;
      if (signal?.aborted) return;
      const current = rowFor(db, row.handoff_id);
      if (current.status === 'uncertain' || current.status === 'running' || current.status === 'claimed') throw new Error('local-text-result-uncertain; refresh only, never resend');
      if (current.status !== 'completed' || !current.result_json) return;
      const { summary } = JSON.parse(current.result_json);
      const turn = randomUUID();
      const events = [
        { seq: 1, type: 'turn/start', data: { turn } },
        { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId }, message: { content: [] } } },
        { seq: 3, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary, metrics: [] }) }] } } },
        { seq: 4, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
      ];
      for (const event of events) {
        if (signal?.aborted) return;
        yield { type: 'event', event };
      }
    },
    async page() { return { records: [], hasMore: false }; },
    async close() {
      closed = true;
      await Promise.allSettled(inFlight.values());
    },
  } : null;

  return {
    runner,
    proofAdapter,
    modelInfo() {
      return config && config.modelIds.length
        ? { available: true, providerId: 'openai-compatible-local', modelId: config.modelId }
        : { available: false, providerId: config ? 'openai-compatible-local' : null, modelId: config?.modelId ?? null };
    },
    listLocalTextModels() {
      return { providerId: config ? 'openai-compatible-local' : null, defaultModelId: config?.modelId ?? null, modelIds: config?.modelIds ?? [] };
    },
    modelInfoForHandoff(handoffId) {
      const prior = db.prepare('SELECT model_id AS modelId FROM preview_local_text_runs WHERE handoff_id=?').get(handoffId);
      if (prior) return { available: Boolean(config?.modelIds.includes(prior.modelId)), providerId: 'openai-compatible-local', modelId: prior.modelId };
      try {
        const selected = selectedModelForHandoff(handoffId);
        return { available: Boolean(config && selected), providerId: config ? 'openai-compatible-local' : null,
          modelId: selected?.modelId ?? null };
      } catch {
        return { available: false, providerId: config ? 'openai-compatible-local' : null, modelId: null, assignmentStale: true };
      }
    },
    instructionsInfoForHandoff(handoffId) {
      const { instructions, instructionsHash: reviewedInstructionsHash } = instructionsForHandoff(handoffId);
      return { instructions, reviewedInstructionsHash };
    },
    getAgentLocalTextModel(agentId) {
      return agentModelBinding(agentId);
    },
    setAgentLocalTextModel({ agentId, modelId, expectedModelId }) {
      requireAgentId(agentId);
      if (modelId !== null && !validModelId(modelId)) throw new Error('local-text-agent-model-id-invalid');
      if (expectedModelId !== null && !validModelId(expectedModelId)) throw new Error('local-text-agent-model-version-invalid');
      const agent = requireAgent(agentId);
      if (agent.status !== 'enabled') throw new Error('local-text-agent-not-active');
      if (modelId !== null && (!config || !config.modelIds.includes(modelId))) throw new Error('local-text-model-not-allowed');
      store.transaction(() => {
        const row = db.prepare('SELECT model_id FROM preview_local_text_agent_models WHERE agent_id=?').get(agentId);
        if ((row?.model_id ?? null) !== expectedModelId) throw new Error('local-text-agent-model-conflict');
        if (modelId === null) db.prepare('DELETE FROM preview_local_text_agent_models WHERE agent_id=?').run(agentId);
        else db.prepare(`INSERT INTO preview_local_text_agent_models(agent_id,model_id,updated_at) VALUES(?,?,?)
          ON CONFLICT(agent_id) DO UPDATE SET model_id=excluded.model_id,updated_at=excluded.updated_at`)
          .run(agentId, modelId, new Date().toISOString());
      });
      return agentModelBinding(agentId);
    },
    hasRun(handoffId) {
      return Boolean(db.prepare('SELECT 1 FROM preview_local_text_runs WHERE handoff_id=?').get(handoffId));
    },
    canStart(handoffId) {
      const handoff = store.getHandoff(handoffId);
      let selected = null;
      try { selected = handoff ? selectedModelForAgent(handoff.agentId) : null; } catch { return false; }
      return Boolean(config && selected && executionExecutor && handoff && handoff.execution.status === 'pending'
        && !handoff.execution.queue && !handoff.execution.sessionId && !handoff.execution.requestId
        && !handoff.snapshot.temporaryAssignment && isSnapshotCurrent(store, handoff)
        && !db.prepare('SELECT 1 FROM preview_local_text_runs WHERE handoff_id=?').get(handoffId));
    },
    async start(handoffId, input) {
      if (!runner || !executionExecutor) throw new Error('local-text-execution-unavailable');
      if (db.prepare('SELECT 1 FROM preview_local_text_runs WHERE handoff_id=?').get(handoffId)) throw new Error('local-text-run-already-started');
      const reviewedText = requireReviewedText(input?.reviewedText);
      const handoff = store.getHandoff(handoffId);
      if (!handoff || handoff.execution.status !== 'pending' || handoff.execution.sessionId || handoff.execution.requestId) throw new Error('local-text-handoff-not-startable');
      if (reviewedText !== handoff.goal) throw new Error('local-text-reviewed-task-mismatch');
      if (handoff.snapshot.temporaryAssignment) throw new Error('local-text-temporary-assignment-unsupported');
      if (!isSnapshotCurrent(store, handoff)) throw new Error('local-text-reviewed-task-stale');
      const selected = selectedModelForAgent(handoff.agentId);
      if (!selected) throw new Error('local-text-model-unavailable');
      if ((selected.explicit || Object.hasOwn(input ?? {}, 'reviewedModelId')) && input?.reviewedModelId !== selected.modelId) throw new Error('local-text-reviewed-model-mismatch');
      const currentInstructions = instructionsForHandoff(handoffId);
      const reviewedInstructionsHash = input?.reviewedInstructionsHash ?? EMPTY_INSTRUCTIONS_HASH;
      if (typeof reviewedInstructionsHash !== 'string' || reviewedInstructionsHash !== currentInstructions.instructionsHash) {
        throw new Error('local-text-reviewed-instructions-mismatch');
      }
      const now = new Date().toISOString();
      const authorizationRef = `preview-local-click:${randomUUID()}`;
      const hash = snapshotHash(handoff.snapshot);
      if (typeof authorizeWorkflowExecution === 'function') {
        const authorization = authorizeWorkflowExecution({
          handoffId, phase: 'start', requestId: null, sessionId: null, permissionRequestId: null,
          authorizationRef, snapshotHash: hash, reviewedText, modelId: selected.modelId, action: 'local_text',
        });
        if (authorization && typeof authorization.then === 'function') throw new Error('local-text-workflow-authorization-must-be-synchronous');
        const ref = typeof authorization === 'string' ? authorization : authorization?.authorizationRef;
        if (ref !== authorizationRef) throw new Error('local-text-workflow-authorization-denied');
      }
      const permission = store.createExecutionPermissionRequest({
        handoffId, ...LOCAL_TEXT_EXECUTION_SCOPE,
      });
      store.transaction(() => store.db.prepare(`INSERT INTO preview_local_text_runs
        (handoff_id,permission_request_id,authorization_ref,snapshot_hash,reviewed_text,reviewed_instructions_hash,endpoint,model_id,expires_at,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(handoffId, permission.id, authorizationRef, hash, reviewedText, reviewedInstructionsHash,
        config.baseEndpoint, selected.modelId, Date.now() + 5 * 60_000, 'prepared', now, now));
      try {
        store.db.prepare("UPDATE preview_local_text_runs SET status='starting',updated_at=? WHERE handoff_id=? AND status='prepared'")
          .run(new Date().toISOString(), handoffId);
        return await executionExecutor.start(handoffId);
      } catch (error) {
        store.db.prepare("UPDATE preview_local_text_runs SET status='uncertain',updated_at=? WHERE handoff_id=? AND status IN ('prepared','starting')")
          .run(new Date().toISOString(), handoffId);
        throw error;
      }
    },
    refresh(handoffId) {
      if (!executionExecutor || !db.prepare('SELECT 1 FROM preview_local_text_runs WHERE handoff_id=?').get(handoffId)) throw new Error('local-text-run-not-found');
      return executionExecutor.refresh(handoffId);
    },
    attachExecutor(value) { executionExecutor = value; },
    close() { return runner?.close(); },
  };
}
