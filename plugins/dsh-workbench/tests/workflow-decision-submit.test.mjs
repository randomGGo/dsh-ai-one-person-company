import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ hooks: [], cursor: 0 }));
vi.mock('react', () => {
  const useState = (initial) => {
    const index = runtime.cursor++;
    if (!(index in runtime.hooks)) runtime.hooks[index] = typeof initial === 'function' ? initial() : initial;
    return [runtime.hooks[index], (value) => { runtime.hooks[index] = typeof value === 'function' ? value(runtime.hooks[index]) : value; }];
  };
  const useRef = (initial) => {
    const index = runtime.cursor++;
    if (!(index in runtime.hooks)) runtime.hooks[index] = { current: initial };
    return runtime.hooks[index];
  };
  const useEffect = (effect, dependencies) => {
    const index = runtime.cursor++;
    const previous = runtime.hooks[index];
    if (!previous || dependencies.some((value, depIndex) => value !== previous.dependencies[depIndex])) {
      previous?.cleanup?.();
      runtime.hooks[index] = { dependencies, cleanup: effect() };
    }
  };
  return {
    default: { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }) },
    useState, useRef, useEffect, useLayoutEffect: useEffect, useId: () => 'test-bounds',
  };
});

import { GoalWorkflowContinuationPanel } from '../src/client/GoalWorkflowContinuationPanel.jsx';

function renderComponent(props) {
  runtime.cursor = 0;
  return GoalWorkflowContinuationPanel(props);
}

function elements(root) {
  const found = [];
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    if (typeof node.type === 'function') { visit(node.type(node.props)); return; }
    if ('type' in node && 'props' in node) found.push(node);
    visit(node.props?.children);
  };
  visit(root);
  return found;
}

function textContent(node) {
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return node?.props ? textContent(node.props.children) : '';
}

const availableParticipants = ['worker', 'reviewer'].map(id => ({ id, name: id, projectName: null, status: 'enabled' }));

