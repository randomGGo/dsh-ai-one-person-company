import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const hooks = vi.hoisted(() => ({ states: [], index: 0, mountEffects: null }));
vi.mock('react', () => {
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  };
  return {
    default: React,
    useState: (initial) => {
      const index = hooks.index++;
      if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial;
      return [hooks.states[index], (value) => { hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value; }];
    },
    useEffect(callback) { hooks.mountEffects?.push(callback); },
    useMemo: (callback) => callback(), useRef: (value) => ({ current: value }),
    useCallback: (callback) => callback(), createContext: () => ({ Provider: Symbol('Provider') }),
  };
});

import { TaskContinuationPanel } from '../src/client/TaskContinuationPanel.jsx';
import { NativeTextAuthorizationPanel } from '../src/client/WorkspacePages.jsx';
import { buildTaskContinuationEvidence, updateHandoffNativeTextAuthorization } from '../src/client/task-continuation.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createTaskContinuationService } from '../src/host/task-continuation.mjs';

let directory;
let store;
let handoff;
let service;
let review;
let historyCursor = 4;
let historyEvents = [];

function eventFixture() {
  return [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: handoff.execution.requestId }, content: [] } },
    { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'aborted' } } },
  ];
}

async function makeService() {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'continuation-panel-'));
  store = new WorkbenchStore(directory, { syntheticExecutionIsolation: () => true });
  store.setExecutionConcurrency(1);
  const card = store.saveCard({ title: 'Synthetic panel task', projectName: 'Synthetic', description: 'Test fixture' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic continuation', cardId: card.id, agentId: employee.id });
  store.queueHandoffExecution(handoff.id);
  store.claimNextQueuedExecution(randomUUID(), 'panel-source-session', handoff.id);
  store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, handoffId: handoff.id,
    sessionId: 'panel-source-session', scopeDigest: 'a'.repeat(64), modelSelection: { source: 'agent', selection: { provider: 'synthetic', model: 'fixture' } } });
  store.markHandoffRunning(handoff.id);
  store.failHandoffExecution(handoff.id, 'synthetic interruption', 'interrupted');
  handoff = store.getHandoff(handoff.id);
  const checkpointVersion = 1;
  let packetVersion = 0;
  const summaryDigest = (version) => createHash('sha256').update(`synthetic-packet-${version}`).digest('hex');
  const packet = (version) => ({ status: 'ready', handoffId: handoff.id, packetVersion: version, checkpointVersion, summaryDigest: summaryDigest(version),
    executionBinding: { sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
      status: 'interrupted', resultDigest: null, sessionBinding: [{ employeeId: handoff.agentId, taskId: handoff.id,
        handoffId: handoff.id, sessionId: handoff.execution.sessionId, bindingVersion: 1, isCurrent: true }] },
    checkpoint: { stage: 'review', progress: '已核对的步骤', blockers: [], nextStep: '完成剩余核对', evidenceRefs: ['synthetic://evidence'] },
    archive: { status: 'written', archiveSummary: 'synthetic', archiveEvidenceRefs: ['synthetic://archive'] } });
  const contextGovernance = {
    get: () => ({ handoffId: handoff.id, version: checkpointVersion }),
    prepareRotation: async () => {
      packetVersion += 1;
      return { status: 'ready', packetVersion, summaryDigest: summaryDigest(packetVersion) };
    },
    readResumePacket: async (_handoffId, version) => packet(version),
  };
  historyEvents = eventFixture();
  const sessionController = {
    async *follow() { yield { type: 'snapshot', cursor: historyCursor, hasMore: false,
      records: historyEvents.map((event) => ({ event })) }; },
    async page() { return { records: [], hasMore: false }; },
  };
  const authorization = { handoffId: handoff.id, employeeId: handoff.agentId, authorizationId: 'panel-grant',
    snapshotDigest: createHash('sha256').update(JSON.stringify(handoff.snapshot)).digest('hex'),
    instructionsDigest: createHash('sha256').update('', 'utf8').digest('hex'), expiresAt: Date.now() + 60_000,
    revokedAt: null, maxModelRequests: 3, modelRequests: 0, allowArchiveExcerpts: false, archiveScopeDigest: null,
    modelSelection: { source: 'agent', selection: { provider: 'synthetic', model: 'fixture' } },
    provider: 'synthetic', model: 'fixture', modelRouteDigest: createHash('sha256').update(JSON.stringify({ provider: 'synthetic', model: 'fixture' })).digest('hex') };
  service = createTaskContinuationService({ store, sessionController, agentRegistry: { get: () => null }, contextGovernance,
    isOwnerAction: () => ({ authorized: true, actorId: 'synthetic-owner' }),
    authorizeOwnerContinuation: async () => authorization,
    startOwnerApprovedContinuation: async () => ({ status: 'started' }) });
  review = await service.inspect({ handoffId: handoff.id });
  if (review.status !== 'reviewable') throw new Error(review.blockedReason);
}

