import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { elapsedMilliseconds, formatElapsed, nativeObservedOutputRate, taskQueueRequestedAt } from '../shared/task-telemetry.mjs';
import { readWithDeadline } from './workspace-read.mjs';

function duration(start, end) {
  return formatElapsed(elapsedMilliseconds(start, end));
}

function observedRateLabel(rate) {
  if (!rate) return '未知';
  const value = Number(rate.tokensPerSecond.toFixed(2)).toString();
  const coverage = `${rate.timedAttemptCount}/${rate.attemptCount} 次已记录请求`;
  return `${value} token/s（${rate.status === 'partial' ? '部分计时 ' : '已计时 '}${coverage}；含响应等待与消费延迟）`;
}

function taskTokenUsage(telemetry) {
  const native = telemetry?.nativeModelUsage;
  if (native?.version === 1 && native.source === 'dsh-native-llm-stream'
    && native.scope === 'current-execution-recorded-native-dispatches') {
    return { native, usage: ['partial', 'complete'].includes(native.status) ? native.usage : null };
  }
  return { native: null, usage: native == null ? telemetry?.tokenUsage : null };
}

function tokenCount(usage, key) {
  return Number.isSafeInteger(usage?.[key]) && usage[key] >= 0 ? usage[key].toLocaleString() : '未提供';
}

export function TaskTokenUsage({ handoff, onOpen }) {
  const { native, usage } = taskTokenUsage(handoff.execution?.telemetry);
  return <section className="handoff-box" aria-label="本任务 Token 用量">
    <p><b>Token 用量</b> · {usage
      ? `输入 ${tokenCount(usage, 'inputTokens')} · 输出 ${tokenCount(usage, 'outputTokens')} · 总计 ${tokenCount(usage, 'totalTokens')}`
      : '暂无可核对的用量'}{native?.status === 'partial' && '（部分记录）'}
      {native?.attemptCount > 0 && ` · ${native.knownAttemptCount}/${native.attemptCount} 次有回执`}</p>
    <button className="text-link" type="button" onClick={onOpen}>查看耗时与模型回执</button>
  </section>;
}