describe('goal workflow decision submission', () => {
  beforeEach(() => { runtime.hooks = []; runtime.cursor = 0; });

  it('keeps past stage roles fixed during renewal and names the current stage by its title', async () => {
    const grant = { grantId: 'original', status: 'paused', dispatches: 2, maxDispatches: 3, modelRequests: 2, maxModelRequests: 3,
      expiresAt: 0, policy: { plan: [{ id: 'already', assigneeId: 'past-worker', reviewerAgentId: 'past-reviewer' }] },
      tasks: [{ requestId: 'task-1', stepId: 'already', role: 'reviewer', executionStatus: 'completed' }] };
    const adapter = { getGoalWorkflowContinuation: vi.fn(async () => grant),
      previewGoalWorkflowContinuation: vi.fn(async () => ({ previewDigest: 'synthetic', maxDispatches: 4, participants: {} })) };
    const props = { adapter, handoff: { id: 'renew-plan', agentId: 'worker', snapshot: { card: {} } }, agents: availableParticipants,
      workflow: { steps: [{ id: 'already', title: '合成验收', status: 'accepted' },
        { id: 'next', title: '下一阶段', status: 'planned', assigneeId: 'worker', reviewerAgentId: 'reviewer' }] } };
    const content = () => elements(renderComponent(props));
    const button = name => content().find(item => item.type === 'button' && item.props.children[0] === name);
    renderComponent(props);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(textContent(content())).toContain('阶段 1 · 合成验收 · 独立复核 · 已完成');
    await button('预览并重新授权剩余阶段').props.onClick();
    expect(content().filter(item => item.type === 'select').map(item => item.props['aria-label'])).toEqual([
      '连续推进执行人 · 阶段 2', '连续推进独立复核人 · 阶段 2',
    ]);
    expect(textContent(content())).toContain('沿用已绑定人员');
    expect(button('预览授权范围').props.disabled).toBe(false);
    await button('预览授权范围').props.onClick();
    expect(adapter.previewGoalWorkflowContinuation).toHaveBeenCalledWith({ handoffId: 'renew-plan',
      assigneeAgentIds: { already: 'past-worker', next: 'worker' }, reviewerAgentIds: { already: 'past-reviewer', next: 'reviewer' } });
    button('返回当前授权状态').props.onClick();
    expect(button('预览授权范围')).toBeUndefined();
    expect(textContent(content())).toContain('阶段 1 · 合成验收 · 独立复核 · 已完成');
  });

  it.each(['owner-delivery-returned', 'dispatch-budget-exhausted'])('prepares one returned text step with %s and waits for confirmation', async reason => {
    const ownerReturned = reason === 'owner-delivery-returned';
    const grant = { grantId: 'original', status: ownerReturned ? 'failed-result' : 'paused', reason,
      dispatches: 6, maxDispatches: 6, modelRequests: 9, maxModelRequests: 9, expiresAt: 0,
      policy: { finalTextReview: true, plan: [{ id: 'already', assigneeId: 'past-worker', reviewerAgentId: 'past-reviewer' }] } };
    const adapter = { getGoalWorkflowContinuation: vi.fn(async () => grant),
      previewGoalWorkflowContinuation: vi.fn(async () => ({ previewDigest: 'returned-preview', maxDispatches: 8,
        usedDispatches: 6, usedModelRequests: 9, participants: {},
        ...(ownerReturned ? { ownerReturnedTextSteps: ['next'] } : { recommendedModelRequests: 11 }) })),
      issueGoalWorkflowContinuation: vi.fn(async () => null) };
    const props = { adapter, handoff: { id: 'returned-plan', agentId: 'worker', snapshot: { card: {} } }, agents: availableParticipants,
      workflow: { steps: [{ id: 'already', status: 'accepted', executionKind: 'local_text' },
        { id: 'next', status: 'rework', executionKind: 'local_text', assigneeId: 'worker', reviewerAgentId: 'reviewer',
          ...(!ownerReturned && { review: { reviewedBy: { source: 'agent' }, reviewTask: { handoffId: 'previous-review' } } }) }] } };
    const content = () => elements(renderComponent(props));
    const button = name => content().find(item => item.type === 'button' && item.props.children[0] === name);
    renderComponent(props);
    await new Promise(resolve => setTimeout(resolve, 0));
    if (ownerReturned) content();
    else await button('预览并重新授权剩余阶段').props.onClick();
    content();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(adapter.previewGoalWorkflowContinuation).toHaveBeenCalledTimes(1);
    expect(button('预览授权范围')).toBeUndefined();
    expect(content().filter(item => item.type === 'input' && item.props.type === 'number').map(item => item.props.value))
      .toEqual(['60', '11', '8']);
    expect(adapter.issueGoalWorkflowContinuation).not.toHaveBeenCalled();
    const confirmation = button('确认一次性授权并启动');
    expect(confirmation.props.disabled).toBe(false);
    await confirmation.props.onClick();
    expect(adapter.issueGoalWorkflowContinuation).toHaveBeenCalledTimes(1);
    expect(adapter.issueGoalWorkflowContinuation.mock.calls[0][0]).toMatchObject({
      handoffId: 'returned-plan', expectedPreviewDigest: 'returned-preview', maxModelRequests: 11, maxDispatches: 8,
      assigneeAgentIds: { already: 'past-worker', next: 'worker' }, reviewerAgentIds: { already: 'past-reviewer', next: 'reviewer' },
    });
  });

  it('shows one pending preview, retries after the deadline, and preserves edits made during the read', async () => {
    vi.useFakeTimers();
    try {
      let finishLate;
      const adapter = { getGoalWorkflowContinuation: vi.fn(async () => null),
        previewGoalWorkflowContinuation: vi.fn()
          .mockImplementationOnce(() => new Promise(resolve => { finishLate = resolve; }))
          .mockResolvedValueOnce({ previewDigest: 'current-preview', maxDispatches: 4, participants: {} }) };
      const props = { adapter, handoff: { id: 'root-preview', agentId: 'worker', snapshot: { card: {} } },
        workflow: { steps: [{ id: 'one', status: 'planned', assigneeId: 'worker', reviewerAgentId: 'reviewer' }] }, agents: availableParticipants };
      const content = () => elements(renderComponent(props));
      const previewButton = () => content().find(item => item.type === 'button' && item.props.children[0] === '预览授权范围');
      renderComponent(props);
      await vi.advanceTimersByTimeAsync(0);
      const pending = previewButton().props.onClick();
      const repeated = previewButton().props.onClick();
      await vi.advanceTimersByTimeAsync(0);
      expect(adapter.previewGoalWorkflowContinuation).toHaveBeenCalledTimes(1);
      expect(textContent(content())).toContain('正在预览授权范围');
      expect(previewButton().props['aria-disabled']).toBe(true);
      await vi.advanceTimersByTimeAsync(15_001);
      await Promise.all([pending, repeated]);
      expect(textContent(content())).toContain('预览授权范围超过 15 秒');
      expect(previewButton().props['aria-disabled']).toBe(false);
      const retry = previewButton().props.onClick();
      content().filter(item => item.type === 'input' && item.props.type === 'number').at(-1).props.onChange({ target: { value: '2' } });
      await retry;
      finishLate({ previewDigest: 'old-preview', maxDispatches: 99, participants: {} });
      await vi.advanceTimersByTimeAsync(0);
      const dispatch = content().filter(item => item.type === 'input' && item.props.type === 'number').at(-1);
      expect(dispatch.props.value).toBe('2');
      expect(dispatch.props.max).toBe(4);
    } finally { vi.useRealTimers(); }
  });

  it('keeps confirmation unavailable until the typed limits match the current preview', async () => {
    const adapter = { getGoalWorkflowContinuation: vi.fn(async () => null),
      previewGoalWorkflowContinuation: vi.fn(async () => ({ previewDigest: 'current', maxDispatches: 2, participants: {} })) };
    const props = { adapter, handoff: { id: 'root-bounds', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'one', status: 'planned', assigneeId: 'worker', reviewerAgentId: 'reviewer' }] }, agents: availableParticipants };
    const content = () => elements(renderComponent(props));
    const button = label => content().find(item => item.type === 'button' && item.props.children[0] === label);
    const setLimit = (index, value) => content().filter(item => item.type === 'input' && item.props.type === 'number')[index]
      .props.onChange({ target: { value } });
    renderComponent(props);
    await new Promise(resolve => setTimeout(resolve, 0));
    await button('预览授权范围').props.onClick();
    const confirmation = () => button('确认一次性授权并启动');
    for (const [index, value] of [[1, '101'], [1, '-1'], [1, '1.5'], [0, '43201'], [2, '3']]) {
      setLimit(0, '60'); setLimit(1, '2'); setLimit(2, '2');
      setLimit(index, value);
      expect(confirmation().props.disabled).toBe(true);
      expect(content().some(item => item.props['aria-invalid'] === true)).toBe(true);
    }
    setLimit(2, '2');
    expect(confirmation().props.disabled).toBe(false);
  });

  it('submits once and only clears an uncertain authorization after reading the exact new grant', async () => {
    vi.useFakeTimers();
    try {
      let delayedReceipt;
      const adapter = { getGoalWorkflowContinuation: vi.fn(async () => null),
        previewGoalWorkflowContinuation: vi.fn(async () => ({ previewDigest: 'decision-preview', maxDispatches: 2, participants: {} })),
        issueGoalWorkflowContinuation: vi.fn(() => new Promise(resolve => { delayedReceipt = resolve; })) };
      const onUpdated = vi.fn(async () => {});
      const props = { adapter, onUpdated, handoff: { id: 'root-issue', agentId: 'worker', snapshot: { card: {} } },
        workflow: { steps: [{ id: 'one', status: 'planned', assigneeId: 'worker', reviewerAgentId: 'reviewer' }] }, agents: availableParticipants };
      const content = () => elements(renderComponent(props));
      const button = label => content().find(item => item.type === 'button' && item.props.children[0] === label);
      renderComponent(props);
      await vi.advanceTimersByTimeAsync(0);
      await button('预览授权范围').props.onClick();
      content().filter(item => item.type === 'input' && item.props.type === 'number')[1].props.onChange({ target: { value: '3' } });
      const confirm = () => button('确认一次性授权并启动');
      const first = confirm().props.onClick();
      const duplicate = confirm().props.onClick();
      await vi.advanceTimersByTimeAsync(0);
      expect(adapter.issueGoalWorkflowContinuation).toHaveBeenCalledTimes(1);
      expect(confirm().props['aria-disabled']).toBe(true);
      expect(textContent(content())).toContain('正在提交授权');
      await vi.advanceTimersByTimeAsync(15_001);
      await Promise.all([first, duplicate]);
      expect(textContent(content())).toContain('授权结果待核对');
      const input = adapter.issueGoalWorkflowContinuation.mock.calls[0][0];
      const receipt = { grantId: 'saved-grant', handoffId: input.handoffId, status: 'active', expiresAt: input.expiresAt,
        maxDispatches: input.maxDispatches, maxModelRequests: input.maxModelRequests, policy: { previewDigest: input.expectedPreviewDigest },
        dispatches: 0, modelRequests: 0, tasks: [], decisions: [] };
      const check = () => button('核对本次授权');
      await check().props.onClick();
      expect(textContent(content())).toContain('暂未查到本次授权');
      adapter.getGoalWorkflowContinuation.mockResolvedValueOnce({ ...receipt, policy: { previewDigest: 'other' } });
      await check().props.onClick();
      expect(textContent(content())).toContain('暂未查到本次授权');
      expect(content().filter(item => item.type === 'input' && item.props.type === 'number')[1].props.value).toBe('3');
      adapter.getGoalWorkflowContinuation.mockResolvedValueOnce(receipt);
      await check().props.onClick();
      expect(textContent(content())).toContain('已核对本次授权已记录');
      expect(check()).toBeUndefined();
      delayedReceipt(receipt);
      await vi.advanceTimersByTimeAsync(0);
      expect(onUpdated).toHaveBeenCalledTimes(1);
      expect(adapter.issueGoalWorkflowContinuation).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('keeps an unread grant distinct from no grant and retries without applying a late reply', async () => {
    vi.useFakeTimers();
    try {
      let deliverLate;
      const adapter = { getGoalWorkflowContinuation: vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { deliverLate = resolve; }))
        .mockResolvedValueOnce(null) };
      const props = { adapter, handoff: { id: 'root-timeout', agentId: 'worker', snapshot: { card: {} } },
        workflow: { steps: [{ id: 'one', title: 'Synthetic step', status: 'planned' }] }, agents: [] };
      const buttons = () => elements(renderComponent(props)).filter((item) => item.type === 'button');
      renderComponent(props);
      await vi.advanceTimersByTimeAsync(15_001);
      const timedOut = elements(renderComponent(props));
      expect(textContent(timedOut)).toContain('授权状态读取超过 15 秒');
      expect(textContent(timedOut)).not.toContain('尚未授权');
      expect(textContent(timedOut)).not.toContain('预览授权范围');
      const retry = buttons().find((item) => item.props.children[0] === '重试读取阶段状态');
      await retry.props.onClick();
      expect(textContent(elements(renderComponent(props)))).toContain('尚未授权');
      deliverLate({ grantId: 'old', status: 'active', dispatches: 99, decisions: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(textContent(elements(renderComponent(props)))).toContain('尚未授权');
      expect(textContent(elements(renderComponent(props)))).not.toContain('已派发 99');
      expect(adapter.getGoalWorkflowContinuation).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the file tools choice and retries options in place after a failed read', async () => {
    const adapter = { getGoalWorkflowContinuation: vi.fn(async () => null),
      getManagedSessionReuseChoice: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ nativeSessionSettingsOptions: {
        workspaces: [{ id: 'workspace-recovered', title: '可用测试工作区' }],
        permissionPresets: [{ value: 'read-only' }],
      } }) };
    const props = { adapter, handoff: { id: 'root-retry-files', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'one', title: 'Synthetic step', status: 'planned' }] }, agents: [] };
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    elements(renderComponent(props)).find((item) => item.type === 'input' && item.props.type === 'checkbox').props.onChange({ target: { checked: true } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(props));
    expect(textContent(found)).toContain('工作区与权限选项读取失败');
    await found.find((item) => item.type === 'button' && item.props.children[0] === '重新读取工作区和权限').props.onClick();
    found = elements(renderComponent(props));
    expect(found.find((item) => item.type === 'input' && item.props.type === 'checkbox').props.checked).toBe(true);
    expect(textContent(found)).toContain('可用测试工作区');
    expect(textContent(found)).not.toContain('工作区与权限选项读取失败');
  });

  it('retains last status and blocks changes until a failed refresh can be retried', async () => {
    const current = { grantId: 'grant-current', status: 'paused', dispatches: 2, maxDispatches: 4, decisions: [] };
    const adapter = { getGoalWorkflowContinuation: vi.fn().mockResolvedValueOnce(current)
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...current, dispatches: 3 }) };
    const props = { adapter, handoff: { id: 'root-refresh', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'one', title: 'Synthetic step', status: 'planned' }] }, agents: [] };
    const button = (label) => elements(renderComponent(props)).find((item) => item.type === 'button' && item.props.children[0] === label);
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await button('刷新阶段状态').props.onClick();
    expect(textContent(elements(renderComponent(props)))).toContain('已派发 2/4');
    expect(textContent(elements(renderComponent(props)))).toContain('下方保留上次读取状态');
    expect(button('继续已授权流程').props.disabled).toBe(true);
    await button('重试读取阶段状态').props.onClick();
    expect(textContent(elements(renderComponent(props)))).toContain('已派发 3/4');
    expect(button('继续已授权流程').props.disabled).toBe(false);
  });

  it('keeps file tools off by default and binds an explicit DSH workspace choice to the preview', async () => {
    const adapter = {
      getGoalWorkflowContinuation: vi.fn(async () => null),
      getManagedSessionReuseChoice: vi.fn(async () => ({ nativeSessionSettingsOptions: {
        workspaces: [{ id: 'workspace-synthetic', title: 'Synthetic workspace' }],
        permissionPresets: [{ value: 'workspace-write', name: 'Workspace write' }],
      } })),
      previewGoalWorkflowContinuation: vi.fn(async () => ({ previewDigest: 'synthetic-preview', maxDispatches: 2, participants: {} })),
    };
    const props = { adapter, handoff: { id: 'root-files', agentId: 'worker', snapshot: { card: { projectName: 'sample' } } },
      workflow: { steps: [{ id: 'step-files', title: 'Synthetic change', status: 'planned', assigneeId: 'worker', reviewerAgentId: 'reviewer' }] }, agents: availableParticipants };
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(props));
    expect(found.find((item) => item.type === 'input' && item.props.type === 'checkbox').props.checked).toBe(false);
    await found.find((item) => item.type === 'button' && item.props.children[0] === '预览授权范围').props.onClick();
    expect(adapter.previewGoalWorkflowContinuation.mock.calls[0][0]).not.toHaveProperty('fileTools');
    expect(adapter.getManagedSessionReuseChoice).not.toHaveBeenCalled();
    found.find((item) => item.type === 'input' && item.props.type === 'checkbox').props.onChange({ target: { checked: true } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    found = elements(renderComponent(props));
    expect(found.find((item) => item.type === 'button' && item.props.children[0] === '预览授权范围').props.disabled).toBe(true);
    const selects = found.filter((item) => item.type === 'select');
    selects.at(-2).props.onChange({ target: { value: 'workspace-synthetic' } });
    found = elements(renderComponent(props));
    found.filter((item) => item.type === 'select').at(-1).props.onChange({ target: { value: 'workspace-write' } });
    found = elements(renderComponent(props));
    await found.find((item) => item.type === 'button' && item.props.children[0] === '预览授权范围').props.onClick();
    expect(adapter.previewGoalWorkflowContinuation.mock.lastCall[0].fileTools).toEqual({ workspaceId: 'workspace-synthetic', permissionPreset: 'workspace-write' });
    found = elements(renderComponent(props));
    found.filter((item) => item.type === 'select').at(-2).props.onChange({ target: { value: '' } });
    expect(elements(renderComponent(props)).some((item) => item.type === 'button' && item.props.children[0] === '确认一次性授权并启动')).toBe(false);
    let finishOldPreview;
    adapter.previewGoalWorkflowContinuation.mockImplementationOnce(() => new Promise((resolve) => { finishOldPreview = resolve; }));
    found.filter((item) => item.type === 'select').at(-2).props.onChange({ target: { value: 'workspace-synthetic' } });
    found = elements(renderComponent(props));
    const pending = found.find((item) => item.type === 'button' && item.props.children[0] === '预览授权范围').props.onClick();
    await Promise.resolve();
    found.filter((item) => item.type === 'select').at(-1).props.onChange({ target: { value: '' } });
    finishOldPreview({ previewDigest: 'stale-preview', maxDispatches: 2, participants: {} });
    await pending;
    expect(elements(renderComponent(props)).some((item) => item.type === 'button' && item.props.children[0] === '确认一次性授权并启动')).toBe(false);
  });

  it('reads CEO workspace authorization after selection and uses only the latest preview on confirmation', async () => {
    let finishOldPreview;
    let picker;
    let workspaces = [{ id: 'workspace-old', title: '旧工作区' }];
    const adapter = {
      getGoalWorkflowContinuation: vi.fn(async () => null),
      renderDshWorkspacePicker: value => { picker = value; return null; },
      getManagedSessionReuseChoice: vi.fn(async () => ({ nativeSessionSettingsOptions: {
        workspaces,
        permissionPresets: [{ value: 'read-only' }, { value: 'workspace-write' }],
      } })),
      previewGoalWorkflowContinuation: vi.fn()
        .mockImplementationOnce(() => new Promise(resolve => { finishOldPreview = resolve; }))
        .mockRejectedValueOnce(new Error('unavailable'))
        .mockResolvedValueOnce({ previewDigest: 'planned-code-preview', maxDispatches: 2, participants: {},
          fileTools: { selection: { workspaceCanonicalPath: 'H:/isolated/code' } } }),
      issueGoalWorkflowContinuation: vi.fn(async input => ({ grantId: 'planned-code-grant', status: 'active', handoffId: input.handoffId,
        policy: { previewDigest: input.expectedPreviewDigest }, expiresAt: input.expiresAt,
        maxDispatches: input.maxDispatches, maxModelRequests: input.maxModelRequests })),
    };
    const props = { adapter, ceoWorkspaceRequired: true, handoff: { id: 'root-planned-code', agentId: 'worker', snapshot: { card: { projectName: 'sample' } } },
      workflow: { steps: [{ id: 'step-code', title: '实现代码任务', status: 'planned', executionKind: 'file_write',
        requiredFiles: ['src/main.mjs'], assigneeId: 'worker', reviewerAgentId: 'reviewer' }] }, agents: availableParticipants };
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    const content = () => elements(renderComponent(props));
    const button = name => content().find(item => item.type === 'button' && item.props.children[0] === name);
    const chooseWorkspace = id => content().filter(item => item.type === 'select').at(-2).props.onChange({ target: { value: id } });
    renderComponent(props);
    await settle();
    expect(textContent(content())).toContain('必交文件：src/main.mjs');
    expect(textContent(content())).toContain('已按任务方案预设执行与复核人员');
    expect(content().find(item => item.type === 'input' && item.props.type === 'checkbox').props.checked).toBe(false);
    expect(button('预览授权范围')).toBeUndefined();
    expect(button('确认一次性授权并启动')).toBeUndefined();
    expect(adapter.previewGoalWorkflowContinuation).not.toHaveBeenCalled();

    chooseWorkspace('workspace-old');
    content();
    await settle();
    expect(textContent(content())).toContain('正在读取授权范围');
    button('选择或添加 DSH 工作区').props.onClick();
    content();
    expect(picker.open).toBe(true);
    const capture = content().find(item => item.props.onMouseDownCapture)?.props.onMouseDownCapture;
    const item = { focus: vi.fn() };
    const pointer = { button: 0, target: { closest: () => item }, preventDefault: vi.fn() };
    capture(pointer);
    expect(pointer.preventDefault).toHaveBeenCalledOnce();
    expect(item.focus).toHaveBeenCalledWith({ preventScroll: true });
    capture({ ...pointer, button: 2 });
    expect(pointer.preventDefault).toHaveBeenCalledOnce();
    workspaces = [...workspaces, { id: 'workspace-code', title: '代码工作区' }];
    picker.onPick('workspace-code');
    content();
    await settle();
    expect(adapter.getManagedSessionReuseChoice).toHaveBeenCalledTimes(2);
    expect(content().filter(item => item.type === 'select').at(-2).props.value).toBe('workspace-code');
    content();
    await settle();
    expect(button('确认一次性授权并启动')).toBeUndefined();
    expect(textContent(content())).toContain('预览授权范围失败');
    await button('重试读取授权范围').props.onClick();
    finishOldPreview({ previewDigest: 'stale-preview', maxDispatches: 2, participants: {} });
    await settle();

    expect(adapter.previewGoalWorkflowContinuation).toHaveBeenCalledTimes(3);
    expect(adapter.previewGoalWorkflowContinuation.mock.lastCall[0]).toMatchObject({
      assigneeAgentIds: { 'step-code': 'worker' }, reviewerAgentIds: { 'step-code': 'reviewer' },
      fileTools: { workspaceId: 'workspace-code', permissionPreset: 'workspace-write' },
    });
    expect(textContent(content())).toContain('本次将授权 8 次模型请求、最多 2 次阶段派发');
    expect(textContent(content())).toContain('文件范围：H:/isolated/code');
    expect(adapter.issueGoalWorkflowContinuation).not.toHaveBeenCalled();
    await button('确认一次性授权并启动').props.onClick();
    expect(adapter.issueGoalWorkflowContinuation).toHaveBeenCalledTimes(1);
    expect(adapter.issueGoalWorkflowContinuation.mock.lastCall[0]).toMatchObject({
      maxModelRequests: 8, maxDispatches: 2, expectedPreviewDigest: 'planned-code-preview',
      fileTools: { workspaceId: 'workspace-code', permissionPreset: 'workspace-write' },
    });
  });

  it('keeps the CEO-specific eight-request default out of generic file workflows', async () => {
    const adapter = { getGoalWorkflowContinuation: vi.fn(async () => null),
      getManagedSessionReuseChoice: vi.fn(async () => ({ nativeSessionSettingsOptions: {
        workspaces: [{ id: 'workspace-generic', title: 'Generic workspace' }],
        permissionPresets: [{ value: 'workspace-write' }],
      } })) };
    const props = { adapter, handoff: { id: 'root-generic-file', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'generic-file', title: 'Generic file task', status: 'planned', executionKind: 'file_write',
        assigneeId: 'worker', reviewerAgentId: 'reviewer' }] }, agents: availableParticipants };
    renderComponent(props);
    await new Promise(resolve => setTimeout(resolve, 0));
    const budgets = elements(renderComponent(props)).filter(item => item.type === 'input' && item.props.type === 'number');
    expect(budgets[1].props.value).toBe('');
  });

  it.each([{ input: '1', expected: '1' }, { input: '3', expected: '2' }])(
    'preserves an explicit dispatch cap only when it is within the preview bound ($input → $expected)', async ({ input, expected }) => {
      const adapter = { getGoalWorkflowContinuation: vi.fn(async () => null),
        previewGoalWorkflowContinuation: vi.fn(async () => ({ previewDigest: 'synthetic-cap', maxDispatches: 2, participants: {} })) };
      const props = { adapter, handoff: { id: 'root-cap', agentId: 'worker', snapshot: { card: {} } },
        workflow: { steps: [{ id: 'step-cap', title: 'Synthetic step', status: 'planned' }] }, agents: [] };
      renderComponent(props);
      await new Promise((resolve) => setTimeout(resolve, 0));
      let found = elements(renderComponent(props));
      found.filter((item) => item.type === 'input' && item.props.type === 'number').at(-1)
        .props.onChange({ target: { value: input } });
      found = elements(renderComponent(props));
      await found.find((item) => item.type === 'button' && item.props.children[0] === '预览授权范围').props.onClick();
      found = elements(renderComponent(props));
      expect(found.filter((item) => item.type === 'input' && item.props.type === 'number').at(-1).props.value).toBe(expected);
    });

  it('requires a renewal dispatch cap above fresh usage while preserving another valid owner cap', async () => {
    const grant = { grantId: 'grant-used-cap', status: 'active', dispatches: 1, maxDispatches: 1,
      modelRequests: 2, maxModelRequests: 2, expiresAt: Date.now() + 60_000, decisions: [] };
    const adapter = { getGoalWorkflowContinuation: vi.fn().mockResolvedValueOnce(grant).mockResolvedValueOnce(grant),
      previewGoalWorkflowContinuation: vi.fn(async () => ({ previewDigest: 'synthetic-used-cap', maxDispatches: 4, participants: {} })) };
    const props = { adapter, handoff: { id: 'root-used-cap', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'step-used-cap', title: 'Synthetic step', status: 'planned' }] }, agents: [] };
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(props));
    await found.find((item) => item.type === 'button' && item.props.children[0] === '预览并重新授权剩余阶段').props.onClick();
    found = elements(renderComponent(props));
    let dispatchInput = found.filter((item) => item.type === 'input' && item.props.type === 'number').at(-1);
    dispatchInput.props.onChange({ target: { value: '1' } });
    found = elements(renderComponent(props));
    await found.find((item) => item.type === 'button' && item.props.children[0] === '预览授权范围').props.onClick();
    found = elements(renderComponent(props));
    dispatchInput = found.filter((item) => item.type === 'input' && item.props.type === 'number').at(-1);
    expect(dispatchInput.props.value).toBe('4');
    dispatchInput.props.onChange({ target: { value: '2' } });
    found = elements(renderComponent(props));
    await found.find((item) => item.type === 'button' && item.props.children[0] === '预览授权范围').props.onClick();
    found = elements(renderComponent(props));
    expect(found.filter((item) => item.type === 'input' && item.props.type === 'number').at(-1).props.value).toBe('2');
  });

  it('reads the current grant before opening the renewal form or showing cumulative usage', async () => {
    const oldGrant = { grantId: 'grant-freshness', status: 'active', dispatches: 1, maxDispatches: 1,
      modelRequests: 2, maxModelRequests: 2, expiresAt: Date.now() + 60_000, decisions: [] };
    const currentGrant = { ...oldGrant, dispatches: 5, maxDispatches: 6, modelRequests: 7, maxModelRequests: 8 };
    let resolveFresh;
    const freshRead = new Promise((resolve) => { resolveFresh = resolve; });
    const adapter = { getGoalWorkflowContinuation: vi.fn().mockResolvedValueOnce(oldGrant).mockImplementationOnce(() => freshRead) };
    const props = { adapter, handoff: { id: 'root-freshness', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'step-freshness', title: 'Synthetic step', status: 'planned' }] }, agents: [] };
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(props));
    const begin = found.find((item) => item.type === 'button' && item.props.children[0] === '预览并重新授权剩余阶段');
    const pending = begin.props.onClick();
    found = elements(renderComponent(props));
    expect(textContent(found)).toContain('正在读取续签前最新授权和累计用量');
    expect(textContent(found)).not.toContain('重新确认剩余阶段');
    resolveFresh(currentGrant);
    await pending;
    found = elements(renderComponent(props));
    expect(textContent(found)).toContain('已累计使用 5 次派发、7 次模型分发');
  });

  it('keeps the prior grant visible and explicitly stale when renewal usage refresh fails', async () => {
    const oldGrant = { grantId: 'grant-stale', status: 'active', dispatches: 1, maxDispatches: 1,
      modelRequests: 2, maxModelRequests: 2, expiresAt: Date.now() + 60_000, decisions: [] };
    const adapter = { getGoalWorkflowContinuation: vi.fn().mockResolvedValueOnce(oldGrant)
      .mockRejectedValueOnce(new Error('synthetic-refresh-failed')) };
    const props = { adapter, handoff: { id: 'root-stale', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'step-stale', title: 'Synthetic step', status: 'planned' }] }, agents: [] };
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(props));
    await found.find((item) => item.type === 'button' && item.props.children[0] === '预览并重新授权剩余阶段').props.onClick();
    found = elements(renderComponent(props));
    expect(textContent(found)).toContain('仍保留上次读取状态，未重置额度');
    expect(textContent(found)).not.toContain('重新确认剩余阶段');
    expect(textContent(found)).toContain('已派发 1/1');
  });

  it('clears stale renewal loading on handoff change and ignores the old renewal result', async () => {
    const oldGrant = { grantId: 'grant-old-page', status: 'active', dispatches: 1, maxDispatches: 1,
      modelRequests: 2, maxModelRequests: 2, expiresAt: Date.now() + 60_000, decisions: [] };
    const newGrant = { ...oldGrant, grantId: 'grant-new-page', dispatches: 6, modelRequests: 8 };
    let resolveOldRenewal;
    const oldRenewal = new Promise((resolve) => { resolveOldRenewal = resolve; });
    const adapter = { getGoalWorkflowContinuation: vi.fn()
      .mockResolvedValueOnce(oldGrant)
      .mockImplementationOnce(() => oldRenewal)
      .mockResolvedValueOnce(newGrant) };
    const oldProps = { adapter, handoff: { id: 'root-old-page', agentId: 'worker', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'step-old-page', title: 'Old step', status: 'planned' }] }, agents: [] };
    renderComponent(oldProps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(oldProps));
    const pendingRenewal = found.find((item) => item.type === 'button' && item.props.children[0] === '预览并重新授权剩余阶段').props.onClick();
    expect(textContent(elements(renderComponent(oldProps)))).toContain('正在读取续签前最新授权和累计用量');

    const newProps = { ...oldProps, handoff: { ...oldProps.handoff, id: 'root-new-page' },
      workflow: { steps: [{ id: 'step-new-page', title: 'New step', status: 'planned' }] } };
    renderComponent(newProps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    found = elements(renderComponent(newProps));
    expect(textContent(found)).toContain('已派发 6/1');
    expect(textContent(found)).not.toContain('正在读取续签前最新授权和累计用量');

    resolveOldRenewal({ ...oldGrant, dispatches: 99, modelRequests: 99 });
    await pendingRenewal;
    found = elements(renderComponent(newProps));
    expect(textContent(found)).toContain('已派发 6/1');
    expect(textContent(found)).toContain('已用模型请求 8/2');
    expect(textContent(found)).not.toContain('正在读取续签前最新授权和累计用量');
  });

  it('binds the selected option to the current decision version and ignores a repeated click while pending', async () => {
    const decision = { decisionId: 'decision-1', rootHandoffId: 'root-1', version: 7, status: 'pending_user', answerReady: true,
      question: '继续吗？', recommendedOptionId: 'yes', options: [{ id: 'yes', label: '继续', impact: '余下一步' }] };
    const grant = { status: 'active', dispatches: 0, maxDispatches: 2, modelRequests: 0, maxModelRequests: 2, decisions: [decision] };
    let currentGrant = grant;
    let resolveAnswer;
    const answerPending = new Promise((resolve) => { resolveAnswer = resolve; });
    const adapter = {
      getGoalWorkflowContinuation: vi.fn(async () => currentGrant),
      answerGoalWorkflowDecision: vi.fn(() => answerPending),
    };
    const props = { adapter, handoff: { id: 'root-1', agentId: 'a', snapshot: { card: { projectName: 'sample' } } },
      workflow: { steps: [{ id: 'step-1', status: 'planned' }] }, agents: [], decisionCapability: true, onUpdated: vi.fn(async () => {}) };

    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let tree = renderComponent(props);
    let found = elements(tree);
    const radio = found.find((item) => item.type === 'input' && item.props.type === 'radio');
    radio.props.onChange();
    tree = renderComponent(props);
    found = elements(tree);
    const submit = found.find((item) => item.type === 'button' && item.props.children[0] === '记录此决定');
    const firstClick = submit.props.onClick();
    await submit.props.onClick();
    expect(adapter.answerGoalWorkflowDecision).toHaveBeenCalledTimes(1);
    expect(adapter.answerGoalWorkflowDecision).toHaveBeenCalledWith({ decisionId: 'decision-1', expectedVersion: 7, optionId: 'yes' });

    currentGrant = { ...grant, decisions: [{ ...decision, status: 'answered', answer: { optionId: 'yes' } }] };
    resolveAnswer({ decision: currentGrant.decisions[0], continuation: currentGrant });
    await firstClick;
    expect(props.onUpdated).toHaveBeenCalledTimes(1);
  });

  it('keeps the selected option after answer failure', async () => {
    const decision = { decisionId: 'decision-fail', version: 3, status: 'pending_user', answerReady: true, question: '继续吗？',
      recommendedOptionId: 'yes', options: [{ id: 'yes', label: '继续', impact: '后续动作' }] };
    const grant = { status: 'active', dispatches: 0, maxDispatches: 2, modelRequests: 0, maxModelRequests: 2, decisions: [decision] };
    const adapter = { getGoalWorkflowContinuation: vi.fn(async () => grant),
      answerGoalWorkflowDecision: vi.fn(async () => { throw new Error('synthetic-answer-failed'); }) };
    const props = { adapter, handoff: { id: 'root-fail', agentId: 'a', snapshot: { card: { projectName: 'sample' } } },
      workflow: { steps: [{ id: 'step-1', status: 'planned' }] }, agents: [], decisionCapability: true };
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(props));
    found.find((item) => item.type === 'input' && item.props.type === 'radio').props.onChange();
    found = elements(renderComponent(props));
    const submit = found.find((item) => item.type === 'button' && item.props.children[0] === '记录此决定');
    await submit.props.onClick();
    found = elements(renderComponent(props));
    expect(found.find((item) => item.type === 'input' && item.props.type === 'radio').props.checked).toBe(true);
    expect(found.find((item) => item.type === 'button' && item.props.children[0] === '记录此决定').props.disabled).toBe(false);
    expect(found.find((item) => item.props.role === 'alert').props.children[0]).toContain('本次答复结果待核对');
  });

  it.each(['answered', 'waiting', 'wrong-version'])('reads back the exact %s receipt after a lost response without resubmitting', async (mode) => {
    const optionId = mode === 'answered' ? 'yes' : 'waiting';
    const decision = { decisionId: 'decision-lost', rootHandoffId: 'root-lost', version: 3, status: 'pending_user',
      answerReady: true, question: '核对条件', options: [{ id: optionId, label: '确认', impact: '等待检查' }] };
    const grant = { status: 'paused', dispatches: 1, maxDispatches: 2, modelRequests: 1, maxModelRequests: 2, decisions: [decision] };
    const receipt = { decisionId: decision.decisionId, version: mode === 'wrong-version' ? 2 : 3,
      optionId, outcome: 'condition-not-satisfied', checkedAt: '2026-11-19T10:00:00Z' };
    const saved = mode === 'answered' ? { ...decision, status: 'answered', answer: { optionId } }
      : { ...decision, conditionReceipt: receipt };
    const adapter = { getGoalWorkflowContinuation: vi.fn().mockResolvedValueOnce(grant)
      .mockResolvedValue({ ...grant, decisions: [saved] }),
    answerGoalWorkflowDecision: vi.fn().mockRejectedValue(new Error('synthetic-lost-response')) };
    const props = { adapter, handoff: { id: 'root-lost', agentId: 'a', snapshot: { card: {} } },
      workflow: { steps: [{ id: 'step-1', status: 'planned' }] }, agents: [], decisionCapability: true, onUpdated: vi.fn() };

    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    elements(renderComponent(props)).find((item) => item.type === 'input' && item.props.type === 'radio').props.onChange();
    await elements(renderComponent(props)).find((item) => item.type === 'button' && item.props.children[0] === '记录此决定').props.onClick();

    const found = elements(renderComponent(props));
    expect(adapter.answerGoalWorkflowDecision).toHaveBeenCalledTimes(1);
    expect(adapter.getGoalWorkflowContinuation).toHaveBeenCalledTimes(2);
    expect(textContent(found).includes('已记录外部条件尚未满足')).toBe(mode === 'waiting');
    if (mode === 'wrong-version') {
      expect(found.find((item) => item.props.role === 'alert').props.children[0]).toContain('本次答复结果待核对');
      expect(found.find((item) => item.type === 'input' && item.props.type === 'radio').props.checked).toBe(true);
      expect(props.onUpdated).not.toHaveBeenCalled();
    } else {
      expect(found.some((item) => item.props.role === 'alert')).toBe(false);
      expect(found.find((item) => item.type === 'input' && item.props.type === 'radio')?.props.checked).not.toBe(true);
      expect(props.onUpdated).toHaveBeenCalledTimes(1);
    }
  });

  it('clears the continuation error after refresh confirms an active unblocked grant', async () => {
    const decision = { decisionId: 'decision-resume', version: 5, status: 'pending_user', answerReady: true, question: '继续吗？',
      recommendedOptionId: 'yes', options: [{ id: 'yes', label: '继续', impact: '既有范围内继续' }] };
    const pendingGrant = { status: 'paused', reason: 'synthetic-continuation-block', dispatches: 1, maxDispatches: 2,
      modelRequests: 1, maxModelRequests: 2, decisions: [decision] };
    let currentGrant = pendingGrant;
    const answerDecision = { ...decision, status: 'answered', answer: { optionId: 'yes' } };
    const adapter = {
      getGoalWorkflowContinuation: vi.fn(async () => currentGrant),
      answerGoalWorkflowDecision: vi.fn(async () => ({ decision: answerDecision, continuation: pendingGrant, continuationError: 'synthetic-continuation-block' })),
    };
    const props = { adapter, handoff: { id: 'root-resume', agentId: 'a', snapshot: { card: { projectName: 'sample' } } },
      workflow: { steps: [{ id: 'step-1', status: 'planned' }] }, agents: [], decisionCapability: true, onUpdated: vi.fn(async () => {}) };
    renderComponent(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let found = elements(renderComponent(props));
    found.find((item) => item.type === 'input' && item.props.type === 'radio').props.onChange();
    found = elements(renderComponent(props));
    await found.find((item) => item.type === 'button' && item.props.children[0] === '记录此决定').props.onClick();
    found = elements(renderComponent(props));
    const hasBlockedNotice = () => found.some((item) => item.type === 'p' && typeof item.props.children?.[0] === 'string'
      && item.props.children[0].includes('答案已记录'));
    expect(hasBlockedNotice()).toBe(true);

    currentGrant = { ...pendingGrant, status: 'active', reason: null, decisions: [answerDecision] };
    found.find((item) => item.type === 'button' && item.props.children[0] === '刷新阶段状态').props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    found = elements(renderComponent(props));
    expect(hasBlockedNotice()).toBe(false);
  });
});
