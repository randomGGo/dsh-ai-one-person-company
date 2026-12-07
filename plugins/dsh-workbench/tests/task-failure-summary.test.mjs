import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskFailureSummary } from '../src/client/TaskFailureSummary.jsx';
import { diagnosticEnvironment, failureDiagnostic } from '../src/client/SupportDiagnostic.jsx';
import { summarizeTaskFailure, taskFailureEventContext } from '../src/client/task-failure-summary.mjs';

describe('task failure summaries only use recorded evidence', () => {
  it('does not fabricate a failed step or confirmed progress', () => {
    expect(summarizeTaskFailure({ status: 'failed', error: '模型、会话、结果', requestId: 'r', promptIntentAt: '2026-11-23T01:00:00Z' }))
      .toMatchObject({ status: 'failed', category: 'unknown', step: null, lastConfirmed: null,
        nextAction: expect.stringContaining('原任务') });
    expect(summarizeTaskFailure({ status: 'interrupted', diagnostic: { reasonKind: 'error' } }))
      .toMatchObject({ status: 'interrupted', category: 'interrupted', step: null, lastConfirmed: null,
        nextAction: expect.stringContaining('不会自动重试'), recoveryCondition: expect.stringContaining('冷重开记录本身') });
  });
  it('distinguishes rate limiting from a terminal round followed by result failure', () => {
    expect(summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT' } }).step)
      .toBe('模型请求（触发频率限制）');
    const summary = summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'completed' } });
    expect(summary.step).toBe('结果校验或写回');
    expect(summary.lastConfirmed).toContain('尚不能确认任务完成');
    expect(summary.nextAction).toContain('不会自动重试');
    expect(summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'completed', code: 'RATE_LIMIT' } }).step).toBeNull();
  });
  it('uses only current session/request output evidence, and never mistakes it for completed results', () => {
    const execution = { status: 'interrupted', sessionId: 'current', requestId: 'r',
      telemetry: { sessionId: 'old', requestId: 'r', firstVisibleAt: '2026-11-23T01:00:00Z' } };
    expect(summarizeTaskFailure(execution).lastConfirmed).toBe('已记录关联会话，后续步骤未确认');
    execution.telemetry.sessionId = 'current';
    expect(summarizeTaskFailure(execution).lastConfirmed).toBe('已记录本次请求的可见输出，结果未确认');
  });
  it('explains recorded model permission denials without inferring a denied request from raw text', () => {
    const codes = ['native-text-model-request-not-authorized', 'native-text-model-route-not-authorized'];
    for (const internalNativeError of codes) {
      const summary = summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'error', internalNativeError } });
      expect(summary.step).toBe('模型权限检查未通过');
      expect(summary.nextAction).toContain('当前授权');
      expect(summarizeTaskFailure({ status: 'failed', error: internalNativeError }).step).toBeNull();
    }
  });
  it('surfaces only code-backed recovery conditions and tells users to stay on the original task', () => {
    const limited = summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT' } });
    expect(limited).toMatchObject({ category: 'rate-limit', step: '模型请求（触发频率限制）' });
    expect(limited.recoveryCondition).toContain('等待频率限制解除');
    expect(limited.nextAction).toContain('原任务');

    const terminal = summarizeTaskFailure({ status: 'failed', error: 'execution-output-invalid', diagnostic: { reasonKind: 'completed' } });
    expect(terminal).toMatchObject({ category: 'result-format', step: '执行结果格式校验' });
    expect(terminal.recoveryCondition).toContain('结构化格式提示');
    expect(terminal.nextAction).toContain('不会自动重试');
    expect(summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'completed', code: 'RESULT_FORMAT_INVALID' } })).toEqual(terminal);
    expect(summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'completed', code: 'RESULT_TEXT_MISSING' } }))
      .toMatchObject({ category: 'result-missing', step: '未收到任务结果正文',
        recoveryCondition: expect.stringContaining('关联 DSH 会话') });
    expect(summarizeTaskFailure({ status: 'failed', error: 'native-text-model-route-not-authorized' }).category).toBe('unknown');
  });
  it('explains the specific content rejection from the recorded completion diagnostic', () => {
    const execution = { status: 'failed', diagnostic: { reasonKind: 'completed', code: 'RESULT_INTERNAL_EXECUTION_APPENDIX' } };
    expect(summarizeTaskFailure(execution)).toMatchObject({
      category: 'result-format', step: '交付包含内部执行说明',
      recoveryCondition: expect.stringContaining('从原任务返工'),
    });
  });
  it('renders no failure summary for completed, running or unavailable execution data', () => {
    for (const status of ['completed', 'running', 'queued', undefined]) {
      expect(summarizeTaskFailure({ status })).toBeNull();
    }
    expect(renderToStaticMarkup(React.createElement(TaskFailureSummary, { handoff: { execution: { status: 'completed' } } }))).toBe('');
  });
  it('shows a concise summary while retaining raw error, code and retries in the disclosure', () => {
    const handoff = { execution: { status: 'failed', error: '<example>', diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT', retry: 0, maxRetries: 5 } } };
    const markup = renderToStaticMarkup(React.createElement(TaskFailureSummary, { handoff }));
    expect(markup).toContain('模型请求（触发频率限制）');
    expect(markup).toContain('当前可做： </b>先在原任务中核对已有结果与续作条件；不会自动重试或创建新任务');
    expect(markup).toContain('没有可确认的步骤记录');
    expect(markup).toContain('已有成果');
    expect(markup).toContain('不能据此判断没有成果');
    expect(markup).toContain('不要新建重复交办');
    expect(markup).toContain('<details><summary>查看故障技术记录</summary>');
    expect(markup).toContain('&lt;example&gt;');
    expect(markup).toContain('<code>RATE_LIMIT</code>');
    expect(markup).toContain('0/5');
  });
  it('puts the same-task continuation check first when that existing route is available', () => {
    const markup = renderToStaticMarkup(React.createElement(TaskFailureSummary, {
      handoff: { id: 'same-task', execution: { status: 'interrupted', result: { summary: 'saved output' } } },
      continuationAvailable: true, onOpenContinuation: () => true,
    }));
    expect(markup).toContain('检查原任务续作条件');
    expect(markup).toContain('任务记录中有成果，可在本任务的成果区核对。');
    expect(markup).toContain('不会自动重试或创建新任务');
  });
  it('exports only the bounded task fields and identifies a historical record without an invented time', () => {
    const diagnostic = failureDiagnostic({ status: 'failed', completedAt: '2026-11-23T01:00:00Z',
      diagnostic: { code: 'RATE_LIMIT' }, sessionId: 'private-session', error: 'private-error' }, false);
    expect(diagnostic).toEqual({ status: 'failed', recordedAt: '2026-11-23T01:00:00.000Z',
      category: 'rate-limit', entry: '待办 → 当前任务详情 → 故障记录' });
    const execution = { status: 'interrupted', error: 'private-error', diagnostic: { code: 'private-code' } };
    expect(failureDiagnostic(execution, true)).toEqual({ status: 'interrupted', recordedAt: null, category: null,
      entry: '原卡片已删除 → 历史交办 → 执行问题摘要' });
    const markup = renderToStaticMarkup(React.createElement(TaskFailureSummary, { handoff: { id: 'task', execution },
      supportEnvironment: diagnosticEnvironment({}, true), archived: true }));
    expect(markup).toContain('预览任务诊断');
    expect(markup.match(/<textarea[^>]*>[\s\S]*?<\/textarea>/)?.[0]).not.toMatch(/private-error|private-code/);
  });
});


