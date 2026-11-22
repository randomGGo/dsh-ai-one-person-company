import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';

const temporary = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-recovery-'));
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

async function createHandoff(store) {
  const card = store.saveCard({ title: '合成恢复卡片', projectName: '合成项目', description: '只计算给定数字' });
  store.saveMetric({ cardId: card.id, name: '今日新增播放量', value: null, unit: '次', period: '2026-11-03', sourceLabel: '合成输入' });
  const agent = await store.createAgent({ name: '合成计算员', description: '根据给定数值求和', projectName: '合成项目' });
  const handoff = store.createHandoff({
    requestId: '3d7f8a91-4c2e-4b6a-9f10-2a5d6e7f8b90',
    goal: '将17和25相加并回写42',
    cardId: card.id,
    agentId: agent.id,
  });
  return { cardId: card.id, handoff };
}

/** 事件构造器：严格按契约 turn/start 先于 user/message，source.rpcId 匹配，最后一条 assistant 才是最终 JSON。 */
const turnStart = (seq, turn) => ({ type: 'turn/start', seq, data: { turn } });
const userPrompt = (seq, rpcId) => ({ type: 'user/message', seq, data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'run' }] } });
const otherUser = (seq, rpcId) => userPrompt(seq, rpcId);
const assistantText = (seq, turn, text) => ({ type: 'assistant/message', seq, data: { turn, message: { content: [{ type: 'text', text }] } } });
const turnEnd = (seq, turn, kind = 'completed') => ({ type: 'turn/end', seq, data: { turn, reason: { kind } } });

const asRecord = (event) => ({ type: 'event', event });

async function prepareLiveRecovery(nextSnapshot) {
  const { store } = openStore();
  const { handoff } = await createHandoff(store);
  const requestId = 'synthetic-original-request';
  const sessionId = 'synthetic-original-session';
  const modelSelection = { source: 'agent', selection: { provider: 'synthetic', model: 'fixture' } };
  store.claimHandoffExecution(handoff.id, requestId);
  store.setHandoffSession(handoff.id, sessionId);
  store.setHandoffExecutionModelSelection(handoff.id, requestId, sessionId, modelSelection);
  store.markHandoffRunning(handoff.id);
  store.failHandoffExecution(handoff.id, 'synthetic interruption', 'interrupted');
  let finishValidation;
  const validation = new Promise((resolve) => { finishValidation = () => resolve(modelSelection); });
  let finishFollow;
  const history = new Promise((resolve) => { finishFollow = resolve; });
  const calls = { validation: 0, follow: 0, install: 0, release: 0, prompt: 0 };
  const agent = { id: sessionId, session: { id: sessionId }, ctx: { on() {
    calls.install += 1;
    return () => { calls.release += 1; };
  } } };
  const executor = new HandoffExecutor({ store, cwd: 'C:\\workbench\\sessions', agentRegistry: new Map([[sessionId, agent]]),
    createUserMessage: input => input, boundContextSummary: input => input,
    resolveExecutionModel: () => { calls.validation += 1; return validation; },
    sessionController: {
      async *follow() {
        calls.follow += 1;
        if (calls.follow === 1) await history;
        else if (nextSnapshot) yield nextSnapshot(handoff, requestId);
      },
      async prompt() { calls.prompt += 1; throw new Error('Recovery must not send a prompt'); },
    },
  });
  return { store, handoff, requestId, sessionId, executor, calls, finishValidation, finishFollow };
}

