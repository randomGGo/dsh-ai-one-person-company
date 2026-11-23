import React from 'react';
import { failedExecutionDetails } from './actions.mjs';
import { summarizeTaskFailure } from './task-failure-summary.mjs';

export function TaskFailureSummary({ handoff }) {
  const summary = summarizeTaskFailure(handoff?.execution);
  if (!summary) return null;
  const failure = failedExecutionDetails(handoff);
  return <section className="execution-error" aria-label="执行问题摘要">
    <h4>{summary.status === 'failed' ? '执行失败' : '执行中断'}</h4>
    <p><b>{summary.status === 'failed' ? '失败环节：' : '中断环节：'}</b>{summary.step ?? '记录未明确指出'}</p>
    <p><b>最后确认： </b>{summary.lastConfirmed ?? '没有可确认的步骤记录'}</p>
    {failure && (failure.error || failure.reason || failure.code || failure.retries) && <details>
      <summary>查看故障技术记录</summary>
      {failure.error && <p>原始说明：{failure.error}</p>}
      {failure.reason && <p>原因：{failure.reason}</p>}
      {failure.code && <p>错误代码：<code>{failure.code}</code></p>}
      {failure.retries && <p>模型请求重试：{failure.retries}</p>}
    </details>}
    <small>{summary.status === 'failed' ? '工作台未自动重试。' : '可只读刷新执行状态。'}</small>
  </section>;
}
