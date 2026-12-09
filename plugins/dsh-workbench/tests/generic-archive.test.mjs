import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';

import { createGenericArchive } from '../src/host/generic-archive.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { completedWorkflowDeliverySummary, latestAcceptedWorkflowDelivery } from '../src/shared/workflow-delivery-acceptance.mjs';

const temporary = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture({ binding = { root: null, identityValid: true } } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'generic-archive-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  await fs.mkdir(stateDir);
  const handoffs = [{ id: 'task-1', goal: '合成目标 C:\\synthetic\\private', cardId: 'card-1', createdAt: '2026-11-27T00:00:00.000Z', execution: { status: 'completed', error: 'C:\\synthetic\\private' } }];
  const cards = [{ id: 'card-1', projectName: '合成项目' }];
  const agents = [];
  const progress = [{ projectName: '合成项目', businessStatus: 'paused', lastProgressDate: '2026-11-26', lastProgressNote: '合成进展', statusReason: '' }];
  const targets = [{ id: 'target-1', status: 'pending_attribution', goal: '待归属长目标，不复制全文' }];
  const store = {
    org: { listAgents: () => agents },
    listHandoffs: () => handoffs,
    listCards: () => cards,
    listProjectProgress: () => progress,
    listUnassignedTargets: ({ includeHandoffIds } = {}) => targets.map(target => includeHandoffIds ? target : { ...target, handoffId: undefined }),
    getHandoff: (id) => handoffs.find((item) => item.id === id) ?? null,
  };
  const currentBinding = { ...binding };
  const archiveWorkspace = {
    getArchiveLocation: async () => currentBinding,
    createPersonalArchive: vi.fn(async () => ({ root: path.join(base, 'personal'), created: true, bindingId: 'personal-fixture' })),
  };
  return { base, stateDir, store, cards, agents, handoffs, targets, currentBinding, archiveWorkspace, service: createGenericArchive({ store, stateDir, archiveWorkspace }) };
}

