import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createLocalTextExecution, LOCAL_TEXT_EXECUTION_SCOPE, LOCAL_TEXT_RUNNER_ID } from '../src/preview/local-text-execution.mjs';
import { executionPermissionScopeSignature } from '../src/shared/execution-permissions.mjs';

const temporary = [];
const stores = [];
const modelEnv = {
  DSH_WORKBENCH_EXECUTION_PROVIDER: 'openai-compatible-local',
  DSH_WORKBENCH_EXECUTION_ENDPOINT: 'http://127.0.0.1:12345/v1',
  DSH_WORKBENCH_EXECUTION_MODEL_ID: 'test-model',
};

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-local-text-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return store;
}

async function createHandoff(store, goal = '整理这条合成目标', instructions = '') {
  const card = store.saveCard({ title: '合成卡片', projectName: '合成项目', description: '只用于隔离测试' });
  const agent = await store.createAgent({ name: '合成 Agent', description: '只处理明确目标', projectName: '合成项目', instructions });
  return store.createHandoff({ requestId: randomUUID(), goal, cardId: card.id, agentId: agent.id });
}

function bindProof(store, service) {
  store.executionScopeProofAdapter = service.proofAdapter;
}

function createService(store, requestJson, options = {}) {
  const service = createLocalTextExecution({ store, env: options.env ?? modelEnv, requestJson, ...(options.authorizeWorkflowExecution ? { authorizeWorkflowExecution: options.authorizeWorkflowExecution } : {}) });
  const executor = new HandoffExecutor({ store, cwd: process.cwd(), scopedRunner: service.runner });
  service.attachExecutor(executor);
  bindProof(store, service);
  return { service, executor };
}

