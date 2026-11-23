import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { completedResultForHandoff, failedExecutionDetails } from '../src/client/actions.mjs';
import { AgentManagement } from '../src/client/AgentManagement.jsx';
import { HandoffComposer, suggestHandoffIntent } from '../src/client/HandoffComposer.jsx';
import { ExecutionPlatformEvidence, Workbench } from '../src/client/Workbench.jsx';
import { OverviewCardList, OsActionProposalPanel } from '../src/client/WorkspacePages.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';

describe('workbench execution display helpers', () => {
  it('shows saved card descriptions in the card list and falls back to its detail entry', () => {
    const html = renderToStaticMarkup(React.createElement(OverviewCardList, {
      cards: [
        { id: 'described', title: '说明卡', projectName: '项目甲', description: '整理本周目标与交付进展', responsibleAgentId: 'agent-1', metrics: [] },
        { id: 'empty', title: '无说明卡', projectName: '项目乙', description: ' ', responsibleAgentId: 'agent-1', metrics: [] },
      ],
      agents: [{ id: 'agent-1', name: '项目 Agent', status: 'enabled' }], handoffs: [], busy: false,
      onSelectCard() {}, executionStatus: (status) => status, query: '', onQueryChange() {},
    }));
    expect(html).toContain('class="workspace-card-summary">整理本周目标与交付进展</span>');
    expect(html).not.toContain('class="workspace-card-summary"></span>');
    expect(html).toContain('class="workspace-card-open-label" aria-hidden="true">→</span>');
    expect(html).not.toContain('打开详情');
  });

  it('renders the card page through the client component', () => {
    const html = renderToStaticMarkup(React.createElement(Workbench, { adapter: createFixtureAdapter(), preview: true }));
    expect(html).toContain('workbench-preview');
  });

  const handoff = {
    snapshot: { card: { metrics: [{ id: 'metric-1', name: '播放量', unit: '次' }] } },
    execution: { status: 'completed', result: { summary: '完成', metrics: [{ id: 'metric-1', value: null, period: '本周' }] } },
  };

  it('uses frozen metric labels and only actual completed result values', () => {
    expect(completedResultForHandoff(handoff)).toEqual({
      summary: '完成', metrics: [{ id: 'metric-1', name: '播放量', unit: '次', value: null, period: '本周' }],
    });
    expect(completedResultForHandoff({ ...handoff, execution: { ...handoff.execution, status: 'failed' } })).toBeNull();
    expect(completedResultForHandoff({ ...handoff, execution: { ...handoff.execution, result: { summary: '完成', metrics: [] } } }).metrics).toEqual([]);
  });

  it('shows a readable rate-limit diagnosis and preserves retry zero', () => {
    expect(failedExecutionDetails({ execution: {
      status: 'failed', error: 'request was limited',
      diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT', retry: 0, maxRetries: 5 },
    } })).toEqual({ status: 'failed', error: 'request was limited', reason: '模型请求触发速率限制', code: 'RATE_LIMIT', retries: '0/5' });
    expect(failedExecutionDetails({ execution: { status: 'running', diagnostic: { retry: 0, maxRetries: 5 } } })).toBeNull();
    expect(failedExecutionDetails({ execution: { status: 'interrupted', error: 'Host 停止时任务尚未完成' } })).toMatchObject({ status: 'interrupted', error: 'Host 停止时任务尚未完成' });
    expect(failedExecutionDetails({ execution: { status: 'failed', diagnostic: { retry: null, maxRetries: 0 } } }).retries).toBe('未知/0');
    expect(failedExecutionDetails({ execution: { status: 'failed', error: 'execution-output-invalid', diagnostic: { reasonKind: 'completed', code: null, retry: null, maxRetries: null } } })).toMatchObject({ reason: 'DSH 回合已结束，结果校验或写回未通过', error: 'execution-output-invalid' });
  });

  it('keeps preview Agent edits separate from the frozen history snapshot', async () => {
    const adapter = createFixtureAdapter();
    const before = await adapter.getWorkspace();
    expect(before.handoffs.map((item) => item.execution.status)).toEqual(['completed', 'completed', 'failed', 'queued', 'queued_paused', 'cancelled', 'running']);
    const saved = await adapter.updateAgent({ id: 'fixture-agent-1', name: '新名称', description: '新职责' });
    const after = await adapter.getWorkspace();
    expect(saved).toMatchObject({ id: 'fixture-agent-1', name: '新名称', description: '新职责' });
    expect(after.agents[0].name).toBe('新名称');
    expect(after.handoffs[0].snapshot.agent.name).toBe('内容观察员');
  });

  it('persists synthetic card links symmetrically, idempotently, and by edge', async () => {
    const adapter = createFixtureAdapter();
    const input = { cardId: 'fixture-card-3', relatedCardId: 'fixture-card-4' };
    const added = await adapter.addCardLink(input);
    await adapter.addCardLink({ ...input, cardId: input.relatedCardId, relatedCardId: input.cardId });
    expect(await adapter.listCardLinks(input.cardId)).toEqual({ links: [added] });
    expect(await adapter.listCardLinks(input.relatedCardId)).toEqual({ links: [added] });
    expect(await adapter.removeCardLink(input)).toEqual({ removed: 1 });
    expect(await adapter.listCardLinks(input.relatedCardId)).toEqual({ links: [] });
  });

  it('shows an independent editor for an Agent with no business cards', () => {
    const markup = renderToStaticMarkup(React.createElement(AgentManagement, {
      agents: [{ id: 'ceo-only', name: 'CEO Agent', description: '组织说明', managerId: null }],
      cards: [], draft: null, busy: false, onDraftChange() {}, onStartCreate() {}, onStartEdit() {}, onCancel() {}, onSave() {},
    }));
    expect(markup).toContain('CEO Agent');
    expect(markup).not.toContain('0 张业务卡');
    expect(markup).not.toContain('查看负责的');
    expect(markup).toContain('>编辑成员</button>');
    expect(markup).not.toContain('直接负责 0 张卡');
  });

  it('keeps the handoff composer tied to a compatible existing card and exposes cancellation', () => {
    const props = {
      cards: [{ id: 'card-1', title: '内容卡', projectName: '内容组', responsibleAgentId: 'agent-1' }],
      agents: [{ id: 'agent-1', name: '不匹配的 Agent', projectName: '其他组', status: 'enabled' }],
      selectedCardId: 'card-1', goal: '整理本周数据', busy: false, onGoalChange() {}, onCardChange() {}, onSubmit() {}, onCancelDraft() {}, onCreateCard() {}, onOpenCard() {},
    };
    const markup = renderToStaticMarkup(React.createElement(HandoffComposer, props));
    expect(markup).toContain('尚未设置或不可用');
    expect(markup).toContain('取消交办草稿');
    expect(markup).toContain('disabled=""');

    const compatible = renderToStaticMarkup(React.createElement(HandoffComposer, {
      ...props, agents: [{ id: 'agent-1', name: '内容 Agent', projectName: '内容组', status: 'enabled' }],
    }));
    expect(compatible).toContain('卡片默认负责人：内容 Agent');
    expect(compatible).toContain('保存交办仅创建待启动任务');
  });

  it('offers editable local intent and exact-title hints only in persistent preview', () => {
    expect(suggestHandoffIntent('记下这个想法')).toBe('记想法');
    expect(suggestHandoffIntent('做一次调研')).toBe('做调研');
    expect(suggestHandoffIntent('安排执行这项工作')).toBe('安排执行');
    expect(suggestHandoffIntent('先调研再安排执行')).toBe('待判断');
    expect(suggestHandoffIntent('帮我看看')).toBe('待判断');

    const props = {
      cards: [{ id: 'a', title: '完整目标' }, { id: 'b', title: '完整目标' }], agents: [],
      selectedCardId: '', goal: '完整目标', busy: false, persistentPreview: true,
      onGoalChange() {}, onCardChange() {}, onSaveUnassigned() {}, onCreateCard() {}, onCancelDraft() {},
    };
    const markup = renderToStaticMarkup(React.createElement(HandoffComposer, props));
    expect(markup).toContain('意图提示（可修改）');
    expect(markup).toContain('混合或不明确时请手动判断');
    expect(markup).toContain('完整标题匹配到 2 张同名卡片；请手动选择归属。');
    expect(markup).toContain('value=""');
    expect(markup).toContain('保存目标');
    expect(markup).toContain('保存目标不会启动任务');

    const explicitlySelected = renderToStaticMarkup(React.createElement(HandoffComposer, { ...props, selectedCardId: 'a' }));
    expect(explicitlySelected).not.toContain('同名卡片');
    expect(explicitlySelected).toContain('保存交办仅创建待启动任务');
  });

  it('keeps fixture manager changes separate from frozen task snapshots', async () => {
    const adapter = createFixtureAdapter();
    const before = await adapter.getWorkspace();
    const child = before.agents.find((item) => item.id === 'fixture-agent-1');
    const updated = await adapter.updateAgent({ id: child.id, name: child.name, description: child.description, managerId: 'dsh-workbench-default-org-v1-ceo' });
    const after = await adapter.getWorkspace();
    expect(updated.managerId).toBe('dsh-workbench-default-org-v1-ceo');
    expect(after.handoffs[0].snapshot.agent.managerId).toBe('dsh-workbench-default-org-v1-ceo');
    await expect(adapter.updateAgent({ id: child.id, name: child.name, description: child.description, managerId: 'missing-agent' })).rejects.toThrow('未知的直属上级');
  });

  it('simulates only explicit queue, resume, and cancel adapter actions', async () => {
    const adapter = createFixtureAdapter();
    const pending = await adapter.createHandoff({ requestId: 'fixture-queue-test', goal: '已批准工作', cardId: 'fixture-card-1', agentId: 'fixture-agent-1' });
    expect((await adapter.getWorkspace()).handoffs.find((item) => item.id === pending.id).execution.status).toBe('pending');
    expect((await adapter.executeHandoff(pending.id)).execution.status).toBe('queued');
    expect((await adapter.cancelQueuedHandoff(pending.id)).execution.status).toBe('cancelled');

    const paused = (await adapter.getWorkspace()).handoffs.find((item) => item.execution.status === 'queued_paused');
    expect((await adapter.executeHandoff(paused.id)).execution.status).toBe('queued');
    expect((await adapter.cancelQueuedHandoff(paused.id)).execution.status).toBe('cancelled');
    const after = await adapter.getWorkspace();
    expect(after.handoffs.find((item) => item.id === 'fixture-handoff-completed').execution.result.metrics[0].value).toBe(1280);
    expect(after.handoffs.find((item) => item.id === 'fixture-handoff-failed').execution.status).toBe('failed');
  });

  it('offers the Owner local receipt reader only for terminal OS runner tasks', () => {
    let reads = 0;
    const adapter = { async getOsExecutionLocalReceipt() { reads += 1; return null; } };
    const base = { adapter, handoffs: [], busy: false, onViewHandoff() {}, onStart() {}, onRevoke() {} };
    const execution = { status: 'completed', requestId: 'request-1', sessionId: 'session-1', osRunnerBound: true };
    const legacyOs = renderToStaticMarkup(React.createElement(OsActionProposalPanel, {
      ...base, handoff: { id: 'legacy-os', execution }, proposals: [],
      executionPermissionRequests: [{ handoffId: 'legacy-os', grant: { runnerId: 'mxc-os-runner-v1' } }],
    }));
    expect(legacyOs).toContain('读取仅本地可见的命令回执');
    expect(reads).toBe(0);

    const native = renderToStaticMarkup(React.createElement(OsActionProposalPanel, {
      ...base, handoff: { id: 'native-task', execution: { ...execution, osRunnerBound: false } }, proposals: [],
      executionPermissionRequests: [{ handoffId: 'native-task', grant: { runnerId: 'mxc-os-runner-v1' } }],
    }));
    expect(native).not.toContain('读取仅本地可见的命令回执');
    expect(native).not.toContain('Owner 本机任务回执');

    const proposalChild = renderToStaticMarkup(React.createElement(OsActionProposalPanel, {
      ...base, handoff: { id: 'proposal-child', execution },
      proposals: [{ proposalId: 'proposal-1', childHandoffId: 'proposal-child', status: 'completed', childExecutionStatus: 'completed' }],
    }));
    expect(proposalChild.match(/读取仅本地可见的命令回执/g)).toHaveLength(1);
  });

  it('renders platform and task cancellation evidence without asserting resource release', () => {
    const preflight = { hostOs: { platform: 'linux', architecture: 'arm64' },
      currentIsolationBackend: { kind: 'mxc-candidate', matchesHost: false }, isolation: { cancellation: 'host-validation-record' },
      osExecutionReceipt: { status: 'cancelled', createdAt: '2026-11-20T00:00:00.000Z' } };
    const html = renderToStaticMarkup(React.createElement(ExecutionPlatformEvidence, { preflight }));
    expect(html).toContain('Linux arm64');
    expect(html).toContain('当前主机与该入口的平台或架构不匹配');
    expect(html).toContain('当前请求的本机回执</b> · 已记录取消');
    expect(html).toContain('资源回收仍待独立证据');
  });
});