describe('generic collaboration archive', () => {
  it('creates a local Markdown projection when no archive is bound and refreshes task and project state', async () => {
    const { service, stateDir, handoffs } = await fixture();
    const state = await service.getState();
    expect(state.status).toBe('ready');
    const taskFile = state.files.find((item) => item.path.startsWith('02-任务档案/'));
    expect(taskFile).toBeTruthy();
    expect(taskFile.title).toBe('任务 合成目标 [本机路径已省略]');
    const task = await service.previewFile({ path: taskFile.path });
    expect(task.task).toEqual({ id: 'task-1', cardId: 'card-1' });
    expect(task.content).toContain('任务编号：task-1');
    expect(task.content).toContain('合成目标');
    expect(task.content).toContain('[本机路径已省略]');
    expect(task.content).not.toContain('synthetic\\private');
    expect(task.content).not.toContain('异常：');
    handoffs.push({ ...handoffs[0], id: 'different-task' });
    await fs.writeFile(path.join(stateDir, 'generic-collaboration-archive', taskFile.path),
      task.content.replace('任务编号：task-1', '任务编号：different-task'));
    expect((await service.previewFile({ path: taskFile.path })).task).toBeUndefined();
    const project = state.files.find((item) => item.path.startsWith('02-项目档案/'));
    const projectContent = (await service.previewFile({ path: project.path })).content;
    expect(projectContent).toContain('业务状态：暂停');
    expect(projectContent).not.toContain('合成进展');
    const taskIndex = (await service.previewFile({ path: '00-入口/02-任务索引.md' })).content;
    expect(taskIndex).toContain('../02-任务档案/');
    expect(state.preference).toBe('');
    expect((await service.previewFile({ path: '01-个人档案/02-AI协作偏好.md' })).content).toContain('尚未保存长期偏好');
    expect((await service.previewFile({ path: '00-入口/04-待归属目标.md' })).content).toContain('target-1');
    expect(await fs.stat(path.join(stateDir, 'generic-collaboration-archive', 'README.md'))).toBeTruthy();
    await expect(service.previewFile({ path: '../outside.md' })).rejects.toThrow('generic-archive-file-invalid');
  });

  it('keeps same-name operating project files, progress and task links separate after rename', async () => {
    const { service, store, cards, handoffs } = await fixture();
    cards.push({ id: 'card-2', projectName: cards[0].projectName });
    handoffs.push({ ...handoffs[0], id: 'task-2', cardId: 'card-2', goal: '乙项目任务' });
    store.listRegisteredOperatingProjectCardIds = () => ['card-1', 'card-2'];
    store.listProjectProgress = () => [
      { projectCardId: 'card-1', projectName: cards[0].projectName, businessStatus: 'blocked' },
      { projectCardId: 'card-2', projectName: cards[1].projectName, businessStatus: 'paused' },
    ];

    const before = (await service.getState()).files.filter(file => file.path.startsWith('02-项目档案/'));
    expect(before).toHaveLength(2);
    const [first, second] = [...before].sort((a, b) => a.path.localeCompare(b.path));
    const read = async file => (await service.previewFile({ path: file.path })).content;
    expect(await read(first)).toContain('业务状态：阻塞');
    expect(await read(first)).not.toContain('乙项目任务');
    expect(await read(second)).toContain('业务状态：暂停');
    expect(await read(second)).toContain('乙项目任务');
    expect(await read(second)).not.toContain('合成目标');

    cards[0].projectName = '甲项目改名';
    const after = (await service.getState()).files.filter(file => file.path.startsWith('02-项目档案/'));
    expect(after.map(file => file.path).sort()).toEqual(before.map(file => file.path).sort());
    expect(await read(first)).toContain('# 项目 甲项目改名');
    expect(await read(first)).toContain('业务状态：阻塞');
  });

  it('writes readable and literal task and project links in portable Markdown', async () => {
    const { service, store, handoffs } = await fixture();
    handoffs[0].goal = '整理 [方案] **Q4** <草稿> &amp;\n复核内容';
    store.listCards()[0].projectName = '合成 [项目] ![备注]';
    const state = await service.getState();
    const task = state.files.find(file => file.path.startsWith('02-任务档案/')).path;
    const project = state.files.find(file => file.path.startsWith('02-项目档案/')).path;
    const render = async path => renderToStaticMarkup(createElement(ReactMarkdown, null, (await service.previewFile({ path })).content));
    for (const source of ['00-入口/02-任务索引.md', project]) {
      const html = await render(source);
      expect(html.match(/<a href=/gu)).toHaveLength(1);
      expect(html).toContain('>整理 [方案] **Q4** &lt;草稿&gt; &amp;amp; 复核内容</a> · 已完成');
      expect(html).toContain(encodeURI('../' + task));
    }
    const projectIndex = await render('00-入口/03-项目索引.md');
    expect(projectIndex.match(/<a href=/gu)).toHaveLength(1);
    expect(projectIndex).toContain('>合成 [项目] ![备注]</a>');
    expect(projectIndex).toContain(encodeURI('../' + project));
    expect((await service.previewFile({ path: task })).task).toEqual({ id: 'task-1', cardId: 'card-1' });
  });

  it('keeps larger indexes readable while limiting other archive files', async () => {
    const { service, stateDir, currentBinding } = await fixture();
    const state = await service.getState();
    const project = state.files.find(file => file.path.startsWith('02-项目档案/')).path;
    const root = path.join(stateDir, 'generic-collaboration-archive');
    const index = '00-入口/02-任务索引.md';
    const content = '# 工作台任务索引\n\n' + Array.from({ length: 1400 }, (_, i) =>
      `- [${'整理样例任务'.repeat(7)}${i}](../02-任务档案/${'0'.repeat(34)}${i}.md) · 已完成\n`).join('');
    expect(Buffer.byteLength(content)).toBeGreaterThan(256 * 1024);
    await Promise.all([index, project].map(file => fs.writeFile(path.join(root, file), content)));
    Object.assign(currentBinding, { root: path.join(stateDir, 'synthetic-personal'), identityValid: true });
    expect((await service.getState()).status).toBe('ready');
    expect((await service.previewFile({ path: index })).content).toBe(content);
    await fs.writeFile(path.join(root, 'README.md'), content);
    expect((await service.getState()).status).toBe('unavailable');
  });

  it('projects saved targets into the correct task and project stages without listing created tasks twice', async () => {
    const { service, cards, agents, targets } = await fixture();
    const pendingFile = '00-入口/04-待归属目标.md';
    const state = await service.getState();
    expect(state.files.find(file => file.path === pendingFile)?.title).toBe('待安排的目标');
    expect((await service.previewFile({ path: 'README.md' })).content).toContain(`[待安排的目标](${pendingFile})`);
    const projectFile = state.files.find(file => file.path.startsWith('02-项目档案/')).path;
    const read = async path => (await service.previewFile({ path })).content;
    expect(await read(pendingFile)).toContain('待选业务卡片');
    expect(await read(projectFile)).not.toContain('待安排的目标');

    Object.assign(targets[0], { cardId: 'card-1', status: 'associated' });
    targets.push({ id: 'target-2', cardId: 'card-1', handoffId: 'task-1', status: 'associated', goal: '已进入任务的独立标题' });
    targets.push({ id: 'target-3', status: 'pending_attribution', goal: '整理记录 密码：synthetic-example-token' });
    await service.getState();
    const pending = await read(pendingFile);
    expect(pending).toContain('待设置负责人 · 合成项目');
    expect(pending).toContain('待选业务卡片');
    expect(pending).toContain('密码：[已省略]');
    expect(pending).not.toMatch(/target-2|synthetic-example-token|associated|pending_attribution/u);
    const project = await read(projectFile);
    expect(project).toContain('待设置负责人 · 合成项目 · 目标编号 target-1');
    expect(project).not.toMatch(/target-2|target-3/u);
    expect(project).toContain('task-1');
    cards[0].responsibleAgentId = 'owner-1';
    agents.push({ id: 'owner-1', status: 'enabled', projectName: '其他项目' });
    await service.getState();
    expect(await read(pendingFile)).toContain('待更换负责人 · 合成项目');
    agents[0].projectName = '合成项目';
    await service.getState();
    expect(await read(pendingFile)).toContain('待创建交办 · 合成项目');
    expect(await read(projectFile)).toContain('待创建交办 · 合成项目 · 目标编号 target-1');
    expect(await read('01-个人档案/03-使用习惯观察.md')).toContain('已保存的目标：3\n- 待安排的目标：2');
    expect(await read('01-个人档案/02-AI协作偏好.md')).toContain('尚未保存长期偏好');
  });

  it('refreshes the task and project archive from the saved workflow acceptance without copying results', async () => {
    const { stateDir } = await fixture();
    const store = new WorkbenchStore(stateDir);
    try {
      const archiveWorkspace = createArchiveWorkspace({ store, stateDir });
      createUnassignedTargetHandoffService(store);
      const projectName = '合成验收项目';
      const provisional = store.saveCard({ title: '合成验收卡片', projectName });
      const agent = await store.createAgent({ name: '合成负责人', description: '负责隔离样例交付', projectName });
      const card = store.saveCard({ ...provisional, responsibleAgentId: agent.id });
      const parent = store.createHandoff({ requestId: randomUUID(), goal: '回看手动交付的样例',
        cardId: card.id, agentId: agent.id });
      const goalWorkflow = createGoalWorkflowService(store);
      const archive = createGenericArchive({ store, stateDir, archiveWorkspace, goalWorkflow });
      const planned = goalWorkflow.update({ handoffId: parent.id, action: 'plan',
        steps: [{ title: '整理清单', acceptance: '三项均可阅读' }] });
      const state = await archive.getState();
      expect(state.status).toBe('ready');
      const task = state.files.find(file => file.title === '任务 回看手动交付的样例').path;
      const project = state.files.find(file => file.title === '项目 合成验收项目').path;
      const index = '00-入口/02-任务索引.md';
      const read = async file => (await archive.previewFile({ path: file })).content;
      const expectStatus = async (status) => {
        expect(await read(task)).toContain(`任务状态：${status}`);
        expect(await read(index)).toContain(`[回看手动交付的样例](../${task}) · ${status}`);
        expect(await read(project)).toContain(`[回看手动交付的样例](../${task}) · ${status}`);
      };
      await expectStatus('步骤待派发');
      expect(await read(task)).toContain('查看分工与进度：');
      const stepId = planned.steps[0].id;
      const input = { handoffId: parent.id, stepId };
      goalWorkflow.update({ ...input, action: 'dispatch' });
      await archive.getState();
      await expectStatus('子任务待启动');
      goalWorkflow.update({ ...input, action: 'submit', summary: '只保留在工作台的样例成果' });
      await archive.getState();
      await expectStatus('交付待复核');
      goalWorkflow.update({ ...input, action: 'review', decision: 'rework', note: '只保留在工作台的返工要求' });
      await archive.getState();
      await expectStatus('步骤待返工');
      goalWorkflow.update({ ...input, action: 'dispatch' });
      goalWorkflow.update({ ...input, action: 'submit', summary: '只保留在工作台的返工成果' });
      const reviewed = goalWorkflow.update({ ...input, action: 'review', decision: 'accept', note: '合成复核记录' });
      await archive.getState();
      await expectStatus('待你验收');

      const attempt = reviewed.steps[0].attempts.at(-1);
      goalWorkflow.recordDeliveryAcceptance({ ...input, attempt: attempt.attempt, resultDigest: attempt.resultDigest,
        note: '只保留在工作台的验收小结' });
      expect(store.getHandoff(parent.id).execution.status).toBe('pending');
      await archive.getState();
      const acceptedTask = await read(task);
      expect(acceptedTask).toContain('任务状态：已验收');
      expect(acceptedTask).toContain('验收进度：1 / 1 个步骤');
      expect(acceptedTask).toContain('最近验收时间：');
      expect(acceptedTask).toContain('回看交付：在交办台打开原任务');
      expect(acceptedTask).not.toMatch(/只保留在工作台|等待启动|合成复核记录/);
      await expectStatus('已验收');

      goalWorkflow.update({ handoffId: parent.id, action: 'archive' });
      await archive.getState();
      expect(await read(task)).toContain('任务状态：已验收');
    } finally {
      store.close();
    }
  });

  it('locates the most recent matching receipt across completed workflow steps', () => {
    const resultDigest = 'a'.repeat(64);
    const step = (id, attempt, acceptedAt, receiptDigest = resultDigest) => {
      const review = { decision: 'accept' };
      const result = { summary: id };
      return { id, status: 'accepted', attempt, review, result,
        attempts: [{ attempt, review, result, resultDigest, deliveryAcceptance: { acceptedAt, resultDigest: receiptDigest } }] };
    };
    const acceptedAt = '2026-11-28T02:00:00Z';
    const workflow = { handoffId: 'task-1', status: 'complete', steps: [
      step('latest', 2, acceptedAt),
      step('older', 1, '2026-11-28T01:00:00Z'),
      step('mismatched', 1, '2026-11-28T03:00:00Z', 'b'.repeat(64)),
    ] };
    expect(latestAcceptedWorkflowDelivery(workflow)).toEqual({ stepId: 'latest', attempt: 2, acceptedAt });
    expect(completedWorkflowDeliverySummary(workflow)).toEqual({ handoffId: 'task-1', acceptedSteps: 2, totalSteps: 3, attempt: null, acceptedAt });
  });

  it('uses only the current ordinary-task review, without copying review or result content', async () => {
    const { stateDir } = await fixture();
    const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    try {
      const archiveWorkspace = createArchiveWorkspace({ store, stateDir });
      createUnassignedTargetHandoffService(store);
      const card = store.saveCard({ title: '普通验收卡片', projectName: '普通验收项目' });
      const agent = await store.createAgent({ name: '合成执行人', projectName: card.projectName });
      const handoff = store.createHandoff({ requestId: randomUUID(), goal: '整理样例清单', cardId: card.id, agentId: agent.id });
      const sessionId = `session-${randomUUID()}`;
      store.claimHandoffExecution(handoff.id, `request-${randomUUID()}`);
      store.setHandoffSession(handoff.id, sessionId);
      store.markHandoffRunning(handoff.id);
      store.completeHandoffExecution(handoff.id, sessionId, { summary: '仅工作台可见的初稿', metrics: [] });
      const archive = createGenericArchive({ store, stateDir, archiveWorkspace });
      const refresh = async (status, expectedLookup = false) => {
        const state = await archive.getState();
        expect(state.status).toBe('ready');
        const task = state.files.find(file => file.title === '任务 整理样例清单').path;
        const project = state.files.find(file => file.title === '项目 普通验收项目').path;
        const read = async file => (await archive.previewFile({ path: file })).content;
        const content = await read(task);
        expect(content).toContain(`任务状态：${status}\n`);
        expect(content.includes('回看交付：')).toBe(expectedLookup);
        expect(content).not.toContain('仅工作台');
        expect(await read('00-入口/02-任务索引.md')).toContain(`[整理样例清单](../${task}) · ${status}`);
        expect(await read(project)).toContain(`[整理样例清单](../${task}) · ${status}`);
      };
      await refresh('已完成');
      const request = store.createReviewRequest({ handoffId: handoff.id, risk: 'ordinary',
        rationale: '仅工作台可见的复核原因', authorizationRef: '仅工作台可见的授权参考' });
      await refresh('待独立复核', true);
      store.createReviewRequest({ handoffId: handoff.id, risk: 'important', escalateRequestId: request.id, rationale: '仅工作台可见的验收原因' });
      await refresh('待你验收', true);
      store.decideReviewRequest({ id: request.id, decision: 'accept', reason: '仅工作台可见的验收确认' });
      await refresh('已验收', true);

      store.db.prepare('UPDATE workbench_handoffs SET execution_result_json=? WHERE id=?')
        .run(JSON.stringify({ summary: '仅工作台可见的第二稿', metrics: [] }), handoff.id);
      expect(store.listReviewRequests()[0].resultBinding).toBe('stale');
      await refresh('已完成');
      const replacement = store.createReviewRequest({ handoffId: handoff.id, risk: 'important', rationale: '仅工作台可见的重提原因',
        expectedResultDigest: store.readReviewableResult(handoff.id).resultDigest });
      await refresh('待你验收', true);
      store.decideReviewRequest({ id: replacement.id, decision: 'reject', reason: '仅工作台可见的退回说明' });
      await refresh('验收未通过', true);
    } finally {
      store.close();
    }
  });

  it('leaves an uncreated generic archive empty when a usable personal archive is bound', async () => {
    const { service, stateDir } = await fixture({ binding: { root: 'C:\\synthetic\\personal', bindingId: 'synthetic', identityValid: true } });
    expect(await service.getState()).toEqual({ status: 'empty', files: [], preference: '' });
    await expect(fs.stat(path.join(stateDir, 'generic-collaboration-archive'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the local archive as the source after a personal archive is bound', async () => {
    const { service, handoffs, currentBinding } = await fixture();
    const initial = await service.getState();
    const oldTask = initial.files.find((item) => item.path.startsWith('02-任务档案/'));
    const oldProject = initial.files.find((item) => item.path.startsWith('02-项目档案/'));
    handoffs.push({ id: 'task-late', goal: '未写入通用副本的后续任务', cardId: 'card-1', createdAt: '2026-11-27T01:00:00.000Z', execution: { status: 'completed' } });
    Object.assign(currentBinding, { root: 'C:\\synthetic\\personal', bindingId: 'synthetic', identityValid: true });
    expect(await service.recordUsage({ handoffId: 'task-late', source: 'manual' })).toEqual({ recorded: false, reason: 'personal-archive-bound' });
    await service.savePreference({ preference: '仅更新我明确确认的偏好' });
    const bound = await service.getState();
    expect(bound.status).toBe('ready');
    expect(bound.files.some((item) => item.path === oldTask.path)).toBe(true);
    expect(bound.files.some((item) => item.title.includes('task-late'))).toBe(false);
    expect((await service.previewFile({ path: oldProject.path })).content).toContain('项目 合成项目');
  });

  it('stores only explicitly saved preference and records successful handoff usage once', async () => {
    const { service } = await fixture();
    await service.getState();
    expect(await service.recordUsage({ handoffId: 'task-1', source: 'ceo' })).toEqual({ recorded: true, duplicate: false });
    expect(await service.recordUsage({ handoffId: 'task-1', source: 'ceo' })).toEqual({ recorded: true, duplicate: true });
    expect(await service.recordUsage({ handoffId: 'task-1', source: 'manual' })).toEqual({ recorded: true, duplicate: true });
    expect((await service.previewFile({ path: '01-个人档案/03-使用习惯观察.md' })).content).toContain('CEO 交办成功保存：1 次');
    expect((await service.previewFile({ path: '01-个人档案/03-使用习惯观察.md' })).content).toContain('手动交办成功保存：0 次');
    const saved = await service.savePreference({ preference: '请用中文汇报' });
    expect(saved).toEqual({ saved: true, preference: '请用中文汇报' });
    expect((await service.previewFile({ path: '01-个人档案/02-AI协作偏好.md' })).content).toContain('请用中文汇报');
    expect((await service.previewFile({ path: '01-个人档案/03-使用习惯观察.md' })).content).toContain('仅表示观察');
  });

  it('creates a generic fallback for a missing or unreadable bound archive and never auto-creates a personal archive', async () => {
    const { service, archiveWorkspace } = await fixture({ binding: { root: 'C:\\synthetic\\lost', bindingId: 'bad', identityValid: false } });
    expect((await service.getState()).status).toBe('ready');
    expect(archiveWorkspace.createPersonalArchive).not.toHaveBeenCalled();
  });

  it('passes personal archive data to the existing workspace service only when explicitly called', async () => {
    const { service, archiveWorkspace } = await fixture();
    const input = { background: 'b', preference: null, goal: '', status: 's', bounds: null, project: 'p' };
    expect(await service.createPersonalArchive(input)).toEqual(expect.objectContaining({ created: true, bindingId: 'personal-fixture' }));
    expect(archiveWorkspace.createPersonalArchive).toHaveBeenCalledOnce();
    await expect(service.createPersonalArchive({ ...input, extra: 'x' })).rejects.toThrow('personal-archive-input-invalid');
  });

  it('recovers a lost personal archive response after reopening and only for its current readable binding', async () => {
    const { base, stateDir, store, service, archiveWorkspace, currentBinding } = await fixture();
    const requestId = randomUUID();
    const input = { background: 'b', preference: null, goal: '', status: 's', bounds: null, project: 'p' };
    const saved = { root: path.join(base, 'personal'), created: true, bindingId: randomUUID() };
    let finish;
    let persist;
    archiveWorkspace.createPersonalArchive.mockImplementationOnce((_, { beforeBind }) => new Promise(resolve => {
      persist = () => beforeBind(saved.bindingId);
      finish = resolve;
    }));
    expect(await service.getPersonalArchiveCreateReceipt(requestId)).toEqual({ status: 'unbound' });
    const write = service.createPersonalArchive(input, requestId);
    expect(await service.getPersonalArchiveCreateReceipt(requestId)).toEqual({ status: 'pending' });
    await expect(service.createPersonalArchive(input, requestId)).rejects.toThrow('personal-archive-request-already-used');
    await persist();
    const reopen = () => createGenericArchive({ store, stateDir, archiveWorkspace });
    expect(await reopen().getPersonalArchiveCreateReceipt()).toBeNull();
    expect(await reopen().getPersonalArchiveCreateReceipt(requestId)).toEqual({ status: 'unbound' });
    Object.assign(currentBinding, { root: saved.root, bindingId: saved.bindingId, identityValid: true });
    finish(saved);
    expect(await write).toEqual(saved);
    expect(archiveWorkspace.createPersonalArchive).toHaveBeenCalledOnce();

    const reopened = reopen();
    const recovered = { status: 'saved', ...saved, requestId };
    expect(await reopened.getPersonalArchiveCreateReceipt()).toEqual(recovered);
    expect(await reopened.getPersonalArchiveCreateReceipt(requestId)).toEqual(recovered);
    expect(await reopened.getPersonalArchiveCreateReceipt(randomUUID())).toEqual({ status: 'unconfirmed' });
    currentBinding.identityValid = false;
    expect(await reopened.getPersonalArchiveCreateReceipt(requestId)).toEqual({ status: 'unconfirmed' });
    Object.assign(currentBinding, { bindingId: randomUUID(), identityValid: true });
    expect(await reopened.getPersonalArchiveCreateReceipt()).toBeNull();
    expect(await reopened.getPersonalArchiveCreateReceipt(requestId)).toEqual({ status: 'unconfirmed' });
    currentBinding.bindingId = saved.bindingId;
    expect(await reopened.acknowledgePersonalArchiveCreateReceipt(randomUUID())).toEqual({ acknowledged: false });
    expect(await reopened.acknowledgePersonalArchiveCreateReceipt(requestId)).toEqual({ acknowledged: true });
    expect(await reopen().getPersonalArchiveCreateReceipt()).toBeNull();
    expect(await reopen().getPersonalArchiveCreateReceipt(requestId)).toEqual(recovered);
  });
});
