import React, { useState } from 'react';

const occurrenceLabel = (status) => ({ queued: '已排队', blocked: '已阻止', outcome_unknown: '结果未知',
  running: '正在运行', completed: '已完成', cancelled: '已取消', reserved: '已登记' }[status] ?? '状态未知');
const EMPTY_HANDOFFS = [];

export function CeoControlledRecoveryActions({ adapter, occurrences, handoffs = EMPTY_HANDOFFS, busy = false, canResume = true, onUpdated }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  const run = async (action) => {
    setWorking(true);
    setError('');
    try {
      await action();
      await onUpdated?.();
    } catch (reason) {
      setError(reason?.message || '操作未完成，请刷新状态后检查');
    } finally { setWorking(false); }
  };

  const rows = occurrences.filter((item) => ['queued', 'blocked', 'outcome_unknown'].includes(item.status));
  if (!rows.length && !error) return null;

  return <section className="ceo-controlled-recovery wb-ui-surface" aria-label="受控巡查待核对事项">
    <h3>受控巡查任务核对</h3>
    {error && <p role="alert">{error}</p>}
    {rows.map((item) => {
      const handoff = handoffs.find((candidate) => candidate.id === item.handoffId);
      const execution = handoff?.execution;
      const pendingUnstarted = item.status === 'queued' && ['pending','queued','queued_paused'].includes(execution?.status)
        && !execution.sessionId && !execution.requestId && !execution.promptIntentAt;
      const knownBlockedUnstarted = item.status === 'blocked' && item.reason === 'ceo-controlled-resume-known-not-started'
        && ['pending','queued','queued_paused'].includes(execution?.status) && !execution.sessionId && !execution.requestId && !execution.promptIntentAt;
      const knownPreflightBlocked = item.status === 'blocked' && !item.handoffId;
      const summary = item.status === 'queued' ? pendingUnstarted ? '任务已排队，尚无运行会话。可继续启动或取消。'
        : '巡查已登记，请以原任务实际状态为准。'
        : item.status === 'outcome_unknown' ? '结果未知。请核对原任务会话结果，系统不会自动重发。'
          : knownBlockedUnstarted ? '已确认上次未启动，可取消此任务。'
            : knownPreflightBlocked ? '任务未创建，前置条件未满足。可关闭这条阻止记录。'
              : '任务已阻止。请核对当前授权、范围和原任务状态。';
      return <article key={item.occurrenceId} className="ceo-controlled-recovery__item">
        <p><strong>{item.projectName}</strong> · {occurrenceLabel(item.status)}</p>
        <p>{summary}</p>
        {handoff?.goal && <p>{handoff.goal}</p>}
        {item.reason && <details><summary>技术详情</summary><code style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.reason}</code></details>}
        {(pendingUnstarted || knownBlockedUnstarted) && <div className="button-row">
          {pendingUnstarted && <button type="button" className="button button-primary" disabled={busy || working || !canResume}
            onClick={() => run(() => adapter.resumeCeoControlledPendingOccurrence({ occurrenceId: item.occurrenceId }))}>继续启动已排队任务</button>}
          <button type="button" className="button" disabled={busy || working}
            onClick={() => run(() => adapter.closeCeoControlledUnstartedOccurrence({ occurrenceId: item.occurrenceId }))}>取消未启动任务</button>
        </div>}
        {knownPreflightBlocked && <button type="button" className="button" disabled={busy || working}
          onClick={() => run(() => adapter.closeCeoControlledBlockedOccurrence({ occurrenceId: item.occurrenceId }))}>关闭未创建任务的阻止记录</button>}
        {item.status === 'outcome_unknown' && <p role="note">只有核实原任务的结果后，才能决定后续操作；新巡查不会解除此状态。</p>}
        {item.status === 'blocked' && !knownBlockedUnstarted && !knownPreflightBlocked
          && <p role="note">当前状态需要人工核对原任务结果；不能自动重新启动。</p>}
      </article>;
    })}
  </section>;
}