async function waitForStatus(store, handoffId, expected) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (store.getHandoff(handoffId).execution.status === expected) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`handoff 未在有限微任务内到达 ${expected}`);
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('long task recovery', () => {
  it('registers one live-session watch when concurrent refreshes pass the same pending model check', async () => {
    const { handoff, executor, calls, finishValidation, finishFollow } = await prepareLiveRecovery();
    try {
      const refreshes = [executor.refresh(handoff.id), executor.refresh(handoff.id)];
      expect(calls.validation).toBeGreaterThan(0);
      finishValidation();
      await Promise.all(refreshes);
      expect(calls.follow).toBe(1);
      expect(calls.install).toBeGreaterThan(0);
      expect(calls.release).toBe(0);
      finishFollow();
      await executor.watches.get(handoff.id).promise;
      expect(calls.release).toBe(calls.install);
      expect(calls.prompt).toBe(0);
    } finally {
      finishValidation(); finishFollow();
      await executor.dispose();
    }
  });

  it.each(['terminal', 'new request', 'disposed'])('does not restore a superseded watch after model validation (%s)', async (transition) => {
    const { store, handoff, requestId, sessionId, executor, calls, finishValidation, finishFollow } = await prepareLiveRecovery();
    try {
      const refresh = executor.refresh(handoff.id);
      expect(calls.validation).toBe(1);
      if (transition === 'terminal') store.failHandoffExecution(handoff.id, 'synthetic terminal outcome', 'failed', null, { sessionId, requestId });
      if (transition === 'new request') store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?')
        .run('synthetic-replacement-request', handoff.id);
      if (transition === 'disposed') await executor.dispose();
      finishValidation();
      const latest = await refresh;
      expect(latest.execution).toMatchObject(store.getHandoff(handoff.id).execution);
      expect(executor.watches.has(handoff.id)).toBe(false);
      expect(calls).toMatchObject({ follow: 0, install: 0, prompt: 0 });
    } finally {
      finishValidation(); finishFollow();
      await executor.dispose();
    }
  });

  it('keeps a finishing watch registered through control release and follows the original result on the next refresh', async () => {
    const fixture = await prepareLiveRecovery((_task, requestId) => ({ type: 'snapshot', cursor: 4, hasMore: false, records: [
      asRecord(turnStart(1, 1)), asRecord(userPrompt(2, requestId)),
      asRecord(assistantText(3, 1, JSON.stringify({ version: 1, summary: 'Recovered original result', metrics: [] }))),
      asRecord(turnEnd(4, 1)),
    ] }));
    const { store, handoff, requestId, sessionId, executor, calls, finishValidation, finishFollow } = fixture;
    const watchEnded = Promise.withResolvers();
    const allowCleanup = Promise.withResolvers();
    const watch = executor.watch.bind(executor);
    executor.watch = async (...args) => {
      const result = await watch(...args);
      watchEnded.resolve();
      await allowCleanup.promise;
      return result;
    };
    try {
      finishValidation();
      await executor.refresh(handoff.id);
      const original = executor.watches.get(handoff.id);
      finishFollow();
      await watchEnded.promise;
      await executor.refresh(handoff.id);
      expect(executor.watches.get(handoff.id)).toBe(original);
      expect(calls.follow).toBe(1);
      expect(calls.release).toBe(0);
      allowCleanup.resolve();
      await original.promise;
      expect(calls.release).toBe(calls.install);
      await executor.refresh(handoff.id);
      await waitForStatus(store, handoff.id, 'completed');
      expect(store.getHandoff(handoff.id).execution).toMatchObject({ requestId, sessionId,
        result: { summary: 'Recovered original result' } });
      expect(calls.follow).toBe(2);
      expect(calls.prompt).toBe(0);
    } finally {
      finishValidation(); finishFollow(); allowCleanup.resolve();
      await executor.dispose();
    }
  });

  it('does not record shutdown against a replacement request while the old watch drains', async () => {
    const { store, handoff, sessionId, executor, calls, finishValidation, finishFollow } = await prepareLiveRecovery();
    try {
      finishValidation();
      await executor.refresh(handoff.id);
      const shutdown = executor.dispose();
      store.db.prepare("UPDATE workbench_handoffs SET execution_request_id=?, execution_status='running', execution_error=NULL WHERE id=?")
        .run('synthetic-replacement-request', handoff.id);
      finishFollow();
      await shutdown;
      expect(store.getHandoff(handoff.id).execution).toMatchObject({ sessionId, requestId: 'synthetic-replacement-request',
        status: 'running', error: null });
      expect(calls.release).toBe(calls.install);
      expect(calls.prompt).toBe(0);
    } finally {
      finishValidation(); finishFollow();
      await executor.dispose();
    }
  });

  it('preserves interrupted history without a request binding during refresh and shutdown', async () => {
    const { store, handoff, sessionId, executor, calls, finishValidation, finishFollow } = await prepareLiveRecovery();
    try {
      store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=NULL WHERE id=?').run(handoff.id);
      finishValidation(); finishFollow();
      const expected = { sessionId, requestId: null, status: 'interrupted', error: 'synthetic interruption' };
      expect((await executor.refresh(handoff.id)).execution).toMatchObject(expected);
      expect((await executor.reconcile(handoff.id)).execution).toMatchObject(expected);
      await executor.dispose();
      expect(store.getHandoff(handoff.id).execution).toMatchObject(expected);
      expect(calls).toMatchObject({ validation: 0, follow: 0, install: 0, prompt: 0 });
    } finally {
      finishValidation(); finishFollow();
      await executor.dispose();
    }
  });

  it('does not attribute an orphaned request to a later unrelated turn', async () => {
    const { store } = openStore();
    const { cardId, handoff } = await createHandoff(store);
    const requestId = 'request-orphan';
    const sessionId = 'session-orphan';
    store.claimHandoffExecution(handoff.id, requestId);
    store.setHandoffSession(handoff.id, sessionId);
    const pages = [];
    const controller = {
      async *follow() {
        yield { type: 'snapshot', cursor: 4, hasMore: true, records: [
          asRecord(userPrompt(1, requestId)), asRecord(turnStart(2, 9)),
          asRecord(assistantText(3, 9, JSON.stringify({ version: 1, summary: 'unrelated', metrics: [{ id: handoff.snapshot.card.metrics[0].id, value: 99 }] }))),
          asRecord(turnEnd(4, 9)),
        ] };
      },
      async page(request) { pages.push(request); return { records: [], hasMore: false }; },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    await executor.refresh(handoff.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(pages).toHaveLength(1);
    expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');
    expect(store.getHandoff(handoff.id).execution.result).toBeNull();
    expect(store.getCard(cardId).metrics[0]).toMatchObject({ value: null, source: 'manual' });
    await executor.dispose();
  });

  it('interrupts without consuming a turn containing another user RPC and skips older history pages', async () => {
    const { store } = openStore();
    const { cardId, handoff } = await createHandoff(store);
    const requestId = 'request-mixed';
    const sessionId = 'session-mixed';
    store.claimHandoffExecution(handoff.id, requestId);
    store.setHandoffSession(handoff.id, sessionId);
    let followClosed = false;
    let pageCalls = 0;
    const controller = {
      async *follow() {
        try {
          yield { type: 'snapshot', cursor: 5, hasMore: true, records: [
            asRecord(turnStart(1, 4)), asRecord(userPrompt(2, requestId)), asRecord(otherUser(3, 'other-rpc')),
            asRecord(assistantText(4, 4, JSON.stringify({ version: 1, summary: 'wrong owner', metrics: [{ id: handoff.snapshot.card.metrics[0].id, value: 88 }] }))),
            asRecord(turnEnd(5, 4)),
          ] };
        } finally { followClosed = true; }
      },
      async page() { pageCalls += 1; throw new Error('mixed open turn must stop history pagination'); },
    };
    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    await executor.refresh(handoff.id);
    const handle = executor.watches.get(handoff.id);
    await handle.promise;
    expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');
    expect(store.getHandoff(handoff.id).execution.error).toContain('同一 DSH 回合包含多个用户请求');
    expect(store.getHandoff(handoff.id).execution.result).toBeNull();
    expect(store.getCard(cardId).metrics[0]).toMatchObject({ value: null, source: 'manual' });
    expect(followClosed).toBe(true);
    expect(pageCalls).toBe(0);
    await executor.dispose();
  });

  it('recovers a snapshot that omits the prompt user message and turn/start after two consecutive pages, then writes back exactly once', async () => {
    const { store } = openStore();
    const { cardId, handoff } = await createHandoff(store);
    const metricId = handoff.snapshot.card.metrics[0].id;

    let sessionId;
    let promptRequestId;
    const pages = [];
    const controller = {
      async create(request) {
        sessionId = request.sessionId;
        expect(sessionId).toMatch(/^session-/);
        return { sessionId };
      },
      async prompt(request) {
        promptRequestId = request.requestId;
        return { accepted: true };
      },
      async *follow(request) {
        expect(request.address).toEqual({ kind: 'session', sessionId });
        // 场景一：快照只剩末尾事件（最终 JSON + turn/end），本次 prompt 的 user/message 与 turn/start 都缺。
        yield {
          type: 'snapshot',
          cursor: 29,
          hasMore: true,
          records: [
            asRecord(assistantText(28, 1, JSON.stringify({
              version: 1,
              summary: '17 + 25 = 42',
              metrics: [{ id: metricId, value: 42, period: '2026-11-03' }],
            }))),
            asRecord(turnEnd(29, 1)),
          ],
        };
      },
      async page(request) {
        pages.push({ address: request.address, throughSeq: request.throughSeq, beforeSeq: request.beforeSeq, maxMessages: request.maxMessages });
        expect(request.address).toEqual({ kind: 'session', sessionId });
        expect(request.throughSeq).toBe(29);
        expect(request.maxMessages).toBe(200);
        if (pages.length === 1) {
          // 第一页只补到进度消息，仍找不到本次 prompt 的 user/message 与 turn/start。
          expect(request.beforeSeq).toBe(28);
          return {
            records: [asRecord(assistantText(26, 1, '我先核对给定数字。'))],
            hasMore: true,
          };
        }
        // 第二页才找回本次 turn/start 与 source.rpcId 匹配的 user/message。
        expect(request.beforeSeq).toBe(26);
        return {
          records: [asRecord(turnStart(21, 1)), asRecord(userPrompt(24, promptRequestId))],
          hasMore: false,
        };
      },
    };

    const completions = [];
    const originalComplete = store.completeHandoffExecution.bind(store);
    store.completeHandoffExecution = (...args) => {
      completions.push(args);
      return originalComplete(...args);
    };

    const executor = new HandoffExecutor({ store, sessionController: controller, cwd: 'C:\\workbench\\sessions' });
    await executor.start(handoff.id);
    await waitForStatus(store, handoff.id, 'completed');

    const saved = store.getHandoff(handoff.id);
    expect(saved.execution.status, saved.execution.error).toBe('completed');
    expect(saved.execution.sessionId).toBe(sessionId);
    expect(saved.execution.requestId).toBe(promptRequestId);
    expect(pages).toHaveLength(2);
    expect(saved.execution.result.summary).toBe('17 + 25 = 42');
    // 只有最后一条 assistant JSON 被消费：进度文本没有参与解析。
    expect(saved.execution.result.metrics).toEqual([{ id: metricId, value: 42, period: '2026-11-03' }]);
    expect(completions).toHaveLength(1);
    expect(store.getCard(cardId).metrics[0]).toMatchObject({ value: 42, source: 'agent' });
    expect(store.getCard(cardId).metrics[0].sourceLabel).toContain(sessionId);

    await executor.dispose();
  });

  it('re-follows the stored session after a Host restart without create/prompt, and a repeated refresh neither re-watches nor rewrites', async () => {
    const { store, stateDir } = openStore();
    const { cardId, handoff } = await createHandoff(store);
    const metricId = handoff.snapshot.card.metrics[0].id;
    const sessionId = 'session-6c1f0f27-5a2b-4d7f-9a63-2f7a5b0a1c11';
    const requestId = 'a2d6a7c4-1111-4222-8333-944455556666';

    store.claimHandoffExecution(handoff.id, requestId);
    store.setHandoffSession(handoff.id, sessionId);
    store.markHandoffRunning(handoff.id);

    // Host 停止/重启：进程退出前没有 dispose，数据库原样关闭；重开时迁移把 running 置为 interrupted。
    closeStore(store);
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);

    const interrupted = reopened.getHandoff(handoff.id);
    expect(interrupted.execution.status).toBe('interrupted');
    expect(interrupted.execution.sessionId).toBe(sessionId);
    expect(interrupted.execution.requestId).toBe(requestId);

    const calls = { create: 0, prompt: 0, follow: 0, page: 0 };
    let releaseFollow;
    const gate = new Promise((resolve) => { releaseFollow = resolve; });
    const controller = {
      async create() {
        calls.create += 1;
        throw new Error('恢复不是新建执行：禁止 create');
      },
      async prompt() {
        calls.prompt += 1;
        throw new Error('恢复不是重发任务：禁止 prompt');
      },
      async *follow(request) {
        calls.follow += 1;
        expect(request.address).toEqual({ kind: 'session', sessionId });
        await gate;
        // 原有 Session 的历史：本次 prompt 的 turn/start、user/message、最终 JSON、turn/end 都在。
        yield {
          type: 'snapshot',
          cursor: 13,
          hasMore: false,
          records: [
            asRecord(turnStart(10, 7)),
            asRecord(userPrompt(11, requestId)),
            asRecord(assistantText(12, 7, JSON.stringify({
              version: 1,
              summary: '17 + 25 = 42',
              metrics: [{ id: metricId, value: 42, period: '2026-11-03' }],
            }))),
            asRecord(turnEnd(13, 7)),
          ],
        };
      },
      async page() {
        calls.page += 1;
        return { records: [], hasMore: false };
      },
    };

    const completions = [];
    const originalComplete = reopened.completeHandoffExecution.bind(reopened);
    reopened.completeHandoffExecution = (...args) => {
      completions.push(args);
      return originalComplete(...args);
    };

    const executor = new HandoffExecutor({ store: reopened, sessionController: controller, cwd: 'C:\\workbench\\sessions' });

    const first = await executor.refresh(handoff.id);
    const handle = executor.watches.get(handoff.id);
    expect(handle).toBeTruthy();
    // refresh 只挂上跟随，不同步等待模型完成。
    expect(first.execution.status).toBe('interrupted');

    const second = await executor.refresh(handoff.id);
    expect(second.execution.status).toBe('interrupted');
    // 重复 refresh 复用同一个 watch，不重新 follow。
    expect(executor.watches.get(handoff.id).promise).toBe(handle.promise);
    expect(calls.follow).toBe(1);
    expect(calls.create).toBe(0);
    expect(calls.prompt).toBe(0);

    releaseFollow();
    await handle.promise;

    const saved = reopened.getHandoff(handoff.id);
    expect(saved.execution.status, saved.execution.error).toBe('completed');
    expect(saved.execution.sessionId).toBe(sessionId);
    expect(saved.execution.requestId).toBe(requestId);
    expect(saved.execution.result.summary).toBe('17 + 25 = 42');
    expect(calls.page).toBe(0);
    expect(completions).toHaveLength(1);
    expect(reopened.getCard(cardId).metrics[0]).toMatchObject({ value: 42, source: 'agent' });
    expect(reopened.getCard(cardId).metrics[0].sourceLabel).toContain(sessionId);

    // 已完成后再 refresh：直接返回，不重新 watch、不重复写回。
    const third = await executor.refresh(handoff.id);
    expect(third.execution.status).toBe('completed');
    expect(calls.follow).toBe(1);
    expect(completions).toHaveLength(1);
    expect(executor.watches.has(handoff.id)).toBe(false);

    await executor.dispose();
  });
});
