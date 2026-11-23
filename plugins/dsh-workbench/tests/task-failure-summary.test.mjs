import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskFailureSummary } from '../src/client/TaskFailureSummary.jsx';
import { summarizeTaskFailure } from '../src/client/task-failure-summary.mjs';

describe('task failure summaries only use recorded evidence', () => {
  it('does not fabricate a failed step or confirmed progress', () => {
    expect(summarizeTaskFailure({ status: 'failed', error: '模型、会话、结果', requestId: 'r', promptIntentAt: '2026-11-23T01:00:00Z' }))
      .toEqual({ status: 'failed', step: null, lastConfirmed: null });
    expect(summarizeTaskFailure({ status: 'interrupted', diagnostic: { reasonKind: 'error' } }))
      .toEqual({ status: 'interrupted', step: null, lastConfirmed: null });
  });
  it('distinguishes rate limiting from a terminal round followed by result failure', () => {
    expect(summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT' } }).step)
      .toBe('模型请求（触发频率限制）');
    const summary = summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'completed' } });
    expect(summary.step).toBe('结果校验或写回');
    expect(summary.lastConfirmed).toContain('尚不能确认任务完成');
    expect(summarizeTaskFailure({ status: 'failed', diagnostic: { reasonKind: 'completed', code: 'RATE_LIMIT' } }).step).toBeNull();
  });
  it('uses only current session/request output evidence, and never mistakes it for completed results', () => {
    const execution = { status: 'interrupted', sessionId: 'current', requestId: 'r',
      telemetry: { sessionId: 'old', requestId: 'r', firstVisibleAt: '2026-11-23T01:00:00Z' } };
    expect(summarizeTaskFailure(execution).lastConfirmed).toBe('已记录关联会话，后续步骤未确认');
    execution.telemetry.sessionId = 'current';
    expect(summarizeTaskFailure(execution).lastConfirmed).toBe('已记录本次请求的可见输出，结果未确认');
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
    expect(markup).toContain('没有可确认的步骤记录');
    expect(markup).toContain('<details><summary>查看故障技术记录</summary>');
    expect(markup).toContain('&lt;example&gt;');
    expect(markup).toContain('<code>RATE_LIMIT</code>');
    expect(markup).toContain('0/5');
  });
});