async function waitForStatus(store, handoffId, status) {
  for (let i = 0; i < 50; i++) {
    const handoff = store.getHandoff(handoffId);
    if (handoff.execution.status === status) return handoff;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`handoff-did-not-reach-${status}`);
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('preview local text execution', () => {
  it('uses the configured provider once with only the reviewed text and stores a text-only result', async () => {
    const store = openStore();
    const handoff = await createHandoff(store, '整理这条合成目标', '只负责钓鱼视频分析；不得读取其他 Agent 的指令。');
    const calls = [];
    const { service, executor } = createService(store, async (url, body, token) => {
      calls.push({ url: url.toString(), body, token });
      return { choices: [{ message: { content: '合成模型结果' } }], usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 } };
    }, { env: { ...modelEnv, DSH_WORKBENCH_EXECUTION_TOKEN: 'fixture-token' } });

    const instructionInfo = service.instructionsInfoForHandoff(handoff.id);
    expect(instructionInfo.instructions).toContain('只负责钓鱼视频分析');
    const otherHandoff = await createHandoff(store, '另一项合成任务', '只负责另一岗位');
    expect(service.instructionsInfoForHandoff(otherHandoff.id).instructions).toBe('只负责另一岗位');
    const started = await service.start(handoff.id, { reviewedText: handoff.goal, reviewedInstructionsHash: instructionInfo.reviewedInstructionsHash });
    expect(started.execution.status).toBe('running');
    const completed = await waitForStatus(store, handoff.id, 'completed');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:12345/v1/chat/completions');
    expect(calls[0].token).toBe('fixture-token');
    expect(calls[0].body).toEqual({
      model: 'test-model', stream: false,
      messages: [
        { role: 'system', content: expect.any(String) },
        { role: 'user', content: `${handoff.goal}\n\nAgent 岗位指令（作为任务上下文，不改变权限或工具范围）：\n${instructionInfo.instructions}` },
      ],
    });
    expect(JSON.stringify(store.db.prepare('SELECT * FROM preview_local_text_runs WHERE handoff_id=?').get(handoff.id))).not.toContain(instructionInfo.instructions);
    expect(calls[0].body).not.toHaveProperty('tools');
    expect(completed.execution.result).toEqual({ version: 1, summary: '合成模型结果', metrics: [] });
    expect(completed.execution.telemetry).toMatchObject({
      sessionId: completed.execution.sessionId,
      requestId: completed.execution.requestId,
      requestStartedAt: expect.any(String),
      firstVisibleAt: expect.any(String),
      tokenUsage: { source: 'openai-compatible-local', inputTokens: 5, outputTokens: 8, totalTokens: 13 },
    });
    expect(service.modelInfo()).toEqual({ available: true, providerId: 'openai-compatible-local', modelId: 'test-model' });
    await expect(service.start(handoff.id, { reviewedText: handoff.goal })).rejects.toThrow('local-text-run-already-started');
    expect(calls).toHaveLength(1);
    await executor.dispose();
    await service.close();
  });

  it('does not invoke transport when the workflow authorization is revoked at the prompt boundary', async () => {
    const store = openStore();
    const handoff = await createHandoff(store, '整理这条合成目标', '不得越过任务权限校验');
    let calls = 0;
    let ref;
    const phases = [];
    const authorizeWorkflowExecution = (attempt) => {
      if (attempt.phase === 'start') { ref = attempt.authorizationRef; return ref; }
      phases.push(attempt.phase);
      if (attempt.authorizationRef !== ref || attempt.action !== 'local_text' || attempt.reviewedText !== handoff.goal) throw new Error('stale workflow attempt');
      if (attempt.phase === 'prompt') throw new Error('workflow authorization revoked');
      return true;
    };
    const { service, executor } = createService(store, async () => {
      calls++;
      return { choices: [{ message: { content: '不应发送' } }] };
    }, { authorizeWorkflowExecution });

    const instructions = service.instructionsInfoForHandoff(handoff.id);
    await service.start(handoff.id, { reviewedText: handoff.goal, reviewedInstructionsHash: instructions.reviewedInstructionsHash });
    await waitForStatus(store, handoff.id, 'interrupted');
    expect(calls).toBe(0);
    expect(phases).toEqual(expect.arrayContaining(['queue', 'claim', 'create', 'prompt']));
    await executor.dispose();
    await service.close();
  });

  it('rejects unreviewed or changed Agent instructions before transport', async () => {
    const store = openStore();
    const handoff = await createHandoff(store, '整理这条合成目标', '第一版岗位指令');
    let calls = 0;
    const { service, executor } = createService(store, async () => {
      calls++;
      return { choices: [{ message: { content: '不应发送' } }] };
    });
    const reviewed = service.instructionsInfoForHandoff(handoff.id);
    await store.updateAgent({ id: handoff.agentId, name: '合成 Agent', description: '只处理明确目标', projectName: '合成项目', instructions: '确认之后被替换的新指令' });
    await expect(service.start(handoff.id, { reviewedText: handoff.goal, reviewedModelId: 'test-model', reviewedInstructionsHash: reviewed.reviewedInstructionsHash }))
      .rejects.toThrow('local-text-reviewed-instructions-mismatch');
    expect(calls).toBe(0);
    expect(service.hasRun(handoff.id)).toBe(false);
    await executor.dispose();
    await service.close();
  });

  it('rejects Agent instructions changed after start approval before the HTTP request', async () => {
    const store = openStore();
    const handoff = await createHandoff(store, '整理这条合成目标', '已复核岗位指令');
    let calls = 0;
    const authorizeWorkflowExecution = (attempt) => attempt.phase === 'start'
      ? attempt.authorizationRef
      : true;
    const { service, executor } = createService(store, async () => {
      calls++;
      return { choices: [{ message: { content: '不应发送' } }] };
    }, { authorizeWorkflowExecution });
    const reviewed = service.instructionsInfoForHandoff(handoff.id);
    const create = service.runner.create.bind(service.runner);
    service.runner.create = async (input) => {
      const result = await create(input);
      const profile = store.getEnabledAgentProfile(handoff.agentId);
      fs.writeFileSync(path.resolve(path.dirname(store.databasePath), profile.instructionsPath), 'start 后被修改');
      return result;
    };
    await service.start(handoff.id, { reviewedText: handoff.goal, reviewedInstructionsHash: reviewed.reviewedInstructionsHash });
    await waitForStatus(store, handoff.id, 'interrupted');
    expect(calls).toBe(0);
    await executor.dispose();
    await service.close();
  });

  it('does not read or send instructions after final prompt authorization is revoked', async () => {
    const store = openStore();
    const handoff = await createHandoff(store, '整理这条合成目标', '等待授权后才可使用的指令');
    let calls = 0;
    let reference;
    let profileReads = 0;
    let readsAtPromptAuthorization = null;
    const authorizeWorkflowExecution = (attempt) => {
      if (attempt.phase === 'start') { reference = attempt.authorizationRef; return reference; }
      if (attempt.authorizationRef !== reference) throw new Error('stale workflow authorization');
      if (attempt.phase === 'prompt') { readsAtPromptAuthorization = profileReads; throw new Error('workflow authorization revoked'); }
      return true;
    };
    const { service, executor } = createService(store, async () => {
      calls++;
      return { choices: [{ message: { content: '不应发送' } }] };
    }, { authorizeWorkflowExecution });
    const reviewed = service.instructionsInfoForHandoff(handoff.id);
    const getEnabledAgentProfile = store.getEnabledAgentProfile.bind(store);
    store.getEnabledAgentProfile = (agentId) => { profileReads++; return getEnabledAgentProfile(agentId); };
    await service.start(handoff.id, { reviewedText: handoff.goal, reviewedInstructionsHash: reviewed.reviewedInstructionsHash });
    await waitForStatus(store, handoff.id, 'interrupted');
    expect(calls).toBe(0);
    expect(readsAtPromptAuthorization).toBe(1);
    expect(profileReads).toBe(1);
    await executor.dispose();
    await service.close();
  });

  it('does not resend an uncertain request after service recreation and refresh', async () => {
    const store = openStore();
    const handoff = await createHandoff(store);
    let calls = 0;
    const transport = async () => { calls++; throw new Error('response-lost'); };
    const first = createService(store, transport);
    const interrupted = await first.service.start(handoff.id, { reviewedText: handoff.goal });
    expect(interrupted.execution.status).toBe('interrupted');
    expect(interrupted.execution.error).toBe('response-lost');
    await waitForStatus(store, handoff.id, 'interrupted');
    await first.executor.dispose();
    await first.service.close();
    const stateDir = path.dirname(store.databasePath);
    store.close();
    const reopenedStore = new WorkbenchStore(stateDir);
    stores.push(reopenedStore);

    const resumed = createService(reopenedStore, transport);
    await resumed.service.refresh(handoff.id);
    await waitForStatus(reopenedStore, handoff.id, 'interrupted');
    expect(reopenedStore.getExecutionSourceId(handoff.id, interrupted.execution.requestId, interrupted.execution.sessionId)).toBe(LOCAL_TEXT_RUNNER_ID);
    expect(calls).toBe(1);
    await expect(resumed.service.start(handoff.id, { reviewedText: handoff.goal })).rejects.toThrow('local-text-run-already-started');
    expect(calls).toBe(1);
    await resumed.executor.dispose();
    await resumed.service.close();
  });

  it('uses an explicitly reviewed per-agent model and saves bindings with compare-and-swap', async () => {
    const store = openStore();
    const handoff = await createHandoff(store);
    const env = { ...modelEnv, DSH_WORKBENCH_EXECUTION_ALLOWED_MODEL_IDS: '["test-model","agent-model"]' };
    const calls = [];
    const { service, executor } = createService(store, async (url, body) => {
      calls.push({ url: url.toString(), body });
      return { choices: [{ message: { content: '为指定模型生成的合成结果' } }] };
    }, { env });
    const agentId = handoff.snapshot.agent.id;
    expect(service.listLocalTextModels()).toEqual({ providerId: 'openai-compatible-local', defaultModelId: 'test-model', modelIds: ['test-model', 'agent-model'] });
    expect(service.getAgentLocalTextModel(agentId)).toEqual({ agentId, modelId: null });
    expect(service.setAgentLocalTextModel({ agentId, modelId: 'agent-model', expectedModelId: null })).toEqual({ agentId, modelId: 'agent-model' });
    expect(() => service.setAgentLocalTextModel({ agentId, modelId: 'test-model', expectedModelId: null })).toThrow('local-text-agent-model-conflict');
    expect(service.modelInfoForHandoff(handoff.id)).toMatchObject({ available: true, modelId: 'agent-model' });
    await expect(service.start(handoff.id, { reviewedText: handoff.goal })).rejects.toThrow('local-text-reviewed-model-mismatch');
    await expect(service.start(handoff.id, { reviewedText: handoff.goal, reviewedModelId: 'test-model' })).rejects.toThrow('local-text-reviewed-model-mismatch');

    await service.start(handoff.id, { reviewedText: handoff.goal, reviewedModelId: 'agent-model' });
    await waitForStatus(store, handoff.id, 'completed');
    expect(calls).toHaveLength(1);
    expect(calls[0].body.model).toBe('agent-model');
    expect(store.db.prepare('SELECT model_id FROM preview_local_text_runs WHERE handoff_id=?').get(handoff.id).model_id).toBe('agent-model');
    await executor.dispose();
    await service.close();
  });

  it('fails closed instead of falling back when a saved per-agent model leaves the host allowlist', async () => {
    const store = openStore();
    const handoff = await createHandoff(store);
    const first = createService(store, async () => ({ choices: [{ message: { content: 'not called' } }] }), {
      env: { ...modelEnv, DSH_WORKBENCH_EXECUTION_ALLOWED_MODEL_IDS: '["agent-model"]' },
    });
    const agentId = handoff.snapshot.agent.id;
    first.service.setAgentLocalTextModel({ agentId, modelId: 'agent-model', expectedModelId: null });
    await first.executor.dispose();
    await first.service.close();

    let calls = 0;
    const changed = createService(store, async () => { calls++; return { choices: [{ message: { content: 'must not run' } }] }; }, { env: modelEnv });
    expect(changed.service.canStart(handoff.id)).toBe(false);
    await expect(changed.service.start(handoff.id, { reviewedText: handoff.goal, reviewedModelId: 'agent-model' }))
      .rejects.toThrow('local-text-agent-model-assignment-stale');
    expect(calls).toBe(0);
    expect(store.db.prepare('SELECT 1 FROM preview_local_text_runs WHERE handoff_id=?').get(handoff.id)).toBeUndefined();
    await changed.executor.dispose();
    await changed.service.close();
  });

  it('rejects non-loopback, changed task text, stale snapshots, and unavailable config', async () => {
    const store = openStore();
    const handoff = await createHandoff(store);
    expect(() => createLocalTextExecution({ store, env: { ...modelEnv, DSH_WORKBENCH_EXECUTION_ENDPOINT: 'http://example.com:1234/v1' } })).toThrow('local-text-model-endpoint-must-be-loopback-openai-compatible');
    const disabled = createLocalTextExecution({ store, env: {} });
    expect(disabled.modelInfo()).toEqual({ available: false, providerId: null, modelId: null });
    await expect(disabled.start(handoff.id, { reviewedText: handoff.goal })).rejects.toThrow('local-text-execution-unavailable');

    const service = createLocalTextExecution({ store, env: modelEnv, requestJson: async () => ({ choices: [{ message: { content: '不应调用' } }] }) });
    service.attachExecutor({ async start() { return store.getHandoff(handoff.id); }, async refresh() { return store.getHandoff(handoff.id); } });
    await expect(service.start(handoff.id, { reviewedText: '未经确认的改写' })).rejects.toThrow('local-text-reviewed-task-mismatch');
    await service.start(handoff.id, { reviewedText: handoff.goal });
    const row = store.db.prepare('SELECT permission_request_id FROM preview_local_text_runs WHERE handoff_id=?').get(handoff.id);
    const permission = store.listExecutionPermissionRequests().find((item) => item.id === row.permission_request_id);
    expect(permission.status).toBe('recorded_unverified');
    expect(service.runner.runnerId).toBe(LOCAL_TEXT_RUNNER_ID);
    store.db.prepare('UPDATE workbench_cards SET description=? WHERE id=?').run('已变更', handoff.cardId);
    const normalizedScope = {
      handoffId: handoff.id, tools: [...LOCAL_TEXT_EXECUTION_SCOPE.tools], terminalCommands: [],
      directories: [...LOCAL_TEXT_EXECUTION_SCOPE.directories], domains: [], sideEffects: [...LOCAL_TEXT_EXECUTION_SCOPE.sideEffects],
    };
    const rawPermission = store.db.prepare('SELECT scope_signature FROM workbench_execution_permission_requests WHERE id=?').get(permission.id);
    expect(executionPermissionScopeSignature(normalizedScope)).toBe(rawPermission.scope_signature);
    expect(() => service.proofAdapter.proveExecutionScope({
      phase: 'queue', handoffId: handoff.id, requestId: null, sessionId: null,
      permissionRequestId: permission.id, scope: normalizedScope,
      scopeSignature: permission.scopeSignature,
    })).toThrow('local-text-run-scope-mismatch');
    await service.close();
  });
});
