import React from 'react';
import { failedExecutionDetails } from './actions.mjs';
import { summarizeTaskFailure, taskFailureEventContext } from './task-failure-summary.mjs';
import { failureDiagnostic, SupportDiagnostic } from './SupportDiagnostic.jsx';

const eventTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const eventPhase = { before: '之前', same: '同一时间', issue: '故障记录', after: '之后', unknown: '相对顺序未知' };

function FailureEventList({ events }) {
  return <ol className="failure-event-list">
    {events.map(event => <li key={event.id}>
      <time dateTime={event.at}>{eventTime.format(event.moment)}</time>{' · '}{eventPhase[event.phase]} · {event.label}
    </li>)}
  </ol>;
}

function FailureEventContext({ execution }) {
  const context = taskFailureEventContext(execution);
  if (!context) return null;
  return <section className="failure-event-context" aria-label="问题前后记录">
    <h5>问题前后记录</h5>
    {!context.anchored && <p>问题时间未记录，无法判断前后。</p>}
    {context.nearby.length > 0
      ? <FailureEventList events={context.nearby} />
      : <p>这次执行没有可显示的时间记录。</p>}
    {context.anchored && !context.hasAfter && <p>没有可显示的问题后记录。</p>}
    {context.events.length > 0 && <details>
      <summary>查看全部已记录事件（{context.events.length} 条）</summary>
      <p>按工作台记录时间排列。不包含完整会话日志，也不表示因果关系。</p>
      <FailureEventList events={context.events} />
    </details>}
  </section>;
}

export function TaskFailureSummary({ handoff, showGuidance = true, supportEnvironment, archived = false,
  onReturnToOverview, continuationAvailable = false, onOpenContinuation }) {
  const summary = summarizeTaskFailure(handoff?.execution);
  if (!summary) return null;
  const failure = failedExecutionDetails(handoff);
  return <section id={`task-diagnostic-failure-${handoff.id}`} tabIndex={-1} className="execution-error" aria-label="执行问题摘要">
    <div className={onReturnToOverview ? 'task-evidence-heading' : undefined}>
      <h4>{showGuidance ? (summary.status === 'failed' ? '执行失败' : '执行中断') : '故障记录'}</h4>
      {onReturnToOverview && <button className="button" type="button" aria-label="从故障记录回到任务概况" onClick={onReturnToOverview}>回到任务概况</button>}
    </div>
    <p><b>{summary.status === 'failed' ? '失败环节：' : '中断环节：'}</b>{summary.step ?? '记录未明确指出'}</p>
    {showGuidance && <>
      <p><b>最后确认： </b>{summary.lastConfirmed ?? '没有可确认的步骤记录'}</p>
      <p><b>当前可做： </b>{summary.nextAction}</p>
      <p><b>恢复条件： </b>{summary.recoveryCondition}</p>
      <p><b>已有成果： </b>{handoff.execution?.result != null
        ? '任务记录中有成果，可在本任务的成果区核对。'
        : '任务记录未登记成果；请先检查原会话，不能据此判断没有成果。'}</p>
      {continuationAvailable && typeof onOpenContinuation === 'function'
        ? <button className="button button-primary" type="button" onClick={() => onOpenContinuation?.()}>检查原任务续作条件</button>
        : <p>当前没有可用的续作入口。请先核对本任务的故障记录、成果和会话凭证；不要新建重复交办。</p>}
    </>}
    <FailureEventContext execution={handoff.execution} />
    {supportEnvironment && <SupportDiagnostic key={handoff.id} payload={{ ...supportEnvironment, taskFailure: failureDiagnostic(handoff.execution, archived) }}
      label="预览任务诊断" filename="ai-workbench-task-diagnostic.json"
      description="诊断包含版本、平台以及已记录的故障时间和分类。预览、复制和下载均在本机完成。" />}
    {failure && (failure.error || failure.reason || failure.code || failure.retries) && <details>
      <summary>查看故障技术记录</summary>
      {failure.error && <p>原始说明：{failure.error}</p>}
      {failure.reason && <p>原因：{failure.reason}</p>}
      {failure.code && <p>错误代码：<code>{failure.code}</code></p>}
      {failure.retries && <p>模型请求重试：{failure.retries}</p>}
    </details>}
    {showGuidance && <small>{summary.status === 'failed' ? '工作台未自动重试。' : '可只读刷新执行状态。'}</small>}
  </section>;
}
