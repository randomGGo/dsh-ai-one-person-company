import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { WorkbenchStore } from '../src/host/store.mjs';
import { buildExecutionPrompt, HandoffExecutor } from '../src/host/execution.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { agentInput, skillInput, updateAgentInput } from '../src/client/schemas.mjs';
import { inspectAgentPresetSkills, resolveAgentPresetSkills } from '../src/shared/agent-preset-skills.mjs';

const temporary = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-diagnostics-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}

function closeStore(store) {
  const index = stores.indexOf(store);
  if (index >= 0) stores.splice(index, 1);
  if (!store.closed) store.close();
}

async function createHandoff(store, requestId = 'ca6d219a-0644-43d3-a24e-d1c595f54d77') {
  const card = store.saveCard({ title: '合成卡片', projectName: '合成项目', description: '本地测试' });
  const agent = await store.createAgent({ name: '合成Agent', description: '只按给定输入计算', projectName: '合成项目' });
  const handoff = store.createHandoff({ requestId, goal: '合成测试', cardId: card.id, agentId: agent.id });
  return { card, agent, handoff };
}

const record = (event) => ({ event });
const event = (type, seq, data) => ({ type, seq, data });

async function waitForStatus(store, handoffId, status) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (store.getHandoff(handoffId).execution.status === status) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`execution did not reach ${status}`);
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('execution diagnostics and Agent edit contract', () => {
  it('persists the matching turn RATE_LIMIT and normal retry count across reopen without repeating create or prompt', async () => {
    const { store, stateDir } = openStore();
    const { handoff } = await createHandoff(store);
    let sessionId;
    let promptRequestId;
    let createCalls = 0;
    let promptCalls = 0;
    const controller = {
      async create(input) { createCalls += 1; sessionId = input.sessionId; return { sessionId }; },
      async prompt(input) { promptCalls += 1; promptRequestId = input.requestId; return { accepted: true }; },
      async *follow() {
        while (!promptRequestId) await new Promise((resolve) => setImmediate(resolve));
        yield {
          type: 'snapshot', cursor: 27, hasMore: false,
          records: [
            record(event('turn/start', 10, { turn: 8 })),
            record(event('llm/retry', 11, { turn: 8, mode: 'normal', retry: 1, maxRetries: 5 })),
            record(event('turn/end', 12, { turn: 8, reason: { kind: 'error', error: { code: 'OTHER', message: 'unrelated private text' } } })),
            record(event('turn/start', 20, { turn: 9 })),
            record(event('llm/retry', 21, { turn: 9, mode: 'tool', retry: 88, maxRetries: 99 })),
            record(event('llm/retry', 22, { turn: 9, mode: 'normal', retry: 5, maxRetries: 5 })),
            record(event('user/message', 23, { source: { kind: 'user', rpcId: promptRequestId } })),
            record(event('turn/end', 27, { turn: 9, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'private provider detail must not persist' } } })),
          ],
        };
      },
    };

    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    const started = await executor.start(handoff.id);
    const requestId = started.execution.requestId;
    expect(requestId).toBeTruthy();
    expect(promptRequestId).toBe(requestId);
    await waitForStatus(store, handoff.id, 'failed');
    const failed = store.getHandoff(handoff.id);
    expect(failed.execution).toMatchObject({
      status: 'failed',
      sessionId,
      error: '模型请求频率超限，本次任务未完成。',
      diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT', retry: 5, maxRetries: 5 },
    });
    expect(failed.execution.error).not.toContain('private');
    expect(createCalls).toBe(1);
    expect(promptCalls).toBe(1);
    await executor.dispose();

    closeStore(store);
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.getHandoff(handoff.id).execution.diagnostic).toEqual({
      reasonKind: 'error', code: 'RATE_LIMIT', retry: 5, maxRetries: 5,
    });
    const refreshCalls = { create: 0, prompt: 0, follow: 0 };
    const noRetryController = {
      async create() { refreshCalls.create += 1; throw new Error('unexpected create'); },
      async prompt() { refreshCalls.prompt += 1; throw new Error('unexpected prompt'); },
      async *follow() { refreshCalls.follow += 1; },
    };
    const afterRestart = new HandoffExecutor({ store: reopened, sessionController: noRetryController, cwd: 'C:\\workbench\\sessions' });
    expect((await afterRestart.refresh(handoff.id)).execution.status).toBe('failed');
    expect(refreshCalls).toEqual({ create: 0, prompt: 0, follow: 0 });
    await afterRestart.dispose();
  });

  it('migrates old handoffs without diagnostics and clears diagnostics on claim and success', async () => {
    const { store, stateDir } = openStore();
    const { handoff } = await createHandoff(store);
    const databasePath = store.databasePath;
    closeStore(store);
    const legacy = new DatabaseSync(databasePath);
    legacy.exec('ALTER TABLE workbench_handoffs DROP COLUMN execution_diagnostic_json');
    legacy.close();

    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    expect(migrated.getHandoff(handoff.id).execution.diagnostic).toBeNull();
    migrated.db.prepare('UPDATE workbench_handoffs SET execution_diagnostic_json=? WHERE id=?')
      .run(JSON.stringify({ reasonKind: 'error', code: 'RATE_LIMIT', retry: 5, maxRetries: 5 }), handoff.id);
    expect(migrated.claimHandoffExecution(handoff.id, 'retry-request').claimed).toBe(true);
    expect(migrated.getHandoff(handoff.id).execution.diagnostic).toBeNull();

    const sessionId = 'session-diagnostics-success';
    migrated.setHandoffSession(handoff.id, sessionId);
    migrated.markHandoffRunning(handoff.id);
    migrated.db.prepare('UPDATE workbench_handoffs SET execution_diagnostic_json=? WHERE id=?')
      .run(JSON.stringify({ reasonKind: 'error', code: 'RATE_LIMIT', retry: 5, maxRetries: 5 }), handoff.id);
    migrated.completeHandoffExecution(handoff.id, sessionId, { summary: '完成', metrics: [] });
    expect(migrated.getHandoff(handoff.id).execution.diagnostic).toBeNull();
  });

  it('updates Agent profile fields while preserving omitted organization config and frozen snapshots', async () => {
    const { store } = openStore();
    const card = store.saveCard({ title: '项目卡', projectName: '项目甲' });
    const position = store.org.createPosition({ name: '岗位甲', description: '既有岗位' });
    const skill = store.org.createSkill({ name: '技能甲', description: '既有技能' });
    const manager = await store.org.createAgent({ name: '负责人', description: '', projectName: '项目甲' });
    const agent = await store.org.createAgent({
      name: '旧名称', description: '旧职责', projectName: '项目甲',
      positionId: position.id, skillIds: [skill.id], managerId: manager.id, roleLabel: '执行角色',
    });
    const oldHandoff = store.createHandoff({ requestId: '7d6aa29b-50d6-4a30-b832-60cf58e47afb', goal: '旧快照', cardId: card.id, agentId: agent.id });

    const dto = { id: agent.id, name: '新名称', description: '新职责' };
    expect(updateAgentInput().parse(dto)).toEqual(dto);
    expect(updateAgentInput().parse({ ...dto, projectName: '项目甲' })).toMatchObject({ ...dto, projectName: '项目甲' });
    const updated = await store.updateAgent(dto);
    expect(updated).toMatchObject({
      name: '新名称', description: '新职责', projectName: '项目甲',
      positionId: position.id, skillIds: [skill.id], managerId: manager.id, roleLabel: '执行角色',
    });
    expect(() => store.updateAgent({ ...dto, id: 'missing-agent' })).toThrow('Agent 不存在');
    expect(updateAgentInput().parse({ ...dto, managerId: null })).toEqual({ ...dto, managerId: null });
    expect(agentInput().parse({ name: '下属', managerId: manager.id })).toMatchObject({ name: '下属', managerId: manager.id });
    expect(() => updateAgentInput().parse({ ...dto, managerId: null, roleLabel: '不可写入' })).toThrow();

    const newHandoff = store.createHandoff({ requestId: 'eb0e3d60-4867-4c0d-8b0c-1aafc0c138aa', goal: '新快照', cardId: card.id, agentId: agent.id });
    expect(store.getHandoff(oldHandoff.id).snapshot.agent).toMatchObject({ name: '旧名称', description: '旧职责' });
    expect(newHandoff.snapshot.agent).toMatchObject({ name: '新名称', description: '新职责' });

    const calls = [];
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const remote = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    const remotelyUpdated = await remote.updateAgent({ id: agent.id, name: '远端名称', description: '远端职责', managerId: null });
    calls.push(remotelyUpdated.name);
    expect(calls).toEqual(['远端名称']);
    expect(remotelyUpdated.managerId).toBeNull();
    expect(store.getHandoff(oldHandoff.id).snapshot.agent).toMatchObject({ name: '旧名称', description: '旧职责' });
  });

  it('lets only the Owner edit role and skill catalogs, freezes assignments into new handoffs, and keeps older task context stable', async () => {
    const { store } = openStore();
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    const nonOwner = new Service({ invocation: { peer: { principal: { kind: 'agent' } } } }, store, {});

    await expect(nonOwner.getWorkspace()).rejects.toThrow('owner-required');
    await expect(nonOwner.createPosition({ name: '不可写岗位' })).rejects.toThrow('owner-required');
    await expect(nonOwner.createSkill({ name: '不可写技能' })).rejects.toThrow('owner-required');
    await expect(owner.invokeBrowserBridge('createPosition', [{ name: '不能经Bridge写' }])).rejects.toThrow('unknown-browser-bridge-method');

    const workspace = await owner.getWorkspace();
    expect(workspace.organizationCatalog).toMatchObject({ positions: expect.any(Array), skills: expect.any(Array), samplePositions: expect.any(Array), sampleSkills: expect.any(Array) });
    const position = await owner.createPosition({ name: '资料分析', description: '逐步检查数据并列出证据。', isTemplate: true });
    const skillA = await owner.createSkill({ name: '表格整理', description: '整理字段与口径。' });
    const skillB = await owner.createSkill({ name: '来源核对', description: '核验数字的来源。' });
    const savedCatalog = (await owner.getWorkspace()).organizationCatalog;
    expect(savedCatalog.positions).toContainEqual(position);
    expect(savedCatalog.skills).toEqual(expect.arrayContaining([skillA, skillB]));
    expect(agentInput().parse({ name: 'Schema agent', positionId: position.id, skillIds: [skillA.id, skillB.id] })).toMatchObject({ positionId: position.id, skillIds: [skillA.id, skillB.id] });
    expect(updateAgentInput().parse({ id: 'schema-agent', name: 'Schema agent', description: '', positionId: null, skillIds: [] })).toMatchObject({ positionId: null, skillIds: [] });
    expect(() => agentInput().parse({ name: 'Schema agent', positionId: 'position-missing', skillIds: [''] })).toThrow();
    const card = store.saveCard({ title: '合成D030卡', projectName: '合成项目', description: '只用于测试。' });
    const agent = await owner.createAgent({ name: '合成分析员', description: '按交办计算。', projectName: '合成项目', positionId: position.id, skillIds: [skillA.id, skillB.id] });
    expect(agent).toMatchObject({ positionId: position.id, skillIds: [skillA.id, skillB.id] });
    const old = store.createHandoff({ requestId: '7b0a7284-51e1-4fd2-9695-9013291d2a71', goal: '保留旧岗位技能', cardId: card.id, agentId: agent.id });
    const oldPrompt = buildExecutionPrompt(old.snapshot, '当前Markdown指令');
    expect(old.snapshot.agent.position).toMatchObject({ id: position.id, name: '资料分析', description: '逐步检查数据并列出证据。' });
    expect(old.snapshot.agent.skills.map((item) => item.id)).toEqual([skillA.id, skillB.id]);

    const renamed = await owner.updatePosition({ id: position.id, name: '新岗位名', description: '更新后的说明。', isTemplate: true });
    const revisedSkill = await owner.updateSkill({ id: skillA.id, name: '更新技能名', description: '更新后的技能说明。' });
    const preserved = await owner.updateAgent({ id: agent.id, name: agent.name, description: agent.description, projectName: agent.projectName });
    expect(preserved).toMatchObject({ positionId: position.id, skillIds: [skillA.id, skillB.id] });
    await expect(owner.updateAgent({ id: agent.id, name: agent.name, description: agent.description, positionId: 'missing-position' })).rejects.toThrow();
    const next = store.createHandoff({ requestId: '364449ca-2d39-4acc-9773-1e5447cbe25d', goal: '使用新岗位技能', cardId: card.id, agentId: agent.id });
    expect(next.snapshot.agent.position).toMatchObject({ id: renamed.id, name: '新岗位名', description: '更新后的说明。' });
    expect(next.snapshot.agent.skills.find((item) => item.id === skillA.id)).toMatchObject({ name: '更新技能名', description: '更新后的技能说明。' });
    expect(buildExecutionPrompt(next.snapshot)).toContain('更新后的说明。');
    expect(buildExecutionPrompt(next.snapshot)).toContain('更新后的技能说明。');
    expect(oldPrompt).toContain('逐步检查数据并列出证据。');
    expect(oldPrompt).toContain('整理字段与口径。');
    expect(oldPrompt).not.toContain('更新后的说明。');
    expect(oldPrompt).not.toContain('更新后的技能说明。');
    expect(oldPrompt).toContain('当前Markdown指令');
    expect(oldPrompt).toContain('工具权限不因岗位说明扩大');
    expect(store.getNativeTextAuthorization(old.id)).toBeNull();
    const legacySnapshot = structuredClone(old.snapshot);
    delete legacySnapshot.agent.position;
    delete legacySnapshot.agent.skills;
    const legacyPrompt = buildExecutionPrompt(legacySnapshot);
    expect(legacyPrompt).not.toContain('冻结岗位说明');
    expect(legacyPrompt).not.toContain('冻结技能说明');
  });

  it('persists skill sources and retirement without rewriting frozen handoffs or creating new associations', async () => {
    const { store, stateDir } = openStore();
    const legacy = store.createSkill({ name: '旧目录技能' });
    expect(legacy).not.toHaveProperty('catalog');
    const source = { status: 'active', sourceKind: 'reference', version: 'v1',
      sourceUrl: 'https://example.com/skills/source', fingerprint: 'a'.repeat(64), license: 'MIT',
      applicability: '校对报表', requirements: '已批准的只读材料' };
    const input = skillInput().parse({ name: '报表校对', description: '保留来源', catalog: source });
    const skill = store.createSkill(input);
    const card = store.saveCard({ title: '技能目录样例', projectName: '合成项目' });
    const agent = await store.createAgent({ name: '已有引用成员', projectName: card.projectName, skillIds: [skill.id, legacy.id] });
    const old = store.createHandoff({ requestId: '7c36b16e-2cf7-4285-967d-b278fbe0191e', goal: '旧任务', cardId: card.id, agentId: agent.id });
    expect(old.snapshot.agent.skills).toEqual(expect.arrayContaining([expect.objectContaining({ id: skill.id }), legacy]));
    expect(old.snapshot.agent.skills.find((item) => item.id === skill.id)).not.toHaveProperty('catalog');
    const disabled = store.updateSkill({ ...input, id: skill.id, catalog: { ...source, status: 'disabled' } });
    expect(disabled).toMatchObject({ updatedAt: skill.updatedAt, catalog: { ...source, status: 'disabled' } });
    expect(store.getOrganizationCatalog({ includeSkillDetails: true }).skills).toContainEqual(disabled);
    expect(store.getOrganizationCatalog().skills.map((item) => item.id)).toEqual([legacy.id]);
    const catalog = store.getOrganizationCatalog({ includeSkillDetails: true }).skills;
    expect(inspectAgentPresetSkills([skill.name], catalog)).toEqual([{ name: skill.name, status: 'disabled' }]);
    expect(resolveAgentPresetSkills([skill.name, legacy.name], catalog)).toEqual({ skillIds: [legacy.id], unresolvedSkills: [skill.name] });
    await expect(store.createAgent({ name: '不能新加停用技能', skillIds: [skill.id] })).rejects.toThrow('技能已停用');
    const saved = await store.updateAgent({ id: agent.id, name: agent.name, description: agent.description, skillIds: [skill.id, legacy.id] });
    expect(saved.skillIds).toEqual([skill.id, legacy.id]);
    const next = store.createHandoff({ requestId: '680e468e-3628-4ee4-8d30-0ff11c1bbc8e', goal: '新任务', cardId: card.id, agentId: agent.id });
    expect(next.snapshot.agent.skills).toEqual([legacy]);
    expect(() => store.updateSkill({ ...input, id: skill.id, catalog: { ...source, sourceUrl: 'https://example.com/?token=synthetic' } })).toThrow('HTTPS');
    expect(() => store.updateSkill({ ...input, id: skill.id, catalog: { ...source, fingerprint: 'invalid' } })).toThrow('SHA-256');
    closeStore(store);
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.getOrganizationCatalog({ includeSkillDetails: true }).skills).toContainEqual(disabled);
    expect(reopened.getHandoff(old.id).snapshot).toEqual(old.snapshot);
    await reopened.updateAgent({ id: agent.id, name: agent.name, description: agent.description, skillIds: [legacy.id] });
    await expect(reopened.updateAgent({ id: agent.id, name: agent.name, description: agent.description, skillIds: [skill.id] })).rejects.toThrow('技能已停用');
    const active = reopened.updateSkill({ ...input, id: skill.id });
    expect(active.catalog.status).toBe('active');
    const restored = await reopened.updateAgent({ id: agent.id, name: agent.name, description: agent.description, skillIds: [skill.id] });
    expect(restored.skillIds).toEqual([skill.id]);
  });

  it('creates and edits direct manager links through OrgConfigService, preserving omitted links and reloading them', async () => {
    const { store, stateDir } = openStore();
    const chief = await store.createAgent({ name: '配置负责人' });
    const worker = await store.createAgent({ name: '配置成员', managerId: chief.id });
    expect(worker.managerId).toBe(chief.id);

    const renamed = await store.updateAgent({ id: worker.id, name: '成员新名', description: '成员职责' });
    expect(renamed.managerId).toBe(chief.id);
    const unlinked = await store.updateAgent({ id: worker.id, name: renamed.name, description: renamed.description, managerId: null });
    expect(unlinked.managerId).toBeNull();
    const relinked = await store.updateAgent({ id: worker.id, name: unlinked.name, description: unlinked.description, managerId: chief.id });
    expect(relinked.managerId).toBe(chief.id);

    closeStore(store);
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.listAgents().find((agent) => agent.id === worker.id).managerId).toBe(chief.id);
  });

  it('rejects unknown, self, and cyclic manager links without changing stored relationships', async () => {
    const { store } = openStore();
    const root = await store.createAgent({ name: '关系根' });
    const middle = await store.createAgent({ name: '关系中层', managerId: root.id });
    const leaf = await store.createAgent({ name: '关系叶层', managerId: middle.id });
    const before = store.listAgents().map(({ id, managerId }) => ({ id, managerId }));

    await expect(store.createAgent({ name: '未知上级', managerId: 'absent-manager' })).rejects.toThrow('未知的直属上级');
    await expect(store.updateAgent({ id: middle.id, name: middle.name, description: middle.description, managerId: 'absent-manager' })).rejects.toThrow('未知的直属上级');
    await expect(store.updateAgent({ id: middle.id, name: middle.name, description: middle.description, managerId: middle.id })).rejects.toThrow('自己的直属上级');
    await expect(store.updateAgent({ id: root.id, name: root.name, description: root.description, managerId: leaf.id })).rejects.toThrow('形成组织环');
    expect(store.listAgents().map(({ id, managerId }) => ({ id, managerId }))).toEqual(before);
  });
});