describe('same-run failure event context', () => {
  it('sorts only recorded points and caps adjacent context around the issue', () => {
    const at = n => `2026-11-23T01:00:0${n}.000Z`;
    const execution = { status: 'failed', sessionId: 's', requestId: 'r', startedAt: at(0),
      promptIntentAt: at(1), completedAt: at(3),
      telemetry: { sessionId: 's', requestId: 'r', requestStartedAt: at(2), firstVisibleAt: at(4) } };
    const context = taskFailureEventContext(execution);
    expect(context.events.map(event => [event.id, event.phase])).toEqual([
      ['start', 'before'], ['intent', 'before'], ['request', 'before'], ['issue', 'issue'], ['output', 'after'],
    ]);
    expect(context.nearby.map(event => event.id)).toEqual(['intent', 'request', 'issue', 'output']);
    expect(context.hasAfter).toBe(true);
    expect(context.events.find(event => event.id === 'intent').label).toContain('不是已发送');
  });
  it('keeps missing, tied and stale evidence explicit', () => {
    const at = '2026-11-23T01:00:00Z';
    expect(taskFailureEventContext({ status: 'completed', completedAt: at })).toBeNull();
    expect(taskFailureEventContext({ status: 'interrupted', startedAt: 'not a date' }).events).toEqual([]);
    const unknown = taskFailureEventContext({ status: 'failed', startedAt: at, sessionId: 'current', requestId: 'r',
      telemetry: { sessionId: 'old', requestId: 'r', requestStartedAt: at } });
    expect(unknown.anchored).toBe(false);
    expect(unknown.events.map(event => [event.id, event.phase])).toEqual([['start', 'unknown']]);
    const tied = taskFailureEventContext({ status: 'interrupted', startedAt: at, completedAt: at });
    expect(tied.events.map(event => event.phase)).toEqual(['same', 'issue']);
    expect(tied.hasAfter).toBe(false);
  });
  it('opens the full available list without dropping original error evidence', () => {
    const handoff = { execution: { status: 'interrupted', error: '合成错误', startedAt: '2026-11-23T01:00:00Z' } };
    const markup = renderToStaticMarkup(React.createElement(TaskFailureSummary, { handoff }));
    expect(markup).toContain('问题时间未记录，无法判断前后');
    expect(markup).toContain('<summary>查看全部已记录事件（1 条）</summary>');
    expect(markup).toContain('<time dateTime="2026-11-23T01:00:00.000Z">');
    expect(markup).toContain('合成错误');
    expect(markup).not.toContain('overflow');
  });
});
