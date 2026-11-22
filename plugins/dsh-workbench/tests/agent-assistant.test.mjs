import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createPreviewApi, previewApiMiddleware } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { AGENT_ASSISTANT_RULES, AGENT_PRESETS, AGENT_PROFILE_SCHEMA } from '../src/shared/agent-assistant.mjs';

const temporary = [];
const apis = [];
const servers = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const api of apis.splice(0)) await api.close();
  for (const folder of temporary.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe('same-origin preview Agent assistant', () => {
  it('opens local preview without pairing, rejects cross-origin requests, validates JSON, and keeps task reads scoped', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-assistant-'));
    temporary.push(stateDir);
    const api = await createPreviewApi({ WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir, modelAdapter: null });
    apis.push(api);
    const server = http.createServer(previewApiMiddleware(api));
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (method, args, { origin = base, contentType = 'application/json', body = JSON.stringify(args) } = {}) => fetch(`${base}/__preview-api/${method}`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': contentType }, body,
    });
    const workspaceResponse = await post('getWorkspace', []);
    expect(workspaceResponse.status).toBe(200);
    const workspace = (await workspaceResponse.json()).value;
    expect(workspace.teamProposalAgents).toEqual([]);
    expect(workspace.agents.some((agent) => agent.status !== 'enabled')).toBe(false);
    const card = workspace.cards.find((item) => item.projectName === '内容运营试验');
    expect(card).toBeTruthy();
    expect((await post('getWorkspace', [], { origin: 'http://attacker.example' })).status).toBe(403);
    expect((await fetch(`${base}/__preview-api/getWorkspace`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]' })).status).toBe(403);
    expect((await post('getWorkspace', [], { contentType: 'text/plain' })).status).toBe(415);
    expect((await post('getWorkspace', [], { body: '[' })).status).toBe(400);

    const outsider = await post('createAssistantTask', [{ scope: { kind: 'card', cardId: 'not-authorized' } }]);
    expect(outsider.status).toBe(400);
    const taskResponse = await post('createAssistantTask', [{ scope: { kind: 'card', cardId: card.id } }]);
    const taskResult = await taskResponse.json();
    expect(taskResponse.status, JSON.stringify(taskResult)).toBe(200);
    const task = taskResult.value;
    const input = { taskId: task.taskId, prompt: '帮我整理这张卡片的资料并列出待确认项', requestId: 'assistant-request-once', mode: 'synthetic' };
    const generatedResponse = await post('generateAssistantProfile', [input]);
    expect(generatedResponse.status).toBe(200);
    const generated = (await generatedResponse.json()).value;
    expect(generated).toMatchObject({ modelId: 'synthetic-preview-model-v1', createMode: 'draft-only', pendingAuthorization: [] });
    expect(generated.profile).toMatchObject({ name: '资料整理助手', projectName: card.projectName, archiveGrants: [], cardIds: [] });

    const duplicateResponse = await post('generateAssistantProfile', [input]);
    expect((await duplicateResponse.json()).value).toEqual(generated);
    const conflict = await post('generateAssistantProfile', [{ ...input, prompt: '改了请求内容但复用了同一个请求编号' }]);
    expect(conflict.status).toBe(400);

    const createResponse = await post('createAgent', [{ ...generated.profile, managerId: null }]);
    expect(createResponse.status).toBe(200);
    const saved = (await createResponse.json()).value;
    expect(saved).toMatchObject({ name: generated.profile.name, description: generated.profile.description, projectName: card.projectName });
    expect((await (await post('getWorkspace', [])).json()).value.agents.some((agent) => agent.id === saved.id)).toBe(true);

    const createHandoffResponse = await post('createHandoff', [{ requestId: crypto.randomUUID(), goal: '预览任务范围读取', cardId: card.id, agentId: card.responsibleAgentId }]);
    expect(createHandoffResponse.status).toBe(200);
    const handoff = (await createHandoffResponse.json()).value;
    await expect(api.call('checkTaskReadScope', [{ handoffId: handoff.id, request: { operation: 'card' } }])).rejects.toThrow('task-scoped-same-origin-preview-required');
    const scopedReadResponse = await post('checkTaskReadScope', [{ handoffId: handoff.id, request: { operation: 'card' } }]);
    expect(scopedReadResponse.status).toBe(200);
    const scopedReadResult = (await scopedReadResponse.json()).value;
    expect(scopedReadResult).toEqual({ card: { title: card.title, projectName: card.projectName, description: card.description } });
    expect(scopedReadResult).not.toHaveProperty('token');
    const unauthorizedOperation = await post('checkTaskReadScope', [{ handoffId: handoff.id, request: { operation: 'related' } }]);
    expect(unauthorizedOperation.status).toBe(400);
  });

  it('passes the neutral rules and schema to an injected adapter and rejects authorization fields', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-assistant-model-'));
    temporary.push(stateDir);
    let captured;
    let addDangerousFields = true;
    const modelAdapter = {
      id: 'controlled-test-adapter',
      async generate(input) {
        captured = input;
        return {
          name: '测试草稿', description: '仅供检查', deliverables: '检查清单', instructions: '只处理授权范围',
          ...(addDangerousFields ? { managerId: 'manager', archiveGrants: ['all'], cardIds: ['other-card'], permissions: ['read'] } : {}),
        };
      },
    };
    const api = await createPreviewApi({ WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir, modelAdapter });
    apis.push(api);
    const server = http.createServer(previewApiMiddleware(api));
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (method, args) => fetch(`${base}/__preview-api/${method}`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    const task = (await (await post('createAssistantTask', [{ scope: { kind: 'none' } }])).json()).value;
    const generatedArgs = [{ taskId: task.taskId, prompt: '拟定草稿', requestId: 'adapter-one', mode: 'local-model' }];
    const invalid = await post('generateAssistantProfile', generatedArgs);
    expect(invalid.status).toBe(400);
    expect(captured).toMatchObject({ rules: AGENT_ASSISTANT_RULES, presets: AGENT_PRESETS, schema: AGENT_PROFILE_SCHEMA, context: { kind: 'none', projectName: null } });
    expect(captured.context).not.toHaveProperty('cards');
    addDangerousFields = false;
    const valid = await post('generateAssistantProfile', [{ ...generatedArgs[0], requestId: 'adapter-two' }]);
    expect(valid.status).toBe(200);
    const result = (await valid.json()).value;
    expect(result).toMatchObject({ modelId: modelAdapter.id, createMode: 'draft-only', pendingAuthorization: [] });
    expect(result.profile).toMatchObject({ managerId: null, archiveGrants: [], cardIds: [] });
    expect(result.profile).not.toHaveProperty('permissions');
  });
});
