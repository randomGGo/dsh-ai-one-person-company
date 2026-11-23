import React, { useEffect, useRef, useState } from 'react';
import { nativeObservedOutputRate } from '../shared/task-telemetry.mjs';

const TASK_STATUS_LABELS = {
  pending: '待启动',
  queued: '排队中',
  queued_paused: '暂停排队',
  starting: '启动中',
  running: '运行中',
  interrupted: '已中断',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  unknown: '未知',
};
const SOURCE_TIME_LABELS = {
  createdAt: '创建', queuedAt: '排队', startedAt: '开始', completedAt: '结束',
  requestStartedAt: '请求开始', firstVisibleAt: '首次可见回复',
};

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function observedRateLabel(rate) {
  if (!rate) return '未知（无有效计时记录）';
  const value = Number(rate.tokensPerSecond.toFixed(2)).toString();
  const coverage = `${rate.timedAttemptCount}/${rate.attemptCount} 次已记录请求`;
  return `${value} token/s（${rate.status === 'partial' ? '部分计时 ' : '已计时 '}${coverage}；含响应等待与消费延迟）`;
}

function durationLabel(value) {
  if (!validCount(value)) return '未知';
  if (value < 60_000) return `${Math.floor(value / 1000)} 秒`;
  if (value < 3_600_000) return `${Math.floor(value / 60_000)} 分钟`;
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor(value % 3_600_000 / 60_000);
  return minutes ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
}

function usageView(usage) {
  if (!usage || typeof usage !== 'object') return { label: '未知（没有可用记录）', detail: null };
  if (usage.source === 'dsh-native-llm-stream'
    && usage.scope === 'current-execution-recorded-native-dispatches'
    && ['partial', 'complete'].includes(usage.status)
    && validCount(usage.attemptCount) && validCount(usage.knownAttemptCount)
    && usage.knownAttemptCount > 0 && usage.knownAttemptCount <= usage.attemptCount
    && (usage.status !== 'complete' || usage.knownAttemptCount === usage.attemptCount)
    && (usage.totalTokens === undefined || validCount(usage.totalTokens))
    && validCount(usage.inputTokens) && validCount(usage.outputTokens)) {
    const observedRate = nativeObservedOutputRate({
      version: 1,
      source: usage.source,
      scope: usage.scope,
      status: usage.status,
      attemptCount: usage.attemptCount,
      knownAttemptCount: usage.knownAttemptCount,
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
      },
      outputRate: usage.outputRate,
    });
    const label = usage.status === 'partial'
      ? `部分记录（已知 ${usage.knownAttemptCount}/${usage.attemptCount} 次）`
      : '已记录请求均有回执';
    const total = validCount(usage.totalTokens) ? ` · 总计 ${usage.totalTokens}` : ' · 总计未知';
    return { label, detail: `输入 ${usage.inputTokens} · 输出 ${usage.outputTokens}${total}`,
      observedRate: observedRateLabel(observedRate) };
  }
  if (usage.source === 'openai-compatible-local'
    && validCount(usage.inputTokens) && validCount(usage.outputTokens) && validCount(usage.totalTokens)) {
    return { label: '本机记录', detail: `输入 ${usage.inputTokens} · 输出 ${usage.outputTokens} · 总计 ${usage.totalTokens}`,
      observedRate: observedRateLabel(null) };
  }
  return { label: '未知（记录格式不受支持）', detail: null, observedRate: observedRateLabel(null) };
}

function isPreviewPayload(value) {
  return value?.mode === 'local-preview-only'
    && value.snapshot?.schemaVersion === 1
    && typeof value.snapshot.asOf === 'string'
    && value.snapshot.asOfBasis === 'host-workspace-read'
    && Array.isArray(value.snapshot.tasks)
    && value.coverage?.limit === 100
    && typeof value.coverage.hasMore === 'boolean';
}