export function TaskTelemetryPanel({ handoff, onReadReceipts, formatDate }) {
  const execution = handoff?.execution ?? {};
  const telemetry = execution.telemetry;
  const requestStartedAt = telemetry?.requestStartedAt ?? null;
  const firstVisibleAt = telemetry?.firstVisibleAt ?? null;
  const isActive = ['starting', 'running'].includes(execution.status);
  const liveEnd = isActive ? new Date().toISOString() : execution.completedAt;
  const queueRequestedAt = taskQueueRequestedAt(execution);
  const queueDuration = elapsedMilliseconds(queueRequestedAt, execution.startedAt);
  const executionDuration = elapsedMilliseconds(execution.startedAt, liveEnd);
  const { native: nativeUsage, usage: tokenUsage } = taskTokenUsage(telemetry);
  const hasNativeUsage = nativeUsage !== null;
  const authorizationCoverage = hasNativeUsage ? nativeUsage.authorizationCoverage : null;
  const observedRate = hasNativeUsage ? nativeObservedOutputRate(nativeUsage) : null;
  const tokenLabel = hasNativeUsage ? nativeUsage.status === 'partial' ? '已知回执小计' : '已记录请求' : '本次执行';
  const finishLabel = execution.status === 'interrupted' ? '中断记录' : '终态';
  const finalPhase = firstVisibleAt ? `首次可见回复到${finishLabel}` : `请求到${finishLabel}（未记录可见回复）`;
  const finalPhaseDuration = elapsedMilliseconds(firstVisibleAt ?? requestStartedAt, execution.completedAt);
  const stages = [
    ['任务排队', queueDuration],
    ['启动到请求', elapsedMilliseconds(execution.startedAt, requestStartedAt)],
    ['请求到首次可见回复', elapsedMilliseconds(requestStartedAt, firstVisibleAt)],
    [finalPhase, finalPhaseDuration],
  ].filter(([, value]) => value !== null);
  const longest = execution.completedAt && stages.length > 1
    ? stages.reduce((largest, item) => item[1] > largest[1] ? item : largest) : null;
  const modelQueueTimes = hasNativeUsage && Array.isArray(nativeUsage.attempts)
    ? nativeUsage.attempts.map(attempt => attempt.modelQueueMilliseconds).filter(value => Number.isFinite(value) && value >= 0) : [];

  return <details id={`task-diagnostic-telemetry-${handoff.id}`} className="handoff-box task-telemetry" aria-label="任务耗时与 token">
    <summary>耗时与 token</summary>
    <dl>
      <div><dt>任务排队</dt><dd>{queueDuration !== null ? formatElapsed(queueDuration)
        : execution.status === 'queued' ? '等待执行' : execution.status === 'queued_paused' ? '暂停排队'
          : execution.status === 'cancelled' && !execution.startedAt ? '启动前已取消，时长未记录' : '未记录'}</dd></div>
      <div><dt>本次执行耗时</dt><dd>{formatElapsed(executionDuration)}</dd></div>
      {queueDuration !== null && <div><dt>任务总耗时（含排队）</dt><dd>{duration(queueRequestedAt, liveEnd)}</dd></div>}
      <div><dt>启动到请求</dt><dd>{duration(execution.startedAt, requestStartedAt)}</dd></div>
      <div><dt>首次可见回复</dt><dd>{firstVisibleAt
        ? duration(requestStartedAt, firstVisibleAt)
        : isActive ? '等待回复' : '未记录'}</dd></div>
      {(firstVisibleAt || finalPhaseDuration !== null) && <div><dt>{finalPhase}</dt><dd>{formatElapsed(finalPhaseDuration)}</dd></div>}
      {hasNativeUsage && <div><dt>最长模型队列等待</dt><dd>{modelQueueTimes.length
        ? `${receiptDuration(modelQueueTimes.reduce((longest, value) => Math.max(longest, value), 0))}（${modelQueueTimes.length}/${nativeUsage.attemptCount} 次有记录）` : '未记录'}</dd></div>}
      <div><dt>{tokenLabel}输入 token</dt><dd>{tokenCount(tokenUsage, 'inputTokens')}</dd></div>
      <div><dt>{tokenLabel}输出 token</dt><dd>{tokenCount(tokenUsage, 'outputTokens')}</dd></div>
      <div><dt>{tokenLabel}总 token</dt><dd>{tokenCount(tokenUsage, 'totalTokens')}</dd></div>
      {hasNativeUsage && [['cacheReadTokens', '缓存读取'], ['cacheWriteTokens', '缓存写入'], ['reasoningTokens', '推理']]
        .filter(([key]) => tokenUsage?.[key] != null)
        .map(([key, label]) => <div key={key}><dt>{tokenLabel}{label} token</dt><dd>{tokenCount(tokenUsage, key)}</dd></div>)}
      <div><dt>纯生成速度</dt><dd>未测</dd></div>
      <div><dt>观测平均输出速率</dt><dd>{observedRateLabel(observedRate)}</dd></div>
    </dl>
    {longest && <p>耗时最长的已记录阶段 · {longest[0]} · {formatElapsed(longest[1])}</p>}
    {modelQueueTimes.length > 0 && <p>模型队列等待是单次派发前的耗时，可能已包含在上方任务阶段中。</p>}
    {authorizationCoverage && <p>本次执行绑定的授权已计 {authorizationCoverage.usedRequests}/{authorizationCoverage.maxRequests} 次请求，
      该授权下有 {authorizationCoverage.recordedReceipts} 次本机回执，含同授权的其他轮次。
      {authorizationCoverage.usedRequests > authorizationCoverage.recordedReceipts
        ? ` 尚有 ${authorizationCoverage.usedRequests - authorizationCoverage.recordedReceipts} 次缺少本机回执，具体轮次待核对。` : ''}</p>}
    {hasNativeUsage && <p>DSH 已记录请求：{nativeUsage.knownAttemptCount}/{nativeUsage.attemptCount} 有有效回执；{nativeUsage.status === 'complete'
      ? '已记录请求均有回执' : nativeUsage.status === 'partial' ? '仅已知回执小计' : '用量未知'}。仅覆盖当前执行记录到的模型流请求，不含其他执行、续作或子任务；供应方内部重试与完整计费量未核定，不代表费用或用量上限。</p>}
    <p>{hasNativeUsage ? '' : tokenUsage
      ? '用量来自本地兼容接口对本次执行请求的 usage 回执；不含其他执行、续作或子任务，也不代表费用或用量上限。'
      : '当前执行来源未提供可核对的 token 用量回执。'} 观测平均输出速率含响应等待与消费延迟，不代表纯生成速度或整任务速度。首次可见按Session reader首次读到非空回复记录，不等于首token时间。</p>
    {onReadReceipts && handoff?.id && <ModelRequestReceipts key={handoff.id} handoff={handoff} read={onReadReceipts} formatDate={formatDate} />}
  </details>;
}

const receiptUsageLabel = { pending: '等待回执', reported: '有用量回执', missing: '供应方未提供用量', invalid: '用量格式无法核对',
  ambiguous: '用量片段重复，待核对', 'recording-error': '回执记录失败' };
