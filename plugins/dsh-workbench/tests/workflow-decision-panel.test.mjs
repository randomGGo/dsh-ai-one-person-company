import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkflowDecisionCards } from '../src/client/GoalWorkflowContinuationPanel.jsx';
import { TodoPage } from '../src/client/WorkspacePages.jsx';
import { openWorkflowSourceHandoff } from '../src/client/workspace-navigation.mjs';

const decision = {
  decisionId: 'decision-1', rootHandoffId: 'root-1', handoffId: 'child-1', stepId: 'step-2', attempt: 2,
  requestId: 'request-1', sessionId: 'session-1', version: 4, status: 'pending_user', answerReady: true,
  question: '是否按现有范围完成阶段？', blockedReason: '等待确认外部来源是否纳入', resultSummary: '已完成本地核对',
  completedSteps: [{ stepId: 'step-1', title: '收集材料', resultSummary: '已核对两份材料' }],
  remainingSteps: [{ stepId: 'step-2', title: '整理结论', status: 'planned' }],
  recommendedOptionId: 'continue',
  options: [{ id: 'continue', label: '继续整理', impact: '完成余下一个阶段', effect: 'continue' },
    { id: 'pause', label: '暂停', impact: '保留当前结果', effect: 'stay_paused' }],
};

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

describe('goal workflow decision UI', () => {
  it('shows progress, blocker, recommendation impact, bound version and answer state', () => {
    const markup = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [decision], rootHandoffId: 'root-1', answers: {}, decisionCapability: true, busy: false,
      onAnswerChange() {}, onAnswer() {},
    }));
    expect(markup).toContain('已完成：收集材料（已核对两份材料）');
    expect(markup).toContain('阻塞问题：等待确认外部来源是否纳入');
    expect(markup).toContain('答复后剩余动作：整理结论');
    expect(markup).toMatch(/继续整理.*影响：完成余下一个阶段.*答复后继续现有授权范围内的工作流.*（推荐）/u);
    expect(markup.split('完成余下一个阶段')).toHaveLength(2);
    expect(markup).toContain('决策 decision-1 · 来源 child-1');
    expect(markup).toContain('决策版本 4');
    expect(markup).toContain('答复不会签发费用、工具或写入授权');
    expect(markup).toContain('<small>当前结果：已完成本地核对</small>');
    expect(markup).not.toContain('查看完整结果');
    expect(markup).toContain('type="radio"');

    const controlledWait = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [{ ...decision, status: 'answered', controlledWaitSourceValid: true, answer: { optionId: 'continue' } }],
      rootHandoffId: 'root-1', answers: {}, decisionCapability: true, busy: false, onViewHandoff() {},
      onAnswerChange() {}, onAnswer() {},
    }));
    expect(controlledWait).toContain('原Native收尾请求已到受控限额边界并返回失败终态');
    expect(controlledWait).toContain('打开来源任务并核对续作');

    const answered = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [{ ...decision, status: 'answered', answer: { optionId: 'pause' } }], rootHandoffId: 'root-1',
      answers: {}, decisionCapability: true, busy: false, onAnswerChange() {}, onAnswer() {},
    }));
    expect(answered).toContain('已答复：暂停');
    expect(answered).not.toContain('type="radio"');

    const stale = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [{ ...decision, status: 'stale' }], rootHandoffId: 'root-1', answers: {},
      decisionCapability: true, busy: false, onAnswerChange() {}, onAnswer() {},
    }));
    expect(stale).toContain('此决策已过期，不能按旧版本答复。');
    expect(stale).not.toContain('type="radio"');

    const finalizing = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [{ ...decision, answerReady: false, waitState: 'waiting-finalization' }], rootHandoffId: 'root-1', answers: {},
      decisionCapability: true, busy: false, onAnswerChange() {}, onAnswer() {},
    }));
    expect(finalizing).toContain('本轮正在收尾，结束后可答复。');
    expect(finalizing).toContain('等待本轮状态');
    expect(finalizing).toContain('disabled=""');

    const unknown = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [{ ...decision, answerReady: false, waitState: 'result-unknown' }], rootHandoffId: 'root-1', answers: {},
      decisionCapability: true, busy: false, onAnswerChange() {}, onAnswer() {},
    }));
    expect(unknown).toContain('本轮结果未知，请先核对原任务结果。');

    for (const answerReady of [undefined, 'true']) {
      const notExplicitlyReady = { ...decision, answerReady };
      if (answerReady === undefined) delete notExplicitlyReady.answerReady;
      const markup = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
        decisions: [notExplicitlyReady], rootHandoffId: 'root-1', answers: { 'decision-1': { version: 4, optionId: 'continue' } },
        decisionCapability: true, busy: false, onAnswerChange() {}, onAnswer() {},
      }));
      expect(markup).toContain('disabled=""');
    }

    const external = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [{ ...decision, waitKind: 'external', waitState: 'waiting-external' }], rootHandoffId: 'root-1', answers: {},
      decisionCapability: true, busy: false, onAnswerChange() {}, onAnswer() {},
    }));
    expect(external).toContain('等待你核实外部条件；Host 不会自动检查外部系统。');

    const blocked = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [decision], rootHandoffId: 'root-1', answers: {}, decisionCapability: true, busy: false,
      continuationError: 'dispatch-budget-exhausted', onAnswerChange() {}, onAnswer() {},
    }));
    expect(blocked).toContain('答案已记录，但续作受阻：dispatch-budget-exhausted');

    const changedVersionTree = WorkflowDecisionCards({ decisions: [{ ...decision, version: 5 }], rootHandoffId: 'root-1',
      answers: { 'decision-1': { version: 4, optionId: 'continue' } }, decisionCapability: true, busy: false,
      onAnswerChange() {}, onAnswer() {}, });
    const changedVersionElements = elements(changedVersionTree);
    expect(changedVersionElements.find((item) => item.type === 'input' && item.props.type === 'radio').props.checked).toBe(false);
    expect(changedVersionElements.find((item) => item.type === 'button').props.disabled).toBe(true);
  });

  it('submits the selected existing option with the bound decision and version', async () => {
    const onAnswer = vi.fn();
    const tree = WorkflowDecisionCards({ decisions: [decision], rootHandoffId: 'root-1', answers: { 'decision-1': { version: 4, optionId: 'pause' } },
      decisionCapability: true, busy: false, onAnswerChange() {}, onAnswer });
    const button = elements(tree).find((item) => item.type === 'button' && item.props.children === '记录此决定');
    await button.props.onClick();
    expect(onAnswer).toHaveBeenCalledWith(decision);
  });

  it('opens only the matched controlled-wait source handoff from its card button', async () => {
    const source = { id: 'child-1', goal: '检查原任务', cardId: 'card-1',
      execution: { requestId: decision.requestId, sessionId: decision.sessionId } };
    const onViewHandoff = vi.fn();
    const onMissing = vi.fn();
    const trigger = {};
    const tree = WorkflowDecisionCards({ decisions: [{ ...decision, controlledWaitSourceValid: true }], rootHandoffId: 'root-1',
      answers: {}, decisionCapability: true, busy: false,
      onViewHandoff: (action, control) => openWorkflowSourceHandoff(action, [source], onViewHandoff, control, onMissing),
      onAnswerChange() {}, onAnswer() {}, });
    const button = elements(tree).find((item) => item.type === 'button' && item.props.children === '打开来源任务并核对续作');
    const sourceAction = { handoffId: source.id, label: '打开来源任务并核对续作', section: 'recovery',
      requestId: decision.requestId, sessionId: decision.sessionId };
    await button.props.onClick({ currentTarget: trigger });
    expect(onViewHandoff).toHaveBeenCalledWith(source, {
      preserveSameCardDraft: true, openTaskSection: 'recovery', sourceTaskAction: sourceAction, trigger,
    });
    expect(onMissing).not.toHaveBeenCalled();

    const staleSource = { ...source, execution: { ...source.execution, requestId: 'next-request' } };
    expect(openWorkflowSourceHandoff(sourceAction, [staleSource], onViewHandoff, trigger, onMissing)).toBe(false);
    expect(onViewHandoff).toHaveBeenCalledTimes(1);
    expect(onMissing).toHaveBeenCalledWith('child-1');
  });

  it('shows workflow decisions in Todo and labels the root task separately from its source child', () => {
    const root = { id: 'root-1', goal: '推进季度报告', cardId: 'card-1', snapshot: { card: { title: '经营分析' } }, execution: { status: 'completed' } };
    const child = { id: 'child-1', goal: '整理阶段结论', cardId: 'card-1', snapshot: { card: { title: '经营分析' } },
      execution: { status: 'completed', requestId: decision.requestId, sessionId: decision.sessionId } };
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [root, child], cards: [{ id: 'card-1', title: '经营分析' }], workflowDecisions: [{ ...decision, waitState: 'result-unknown', answerReady: false }],
      goalWorkflowDecisionCapability: true, reviewRequests: [], busy: false, onViewHandoff() {},
      executionStatus: (status) => status, formatDate: () => '',
    }));
    expect(markup).toContain('需要你决定');
    expect(markup).toContain('经营分析 · 推进季度报告');
    expect(markup).toContain('来源子任务 child-1');
    expect(markup).toContain('打开来源任务');
    expect(markup).toContain('查看主任务');
    expect(markup).toContain('本轮结果未知，请先核对原任务结果。');
    expect(markup).toContain('答复后继续现有授权范围内的工作流');

    const answeredRecovery = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [root, { ...child, execution: { ...child.execution, status: 'failed' } }], cards: [{ id: 'card-1', title: '经营分析' }],
      workflowDecisions: [{ ...decision, status: 'answered', controlledWaitSourceValid: true, answer: { optionId: 'continue' } }],
      goalWorkflowDecisionCapability: true, reviewRequests: [], busy: false, onViewHandoff() {},
      executionStatus: (status) => status, formatDate: () => '',
    }));
    expect(answeredRecovery).toContain('收尾请求达到本次授权额度后失败');
    expect(answeredRecovery).toContain('打开来源任务并核对续作');

    const notReadyTodo = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [root, child], cards: [{ id: 'card-1', title: '经营分析' }],
      workflowDecisions: [{ ...decision, answerReady: undefined, waitState: 'waiting-user' }],
      goalWorkflowDecisionCapability: true, reviewRequests: [], busy: false, onViewHandoff() {},
      executionStatus: (status) => status, formatDate: () => '',
    }));
    expect(notReadyTodo).toContain('等待宿主确认原任务结果，当前不能答复。');
    const notReadyDetail = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [{ ...decision, answerReady: undefined, waitState: 'waiting-user' }],
      rootHandoffId: root.id, answers: {}, decisionCapability: true, busy: false,
    }));
    expect(notReadyDetail).toContain('<p role="note">等待宿主确认原任务结果，当前不能答复。</p>');
  });

  it('keeps decision state and blocker ahead of the exact result in Todo and task detail', () => {
    const root = { id: 'root-1', goal: '推进季度报告', cardId: 'card-1', execution: { status: 'completed' } };
    const resultSummary = '已完成本地核对\n' + '复核了合成材料。'.repeat(40) + '\n原文末段';
    const longDecision = { ...decision, resultSummary, waitState: 'result-unknown', answerReady: false };
    const todoMarkup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [root], cards: [{ id: 'card-1', title: '经营分析' }], workflowDecisions: [longDecision],
      goalWorkflowDecisionCapability: true, busy: false, onViewHandoff() {},
      executionStatus: (status) => status, formatDate: () => '',
    }));
    const detailMarkup = renderToStaticMarkup(React.createElement(WorkflowDecisionCards, {
      decisions: [longDecision], rootHandoffId: root.id, answers: {}, decisionCapability: true, busy: false,
    }));
    for (const markup of [todoMarkup, detailMarkup]) {
      const preview = markup.indexOf('当前结果：');
      expect(preview).toBeGreaterThan(markup.indexOf('本轮结果未知，请先核对原任务结果。'));
      expect(preview).toBeGreaterThan(markup.indexOf('阻塞问题：等待确认外部来源是否纳入'));
      expect(markup.split(resultSummary)).toHaveLength(2);
    }
    expect(todoMarkup).toMatch(/<details class="todo-decision-evidence"><summary>查看判断依据<\/summary>[\s\S]+?<p>当前结果：已完成本地核对/u);
    expect(detailMarkup).toMatch(/<small[^>]*>当前结果：已完成本地核对[^<]+…<\/small>/u);
    expect(detailMarkup).toContain('<summary>查看完整结果</summary>');
  });
});