export function MobileSharingPreviewSummary({ snapshot, coverage }) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks.slice(0, 100) : [];
  const knownCoverage = coverage?.limit === 100 && typeof coverage.hasMore === 'boolean';
  return <div className="mobile-sharing-preview-content">
    <p className="note">此快照记录本次读取时的任务状态。</p>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 8 }}>
      <p className="note">本机读取时间：<b>{snapshot.asOf}</b></p>
      <p className="note">覆盖范围：{knownCoverage
        ? coverage.hasMore ? `最多 ${coverage.limit} 项，后续还有未展示内容` : `最多 ${coverage.limit} 项，当前范围完整`
        : '未知'}</p>
    </div>
    {tasks.length ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 250px), 1fr))', gap: 10 }}>
      {tasks.map((task, index) => {
        const usage = usageView(task?.usage);
        const status = TASK_STATUS_LABELS[task?.status] ?? '未知';
        return <article className="agent-summary-card" key={index}>
          <div style={{ display: 'grid', gap: 4 }}><b>{task?.agentName || 'Agent 名称未知'}</b><span>{task?.cardTitle || '卡片名称未知'}</span></div>
          <p><b>状态</b>：{status} · <b>耗时</b>：{durationLabel(task?.elapsedMilliseconds)}</p>
          <p><b>Token</b>：{usage.label}{usage.detail && <><br />{usage.detail}</>}</p>
          <p><b>观测平均输出速率</b>：{usage.observedRate}。纯生成速度未测。</p>
          <details><summary>任务时间</summary><dl>
            {Object.entries(SOURCE_TIME_LABELS).map(([key, label]) => {
              const value = task?.sourceTimes?.[key];
              const valid = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
              return <div key={key}><dt>{label}</dt><dd>{valid ? value : '未知'}</dd></div>;
            })}
          </dl></details>
        </article>;
      })}
    </div> : <p className="note">本次快照没有可展示的任务记录。</p>}
  </div>;
}

export function MobileSharingPreview({ adapter }) {
  const [result, setResult] = useState(null);
  const [failure, setFailure] = useState(null);
  const [loadingOperation, setLoadingOperation] = useState(null);
  const operationRef = useRef(0);
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;

  useEffect(() => () => { operationRef.current += 1; }, [adapter]);

  const available = typeof adapter?.getMobileSharingPreview === 'function';
  const currentResult = result?.adapter === adapter && result.operationId === operationRef.current ? result.value : null;
  const currentFailure = failure?.adapter === adapter && failure.operationId === operationRef.current;
  const loading = loadingOperation?.adapter === adapter && loadingOperation.operationId === operationRef.current;

  const preview = async () => {
    if (!available || loading) return;
    const requestAdapter = adapter;
    const operationId = ++operationRef.current;
    setResult(null);
    setFailure(null);
    setLoadingOperation({ adapter: requestAdapter, operationId });
    try {
      const value = await requestAdapter.getMobileSharingPreview();
      if (operationRef.current !== operationId || adapterRef.current !== requestAdapter) return;
      if (!isPreviewPayload(value)) throw new Error('invalid-preview');
      setResult({ adapter: requestAdapter, operationId, value });
    } catch {
      if (operationRef.current === operationId && adapterRef.current === requestAdapter) setFailure({ adapter: requestAdapter, operationId });
    } finally {
      if (operationRef.current === operationId && adapterRef.current === requestAdapter) setLoadingOperation(null);
    }
  };

  return <section className="mobile-sharing-preview" aria-label="本机任务快照">
    <div className="workspace-page-heading">
      <h2>任务快照</h2>
      <p>查看任务状态、耗时和已记录用量。</p>
    </div>
    {!available
      ? <p className="note">当前 Host 未提供本机预览能力，无法读取任务快照；其他设置仍可使用。请在支持此功能的 DSH 宿主中查看。</p>
      : <>
        <button className="button button-primary" type="button" disabled={loading} onClick={preview}>
          {loading ? '正在读取本机快照…' : '读取本机快照'}
        </button>
        <p className="note">只在点击后读取一次，不自动刷新。</p>
        <p className="note" role="status">{loading ? '正在读取本机任务记录。' : currentResult ? '本机任务快照已读取。' : ''}</p>
        {currentFailure && <p className="note" role="alert">本次读取失败或返回格式不受支持，未展示数据。可再次点击“读取本机快照”重试。</p>}
        {currentResult && <MobileSharingPreviewSummary snapshot={currentResult.snapshot} coverage={currentResult.coverage} />}
      </>}
  </section>;
}