function render(props) {
  hooks.index = 0;
  return TaskContinuationPanel(props);
}

function renderNativeAuthorization(props) {
  hooks.index = 0;
  return NativeTextAuthorizationPanel(props);
}

function elements(root) {
  const found = [];
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    if ('type' in node && 'props' in node) found.push(node);
    visit(node.props?.children);
  };
  visit(root);
  return found;
}

function textContent(root) {
  if (Array.isArray(root)) return root.map(textContent).join('');
  if (typeof root === 'string' || typeof root === 'number') return String(root);
  if (!root || typeof root !== 'object') return '';
  return textContent(root.props?.children);
}

function button(root, label) {
  const element = elements(root).find((item) => item.type === 'button' && item.props.children?.join('') === label);
  if (!element) throw new Error(`button-not-found:${label}`);
  return element;
}

const authorization = { status: 'active', modelRequests: 0, maxModelRequests: 3 };

beforeEach(async () => {
  hooks.states = [];
  historyCursor = 4;
  historyEvents = [];
  await makeService();
});

afterEach(() => {
  if (store && !store.closed) store.close();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Owner task continuation panel interactions', () => {
  it.each([false, true])('shows workflow renewal guidance only until the new authorization is ready (%s)', async (nativeRenewed) => {
    const adapter = { inspectTaskContinuation: async () => ({ ...review, workflowRecovery: { nativeRenewed } }) };
    const props = { adapter, handoff, authorization, busy: false };
    await button(render(props), '检查续作条件').props.onClick();
    const tree = render(props);
    expect(textContent(tree).includes('继续这个阶段需要新授权')).toBe(!nativeRenewed);
    expect(button(tree, '批准这次续作').props.disabled).toBe(!nativeRenewed);
  });

  it('shows missing resume materials and expired authorization as conditions on the original task', async () => {
    for (const [blockedReason, expected] of [
      ['task-continuation-resume-packet-not-ready', '接续资料还未通过核对'],
      ['task-continuation-authorization-stale', '授权已过期、撤回或用尽'],
    ]) {
      hooks.states = [];
      const adapter = { inspectTaskContinuation: vi.fn().mockResolvedValue({ status: 'blocked', blockedReason }) };
      const props = { adapter, handoff, authorization, busy: false };
      await button(render(props), '检查续作条件').props.onClick();
      expect(textContent(render(props))).toContain(expected);
    }
  });

  it('retries a timed-out evidence check in place and ignores its late result', async () => {
    vi.useFakeTimers();
    try {
      let releaseLateCheck;
      const adapter = {
        inspectTaskContinuation: vi.fn().mockImplementationOnce(() => new Promise(resolve => { releaseLateCheck = resolve; }))
          .mockResolvedValueOnce({ status: 'reviewable' }).mockResolvedValueOnce(review),
        approveTaskContinuation: vi.fn(),
        continueTaskContinuation: vi.fn(),
      };
      const onRefresh = vi.fn();
      const props = { adapter, handoff, authorization, busy: false, onRefresh };
      const pending = button(render(props), '检查续作条件').props.onClick();
      await vi.advanceTimersByTimeAsync(1);
      let tree = render(props);
      expect(textContent(tree)).toContain('正在检查续作条件');
      expect(button(tree, '检查续作条件').props['aria-disabled']).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      await pending;
      tree = render(props);
      expect(textContent(tree)).toContain('检查续作条件超过 15 秒');
      expect(button(tree, '重新检查续作条件').props['aria-disabled']).toBe(false);
      await button(tree, '重新检查续作条件').props.onClick();
      tree = render(props);
      expect(textContent(tree)).toContain('暂时无法确认能否续作');
      expect(textContent(tree)).not.toContain('批准这次续作');
      await button(tree, '重新检查续作条件').props.onClick();
      expect(textContent(render(props))).toContain('上次执行已停止');
      releaseLateCheck({ status: 'original_result_found', originalResult: { result: { summary: '迟到的合成原结果' } } });
      await vi.advanceTimersByTimeAsync(1);
      expect(textContent(render(props))).not.toContain('迟到的合成原结果');
      expect(adapter.inspectTaskContinuation.mock.calls).toEqual([[handoff.id], [handoff.id], [handoff.id]]);
      expect(onRefresh).not.toHaveBeenCalled();
      expect(adapter.approveTaskContinuation).not.toHaveBeenCalled();
      expect(adapter.continueTaskContinuation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses explicit minute precision for a controlled continuation with under one hour of mother TTL', async () => {
    const motherExpiresAt = Date.now() + 30 * 60_000;
    let issued;
    const adapter = {
      getNativeTextAuthorization: async () => null,
      getNativeTextAuthorizationPreview: async () => ({ provider: 'synthetic', model: 'synthetic-model', snapshotDigest: 'a'.repeat(64),
        instructionsDigest: 'b'.repeat(64), archiveExcerptsAvailable: false, previewDigestWithoutArchive: 'c'.repeat(64),
        controlledContinuation: { projectName: 'Synthetic project', expiresAt: motherExpiresAt, modelRequests: 1, maxModelRequests: 3 },
        controlledContinuationDigest: 'd'.repeat(64) }),
      issueNativeTextAuthorization: async (input) => { issued = input; return { ...input, status: 'active', authorizationId: 'synthetic-native' }; },
    };
    const props = { adapter, handoff: { id: 'synthetic-controlled-handoff', execution: { status: 'interrupted', result: null }, snapshot: {} },
      continuation: true, busy: false, formatDate: () => 'synthetic date' };
    hooks.mountEffects = [];
    const initial = renderNativeAuthorization(props);
    expect(button(initial, '查看续作授权范围').props.disabled).toBe(true);
    const mountEffects = hooks.mountEffects;
    hooks.mountEffects = null;
    const cleanup = mountEffects.map(effect => effect());
    await new Promise(setImmediate);
    cleanup.forEach(dispose => dispose?.());
    let tree = renderNativeAuthorization(props);
    await button(tree, '查看续作授权范围').props.onClick();
    tree = renderNativeAuthorization(props);
    const duration = elements(tree).find((item) => item.type === 'input' && item.props.type === 'number'
      && item.props.max === '43200');
    expect(duration).toBeTruthy();
    expect(textContent(elements(tree).find((item) => item.type === 'label' && item.props.children?.[0] === '本次续作授权有效分钟数')))
      .toContain('本次续作授权有效分钟数');
    duration.props.onChange({ target: { value: '31' } });
    tree = renderNativeAuthorization(props);
    expect(button(tree, '保存续作授权').props.disabled).toBe(true);
    const updatedDuration = elements(tree).find((item) => item.type === 'input' && item.props.type === 'number'
      && item.props.max === '43200');
    updatedDuration.props.onChange({ target: { value: '10' } });
    tree = renderNativeAuthorization(props);
    button(tree, '保存续作授权').props.onClick({ currentTarget: { ownerDocument: { activeElement: null } } });
    await new Promise(setImmediate);
    expect(issued).toMatchObject({ handoffId: 'synthetic-controlled-handoff', forContinuation: true,
      expectedControlledContinuationDigest: 'd'.repeat(64), maxModelRequests: 1, allowArchiveExcerpts: false });
    expect(issued.expiresAt).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(issued.expiresAt).toBeLessThan(motherExpiresAt);
  });

  it('preserves CEO file workflow scope and parent authorization budget when issuing recovery authorization', async () => {
    const parentExpiresAt = Date.now() + 30 * 60_000;
    const fileTools = { version: 1, selection: { workspaceId: 'synthetic-workspace', workspacePath: 'D:/synthetic',
      workspaceCanonicalPath: 'D:/synthetic', permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } },
    digest: 'synthetic-file-scope-digest' };
    let issued;
    const adapter = {
      getNativeTextAuthorization: async () => null,
      getNativeTextAuthorizationPreview: async () => ({ provider: 'synthetic', model: 'synthetic-model', snapshotDigest: 'a'.repeat(64),
        instructionsDigest: 'b'.repeat(64), dshFileToolsAvailable: true, archiveExcerptsAvailable: false,
        previewDigestWithoutArchiveWithDshFileTools: 'c'.repeat(64), goalWorkflowRecoveryDigest: 'd'.repeat(64),
        goalWorkflowRecovery: { fileTools, parentExpiresAt, parentMaxModelRequests: 3, parentModelRequests: 1,
          originalTurnDigest: 'e'.repeat(64), snapshotCursor: 4 } }),
      issueNativeTextAuthorization: async (input) => { issued = input; return { ...input, status: 'active', authorizationId: 'synthetic-native' }; },
    };
    const props = { adapter, handoff: { id: 'synthetic-file-workflow-task', execution: { status: 'interrupted', result: null }, snapshot: {} },
      continuation: true, busy: false, formatDate: () => 'synthetic date' };
    hooks.mountEffects = [];
    const initial = renderNativeAuthorization(props);
    expect(button(initial, '查看续作授权范围').props.disabled).toBe(true);
    const mountEffects = hooks.mountEffects;
    hooks.mountEffects = null;
    const cleanup = mountEffects.map(effect => effect());
    await new Promise(setImmediate);
    cleanup.forEach(dispose => dispose?.());
    let tree = renderNativeAuthorization(props);
    await button(tree, '查看续作授权范围').props.onClick();
    tree = renderNativeAuthorization(props);
    expect(textContent(tree)).toContain('原文件工作区');
    expect(textContent(tree)).toContain('D:/synthetic');
    expect(button(tree, '保存续作授权').props.disabled).toBe(false);
    button(tree, '保存续作授权').props.onClick({ currentTarget: { ownerDocument: { activeElement: null } } });
    await new Promise(setImmediate);
    expect(issued).toMatchObject({ handoffId: 'synthetic-file-workflow-task', forContinuation: true,
      expectedGoalWorkflowRecoveryDigest: 'd'.repeat(64), expectedPreviewDigest: 'c'.repeat(64),
      maxModelRequests: 2, allowDshFileTools: true, allowArchiveExcerpts: false });
    expect(issued.expiresAt).toBeLessThanOrEqual(parentExpiresAt);
  });

  it('retains ordinary file continuation scope from its preview', async () => {
    let issued;
    const adapter = {
      getNativeTextAuthorization: async () => null,
      getNativeTextAuthorizationPreview: async () => ({ provider: 'synthetic', model: 'synthetic-model', snapshotDigest: 'a'.repeat(64),
        instructionsDigest: 'b'.repeat(64), dshFileToolsAvailable: true, preserveDshFileTools: true,
        archiveExcerptsAvailable: false, previewDigestWithoutArchiveWithDshFileTools: 'c'.repeat(64) }),
      issueNativeTextAuthorization: async (input) => { issued = input; return { ...input, status: 'active', authorizationId: 'synthetic-native' }; },
    };
    const props = { adapter, handoff: { id: 'synthetic-file-continuation-task', execution: { status: 'interrupted', result: null }, snapshot: {} },
      continuation: true, busy: false, formatDate: () => 'synthetic date' };
    hooks.mountEffects = [];
    const initial = renderNativeAuthorization(props);
    const mountEffects = hooks.mountEffects;
    hooks.mountEffects = null;
    const cleanup = mountEffects.map(effect => effect());
    await new Promise(setImmediate);
    cleanup.forEach(dispose => dispose?.());
    let tree = renderNativeAuthorization(props);
    await button(tree, '查看续作授权范围').props.onClick();
    tree = renderNativeAuthorization(props);
    expect(textContent(tree)).toContain('保留原文件授权的目录和权限上限');
    button(tree, '保存续作授权').props.onClick({ currentTarget: { ownerDocument: { activeElement: null } } });
    await new Promise(setImmediate);
    expect(issued).toMatchObject({ handoffId: 'synthetic-file-continuation-task', forContinuation: true,
      expectedPreviewDigest: 'c'.repeat(64), allowDshFileTools: true, allowArchiveExcerpts: false });
  });

  it('passes the rendered approve event payload through the real Host service', async () => {
    const adapter = {
      inspectTaskContinuation: (handoffId) => service.inspect({ handoffId }),
      approveTaskContinuation: (input) => service.approve(input),
    };
    const props = { adapter, handoff, authorization, busy: false, onRefresh: async () => true };
    let tree = render(props);
    await button(tree, '检查续作条件').props.onClick();
    tree = render(props);
    expect(textContent(tree)).toContain('上次执行已停止');
    await button(tree, '批准这次续作').props.onClick();
    tree = render(props);
    expect(elements(tree).some((item) => item.type === 'button' && item.props.children?.join('') === '开始续作')).toBe(true);
    expect(store.db.prepare('SELECT status FROM workbench_owner_task_continuation_receipts WHERE handoff_id=?').get(handoff.id).status).toBe('approved');
  });

  it('keeps Native renewal available for an active managed reuse and requires a mode-matched grant', async () => {
    const oldAuthorization = { ...authorization, authorizationId: 'old-managed-native' };
    const freshAuthorization = { ...oldAuthorization, authorizationId: 'fresh-governed-native' };
    const adapter = { inspectTaskContinuation: async () => ({ ...review,
      managedSessionChoice: { status: 'unknown', nativeAuthorizationId: oldAuthorization.authorizationId } }) };
    const props = { adapter, handoff, authorization: oldAuthorization, busy: false, onRefresh: async () => true };
    let tree = render(props);
    await button(tree, '检查续作条件').props.onClick();
    tree = render(props);
    const initialPanel = elements(tree).find((item) => item.type?.name === 'NativeTextAuthorizationPanel');
    expect(initialPanel).toMatchObject({ props: { continuationSessionMode: 'same-session' } });

    const modeInputs = elements(tree).filter((item) => item.type === 'input' && item.props.type === 'radio'
      && item.props.name === `continuation-session-${handoff.id}`);
    expect(modeInputs).toHaveLength(2);
    modeInputs[1].props.onChange({ target: { checked: true } });
    tree = render(props);
    const governedPanel = elements(tree).find((item) => item.type?.name === 'NativeTextAuthorizationPanel');
    expect(governedPanel).toMatchObject({ props: { continuationSessionMode: 'governed-new-session' } });
    expect(governedPanel.props.key).not.toBe(initialPanel.props.key);
    expect(button(tree, '批准这次续作').props.disabled).toBe(true);

    tree = render({ ...props, authorization: freshAuthorization });
    expect(elements(tree).some((item) => item.type?.name === 'NativeTextAuthorizationPanel')).toBe(true);
    expect(button(tree, '批准这次续作').props.disabled).toBe(false);
  });

  it('restores the frozen governed mode when inspection recovers an approved receipt', async () => {
    const continuedReceipts = [];
    const adapter = {
      inspectTaskContinuation: async () => ({ ...review, existingReceipt: 'approved-governed-receipt',
        existingReceiptStatus: 'approved', existingReceiptSessionMode: 'governed-new-session', existingReceiptEvidenceMatches: true,
        managedSessionChoice: { status: 'unknown', nativeAuthorizationId: 'fresh-governed-native' } }),
      continueTaskContinuation: async (receiptId) => { continuedReceipts.push(receiptId); return { status: 'started' }; },
    };
    const props = { adapter, handoff, authorization, busy: false, onRefresh: async () => true };
    let tree = render(props);
    await button(tree, '检查续作条件').props.onClick();
    tree = render(props);
    const modeInputs = elements(tree).filter((item) => item.type === 'input' && item.props.type === 'radio'
      && item.props.name === `continuation-session-${handoff.id}`);
    expect(modeInputs).toHaveLength(2);
    expect(modeInputs[1].props.checked).toBe(true);
    expect(modeInputs.map((item) => item.props.disabled)).toEqual([true, true]);
    await button(tree, '开始续作').props.onClick();
    expect(continuedReceipts).toEqual(['approved-governed-receipt']);
  });

  it.each(['lost reply', 'unknown Host outcome'])('rechecks continuation after %s before offering any action on the receipt', async (failure) => {
    const receiptId = 'synthetic-prior-receipt';
    let status = 'approved';
    const adapter = {
      inspectTaskContinuation: vi.fn(async () => ({ ...review, existingReceipt: receiptId,
        existingReceiptStatus: status, existingReceiptEvidenceMatches: status === 'approved', recoveryRequired: status === 'outcome_unknown' })),
      continueTaskContinuation: vi.fn(async () => {
        status = 'outcome_unknown';
        if (failure === 'lost reply') throw new Error('synthetic transport lost');
        return { status: 'blocked', blockedReason: 'task-continuation-outcome-unknown', outcomeUnknown: true };
      }),
      approveTaskContinuation: vi.fn(),
      cancelTaskContinuation: vi.fn(),
    };
    const props = { adapter, handoff, authorization, busy: false };
    const labels = () => elements(render(props)).filter(item => item.type === 'button').map(item => textContent(item));
    await button(render(props), '检查续作条件').props.onClick();
    await button(render(props), '开始续作').props.onClick();
    expect(labels()).toContain('检查续作条件');
    expect(labels()).not.toContain('开始续作');
    expect(labels()).not.toContain('撤回批准');
    expect(adapter.inspectTaskContinuation).toHaveBeenCalledTimes(1);
    expect(textContent(render(props))).toContain('重新检查');
    await button(render(props), '检查续作条件').props.onClick();
    expect(labels()).toContain('结束上次尝试并批准续作');
    expect(labels()).not.toContain('开始续作');
    expect(adapter.continueTaskContinuation).toHaveBeenCalledExactlyOnceWith(receiptId);
    expect(adapter.approveTaskContinuation).not.toHaveBeenCalled();
    expect(adapter.cancelTaskContinuation).not.toHaveBeenCalled();
  });

  it('recovers the recorded approval after its reply is lost', async () => {
    const receiptId = 'synthetic-saved-receipt';
    let approved = false;
    const adapter = {
      inspectTaskContinuation: vi.fn(async () => ({ ...review, existingReceipt: approved ? receiptId : null,
        existingReceiptStatus: approved ? 'approved' : null, existingReceiptEvidenceMatches: approved })),
      approveTaskContinuation: vi.fn(async () => { approved = true; throw new Error('synthetic transport lost'); }),
      continueTaskContinuation: vi.fn(),
    };
    const props = { adapter, handoff, authorization, busy: false };
    await button(render(props), '检查续作条件').props.onClick();
    await button(render(props), '批准这次续作').props.onClick();
    await button(render(props), '检查续作条件').props.onClick();
    expect(button(render(props), '开始续作').props.disabled).toBe(false);
    expect(adapter.approveTaskContinuation).toHaveBeenCalledTimes(1);
    expect(adapter.continueTaskContinuation).not.toHaveBeenCalled();
  });

  it.each([
    { label: '批准这次续作', method: 'approveTaskContinuation', next: '开始续作', after: 'approved', message: '批准续作超过 15 秒' },
    { label: '撤回批准', method: 'cancelTaskContinuation', next: '批准这次续作', after: 'cancelled', message: '撤回批准超过 15 秒' },
    { label: '开始续作', method: 'continueTaskContinuation', next: '结束上次尝试并批准续作', after: 'outcome_unknown', message: '启动续作超过 15 秒' },
  ])('ends a stalled $method and offers a fresh check without replaying it', async ({ label, method, next, after, message }) => {
    vi.useFakeTimers();
    try {
      const receiptId = 'synthetic-stalled-receipt';
      let actual = after === 'approved' ? null : 'approved';
      let reply;
      const adapter = {
        inspectTaskContinuation: vi.fn(async () => ({ ...review,
          existingReceipt: actual === 'approved' || actual === 'outcome_unknown' ? receiptId : null,
          existingReceiptStatus: actual, existingReceiptEvidenceMatches: actual === 'approved',
          recoveryRequired: actual === 'outcome_unknown',
        })),
        approveTaskContinuation: vi.fn(), cancelTaskContinuation: vi.fn(), continueTaskContinuation: vi.fn(),
      };
      adapter[method].mockImplementation(() => new Promise(resolve => { actual = after; reply = resolve; }));
      const props = { adapter, handoff, authorization, busy: false };
      await button(render(props), '检查续作条件').props.onClick();
      const pending = button(render(props), label).props.onClick();
      await vi.advanceTimersByTimeAsync(1);
      expect(button(render(props), label).props.disabled).toBe(true);
      expect(textContent(render(props))).toContain('正在处理续作');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(textContent(render(props))).toContain(message);
      await pending;
      const recheck = button(render(props), '检查续作条件');
      expect(recheck.props['aria-disabled']).toBe(false);
      await recheck.props.onClick();
      expect(button(render(props), next).props.disabled).toBe(false);
      const checkedText = textContent(render(props));
      reply({ status: after === 'outcome_unknown' ? 'started' : after, receiptId: 'late-reply-receipt' });
      await vi.advanceTimersByTimeAsync(1);
      expect(button(render(props), next).props.disabled).toBe(false);
      expect(textContent(render(props))).toBe(checkedText);
      expect(adapter[method]).toHaveBeenCalledTimes(1);
      expect(adapter.inspectTaskContinuation).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['cursor-changed', 'history-unavailable'])('lets the Owner withdraw the saved approval when %s', async (failure) => {
    const approved = await service.approve({ handoffId: handoff.id, expectedEvidence: buildTaskContinuationEvidence(review.review) });
    expect(approved.status).toBe('approved');
    const stable = await service.inspect({ handoffId: handoff.id });
    expect(stable).toMatchObject({ existingReceipt: approved.receiptId, existingReceiptEvidenceMatches: true,
      review: { packetVersion: review.review.packetVersion } });
    const adapter = {
      inspectTaskContinuation: (handoffId) => service.inspect({ handoffId }),
      continueTaskContinuation: vi.fn(),
      cancelTaskContinuation: (receiptId) => service.cancel({ receiptId }),
    };
    const props = { adapter, handoff, authorization, busy: false };
    if (failure === 'cursor-changed') {
      historyCursor += 1;
      historyEvents.push({ type: 'session/metadata', seq: historyCursor, data: {} });
    } else {
      historyEvents = [];
    }
    await button(render(props), '检查续作条件').props.onClick();
    expect(elements(render(props)).some((item) => textContent(item) === '开始续作' && item.type === 'button')).toBe(false);
    await button(render(props), '撤回批准').props.onClick();
    const receipt = store.db.prepare('SELECT status FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(approved.receiptId);
    expect(receipt.status).toBe('cancelled');
    expect(adapter.continueTaskContinuation).not.toHaveBeenCalled();
    expect(button(render(props), '检查续作条件')).toBeTruthy();
  });

  it('checks a stopped turn again without finalizing the interrupted task', async () => {
    const inspectTaskContinuation = vi.fn((handoffId) => service.inspect({ handoffId }));
    const onRefresh = vi.fn(async () => {
      store.failHandoffExecution(handoff.id, 'stopped turn', 'failed');
      return true;
    });
    const props = { adapter: { inspectTaskContinuation }, handoff, authorization, busy: false, onRefresh };
    await button(render(props), '检查续作条件').props.onClick();
    await button(render(props), '核对上次的执行结果').props.onClick();
    expect(inspectTaskContinuation).toHaveBeenCalledTimes(2);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(store.getHandoff(handoff.id).execution.status).toBe('interrupted');
    expect(button(render(props), '批准这次续作')).toBeTruthy();
  });

  it('does not mark failed original-session reads reviewed and requires recheck when evidence changes', async () => {
    historyEvents[3].data.reason.kind = 'completed';
    review = await service.inspect({ handoffId: handoff.id });
    expect(review.review.originalResultReviewRequired).toBe(true);
    const adapter = { inspectTaskContinuation: (handoffId) => service.inspect({ handoffId }) };
    let refresh = async () => false;
    let tree = render({ adapter, handoff, authorization, busy: false, onRefresh: () => refresh() });
    await button(tree, '检查续作条件').props.onClick();
    tree = render({ adapter, handoff, authorization, busy: false, onRefresh: () => refresh() });
    await button(tree, '核对上次的执行结果').props.onClick();
    tree = render({ adapter, handoff, authorization, busy: false, onRefresh: () => refresh() });
    const checkbox = elements(tree).find((item) => item.type === 'input' && item.props.type === 'checkbox');
    expect(checkbox.props.disabled).toBe(true);
    expect(elements(tree).some((item) => item.type === 'p' && item.props.role === 'status'
      && item.props.children.join('').includes('暂时无法确认上次的执行结果'))).toBe(true);

    refresh = async () => {
      historyCursor += 1;
      historyEvents.push({ type: 'session/metadata', seq: historyCursor, data: {} });
      return true;
    };
    await button(tree, '核对上次的执行结果').props.onClick();
    tree = render({ adapter, handoff, authorization, busy: false, onRefresh: () => refresh() });
    await button(tree, '检查续作条件').props.onClick();
    tree = render({ adapter, handoff, authorization, busy: false, onRefresh: () => refresh() });
    const changedEvidenceCheckbox = elements(tree).find((item) => item.type === 'input' && item.props.type === 'checkbox');
    expect(changedEvidenceCheckbox.props.disabled).toBe(true);
    expect(historyCursor).toBeGreaterThan(review.review.snapshotCursor);
  });

  it('keeps result review checked across a fresh packet version, then approves that inspected packet', async () => {
    historyEvents[3].data.reason.kind = 'completed';
    const parentWorkspace = { handoffs: [handoff], cards: [] };
    const adapter = {
      inspectTaskContinuation: (handoffId) => service.inspect({ handoffId }),
      approveTaskContinuation: (input) => service.approve(input),
      async refreshHandoff(handoffId) {
        await service.inspect({ handoffId });
      },
      async getWorkspace() { return parentWorkspace; },
    };
    const onRefresh = async () => {
      try {
        await adapter.refreshHandoff(handoff.id);
        await adapter.getWorkspace();
        return true;
      } catch { return false; }
    };
    const props = { adapter, handoff, authorization, busy: false, onRefresh };
    let tree = render(props);
    await button(tree, '检查续作条件').props.onClick();
    tree = render(props);
    const packetBeforeRead = await service.inspect({ handoffId: handoff.id });
    expect(packetBeforeRead.status).toBe('reviewable');
    await button(tree, '核对上次的执行结果').props.onClick();
    tree = render(props);
    await button(tree, '检查续作条件').props.onClick();
    tree = render(props);
    const latest = await service.inspect({ handoffId: handoff.id });
    expect(latest.status).toBe('reviewable');
    expect(latest.review.packetVersion).toBeGreaterThan(packetBeforeRead.review.packetVersion);
    const checkbox = elements(tree).find((item) => item.type === 'input' && item.props.type === 'checkbox');
    expect(checkbox.props.disabled).toBe(false);
    checkbox.props.onChange({ target: { checked: true } });
    tree = render(props);
    await button(tree, '批准这次续作').props.onClick();
    expect(store.db.prepare('SELECT status FROM workbench_owner_task_continuation_receipts WHERE handoff_id=?').get(handoff.id).status).toBe('approved');
  });

  it('updates the parent authorization and reinspects after renewal callback', async () => {
    const parent = { workspace: { nativeTextAuthorizations: [{ handoffId: 'other-task', authorizationId: 'preserve' }] }, inspections: 0 };
    const adapter = { inspectTaskContinuation: async (handoffId) => { parent.inspections += 1; return service.inspect({ handoffId }); } };
    const onAuthorizationUpdated = (value) => {
      parent.workspace = updateHandoffNativeTextAuthorization(parent.workspace, handoff.id, value);
    };
    const props = { adapter, handoff, authorization: null, busy: false, onRefresh: async () => true, onAuthorizationUpdated };
    let tree = render(props);
    await button(tree, '检查续作条件').props.onClick();
    tree = render(props);
    const panel = elements(tree).find((item) => item.type?.name === 'NativeTextAuthorizationPanel');
    expect(panel).toBeTruthy();
    await panel.props.onUpdated({ handoffId: handoff.id, authorizationId: 'renewed-grant', status: 'active' });
    tree = render(props);
    expect(parent.workspace.nativeTextAuthorizations.find((item) => item.handoffId === handoff.id).authorizationId).toBe('renewed-grant');
    expect(parent.workspace.nativeTextAuthorizations.find((item) => item.handoffId === 'other-task').authorizationId).toBe('preserve');
    expect(parent.inspections).toBe(2);
    expect(textContent(tree)).toContain('请核对已保存的进展和下一步');
  });
});