const receiptFinishLabel = { pending: '待确认结束', completed: '已结束', error: '请求失败', aborted: '已取消', unknown: '终态未知' };
const receiptDuration = value => Number.isFinite(value) && value >= 0 && value < 1000
  ? `${Number(value.toFixed(1))} 毫秒` : formatElapsed(value);

function ModelRequestReceipts({ handoff, read, formatDate = value => value }) {
  const [page, setPage] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const loading = feedback?.status === 'loading';
  const requestRef = useRef(null);
  const listRef = useRef(null);
  const appendFocus = useRef(null);
  useEffect(() => () => {
    requestRef.current?.abort();
    requestRef.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!appendFocus.current) return;
    const { index, control } = appendFocus.current;
    appendFocus.current = null;
    const active = control.ownerDocument.activeElement;
    if (active === control || (!control.isConnected && active === control.ownerDocument.body)) {
      listRef.current?.children[index]?.focus();
    }
  }, [page]);

  const load = async (beforeSeq, control) => {
    if (requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    const older = beforeSeq !== null;
    setFeedback({ older, status: 'loading', message: older ? '正在读取更早的模型回执…' : '正在读取本机回执…' });
    try {
      const result = await readWithDeadline(() => read({ handoffId: handoff.id, beforeSeq, limit: 30 }), controller);
      if (requestRef.current !== controller) return;
      if (result?.handoffId !== handoff.id || !Array.isArray(result.items)) throw new Error('task-model-receipt-page-invalid');
      const previous = page?.items ?? [];
      if (older) appendFocus.current = { index: result.items.length ? previous.length : previous.length - 1, control };
      const items = older ? [...previous, ...result.items] : result.items;
      setPage({ ...result, items });
      setFeedback({ older, status: 'loaded', message: items.length ? `已读取 ${items.length} 条模型回执。` : '' });
    } catch (cause) {
      if (requestRef.current === controller) {
        const subject = older ? '更早的模型回执' : '模型回执';
        const failure = cause?.name === 'TimeoutError' ? '读取超时' : '读取失败';
        const action = older ? '读取更早回执' : page ? '重新读取回执' : '读取本任务回执';
        setFeedback({ older, status: 'failed',
          message: `${subject}${failure}。${page ? '已保留先前读到的记录。' : ''}可用「${action}」重试。` });
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
    }
  };
  const readFeedback = (older) => {
    const current = feedback?.older === older ? feedback : null;
    return <>
      <p role="status">{current?.status !== 'failed' ? current?.message : ''}</p>
      {current?.status === 'failed' && <p className="notice notice-error" role="alert">{current.message}</p>}
    </>;
  };
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString() : '未提供';
  return <details className="task-model-receipts" aria-label="模型请求回执">
    <summary>模型请求回执与历史</summary>
    <button className="button" type="button" aria-disabled={Boolean(loading)} onClick={(event) => { void load(null, event.currentTarget); }}>{page ? '重新读取回执' : '读取本任务回执'}</button>
    {readFeedback(false)}
    {page && !page.items.length && <p>本任务没有可读的模型回执。</p>}
    {page?.items.length > 0 && <ol ref={listRef}>{page.items.map(receipt => {
      const current = receipt.sessionId === handoff.execution?.sessionId && receipt.requestId === handoff.execution?.requestId;
      return <li key={receipt.seq} tabIndex={-1}>
        <p><b>{receipt.provider} / {receipt.model}</b> · {current ? '当前执行' : '历史执行'} · 授权内第 {receipt.modelRequest} 次请求 · {receiptFinishLabel[receipt.finish] ?? '终态未知'}</p>
        <p>{receiptUsageLabel[receipt.status] ?? '用量待核对'}{receipt.usage && ` · 输入 ${count(receipt.usage.inputTokens)} · 输出 ${count(receipt.usage.outputTokens)} · 总量 ${count(receipt.usage.totalTokens)} token`}</p>
        <p>模型队列等待 {receiptDuration(receipt.modelQueueMilliseconds)} · 请求发出到观察到结束 {receiptDuration(receipt.observedMilliseconds)}</p>
        <details><summary>请求归属与回执时间</summary>
          <p>Session <code>{receipt.sessionId}</code> · 请求 <code>{receipt.requestId}</code></p>
          <p>回执建立 {formatDate(receipt.createdAt)} · 回执结束 {receipt.finishedAt ? formatDate(receipt.finishedAt) : '未记录'}</p>
        </details>
      </li>;
    })}</ol>}
    {readFeedback(true)}
    {page?.nextBeforeSeq && <button className="button" type="button" aria-disabled={Boolean(loading)}
      onClick={(event) => { void load(page.nextBeforeSeq, event.currentTarget); }}>读取更早回执</button>}
  </details>;
}
