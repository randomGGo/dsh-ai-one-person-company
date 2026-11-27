import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskFailureSummary } from '../src/client/TaskFailureSummary.jsx';
import { diagnosticEnvironment, failureDiagnostic } from '../src/client/SupportDiagnostic.jsx';
import { summarizeTaskFailure, taskFailureEventContext } from '../src/client/task-failure-summary.mjs';

describe('task failure summaries only use recorded evidence', () => {
  it('does not fabricate a failed step or confirmed progress', () => {
    expect(summarizeTaskFailure({ status: 'failed', error: '模型、会话、结果', requestId: 'r', promptIntentAt: '2026-11-23T01:00:00Z' }))
      .toEqual({ status: 'failed', step: null, lastConfirmed: null, nextAction: '查看失败原因和已保存结果；不会自动重试' });
    expect(summarizeTaskFailure({ status: 'interrupted', diagnostic: { reasonKind: 'error' } }))
      .toEqual({ status: 'interrupted', step: null, lastConfirmed: null, nextAction: '只读核对原会话及已保存结果后，再决定是否续作' });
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
      expect(summary.nextAction).toBe('打开「查看故障记录」，检查能否重新启动。');
      expect(summarizeTaskFailure({ status: 'failed', error: internalNativeError }).step).toBeNull();
    }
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
    expect(markup).toContain('下一步： </b>查看失败原因和已保存结果；不会自动重试');
    expect(markup).toContain('没有可确认的步骤记录');
    expect(markup).toContain('<details><summary>查看故障技术记录</summary>');
    expect(markup).toContain('&lt;example&gt;');
    expect(markup).toContain('<code>RATE_LIMIT</code>');
    expect(markup).toContain('0/5');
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
