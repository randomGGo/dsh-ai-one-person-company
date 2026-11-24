import React, { useEffect, useRef, useState } from 'react';
import { formatLocalDateTime } from '../shared/local-dates.mjs';
import { nativeObservedOutputRate } from '../shared/task-telemetry.mjs';
import { readWithDeadline } from './workspace-read.mjs';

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
  if (!usage || typeof usage !== 'object') return { label: '未知（没有可用记录）', observedRate: observedRateLabel(null) };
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
      totalTokens: usage.totalTokens, partial: usage.status === 'partial',
      observedRate: observedRateLabel(observedRate) };
  }
  if (usage.source === 'openai-compatible-local'
    && validCount(usage.inputTokens) && validCount(usage.outputTokens) && validCount(usage.totalTokens)) {
    return { label: '本机记录', detail: `输入 ${usage.inputTokens} · 输出 ${usage.outputTokens} · 总计 ${usage.totalTokens}`, totalTokens: usage.totalTokens,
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

function SnapshotTime({ value }) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) return '未知';
  return <time dateTime={value}>{formatLocalDateTime(value)}</time>;
}

export function MobileSharingPreviewSummary({ snapshot, coverage }) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const search = useRef(null);
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks.slice(0, 100) : [];
  const knownCoverage = coverage?.limit === 100 && typeof coverage.hasMore === 'boolean';
  const needle = query.trim().toLocaleLowerCase();
  const filtering = Boolean(needle || status);
  const rows = tasks.flatMap((task, index) => {
    const state = Object.hasOwn(TASK_STATUS_LABELS, task?.status) ? task.status : 'unknown';
    const cardTitle = typeof task?.cardTitle === 'string' && task.cardTitle || '卡片名称未知';
    const agentName = typeof task?.agentName === 'string' && task.agentName || 'Agent 名称未知';
    if ((status && status !== state) || (needle && ![cardTitle, agentName].some(name => name.toLocaleLowerCase().includes(needle)))) return [];
    return [{ task, index, state, cardTitle, agentName }];
  });
  return <div className="mobile-sharing-preview-content">
    <div className="snapshot-read-info">
      <p className="note">本机读取时间：<SnapshotTime value={snapshot?.asOf} /></p>
      <p className="note">覆盖范围：{knownCoverage
        ? coverage.hasMore ? `本次已读取 ${tasks.length} 项，后续还有未展示内容` : `本次已读取 ${tasks.length} 项`
        : '未知'}</p>
    </div>
    {tasks.length > 0 && <>
      <div className="snapshot-filters">
        <label>搜索快照任务<input ref={search} type="search" value={query} maxLength={120}
          placeholder="卡片名称或 Agent" onChange={event => setQuery(event.target.value)} /></label>
        <label>筛选任务状态<select aria-label="筛选任务状态" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="">全部状态</option>
          {Object.entries(TASK_STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {filtering && <button className="button" type="button" onClick={() => {
          setQuery(''); setStatus(''); search.current?.focus();
        }}>清除筛选</button>}
      </div>
      <p className="note" role="status">{filtering ? `匹配 ${rows.length} 项。 ` : ''}只在本次读取的 {tasks.length} 项任务中查找。</p>
    </>}
    {tasks.length ? <ul className="snapshot-task-list" aria-label="快照任务">
      {rows.map(({ task, index, state, cardTitle, agentName }) => {
        const usage = usageView(task?.usage);
        const total = validCount(usage.totalTokens) ? usage.totalTokens.toLocaleString() : '未知';
        return <li className="snapshot-task" key={`${snapshot?.asOf}-${index}`}>
          <div className="snapshot-task-overview">
            <div><h3>{cardTitle}</h3><p>{agentName}</p></div>
            <dl className="snapshot-task-metrics">
              <div><dt>状态</dt><dd>{TASK_STATUS_LABELS[state]}</dd></div>
              <div><dt>耗时</dt><dd>{durationLabel(task?.elapsedMilliseconds)}</dd></div>
              <div><dt>Token</dt><dd>{total}{usage.partial && '（部分）'}</dd></div>
            </dl>
          </div>
          <details>
            <summary aria-label={`用量与时间：${cardTitle} · ${agentName}`}>用量与时间</summary>
            <p className="note"><b>Token</b>：{usage.label}{usage.detail && <><br />{usage.detail}</>}</p>
            <p className="note">观测平均输出速率：{usage.observedRate}。纯生成速度未测。</p>
            <dl className="snapshot-task-times">
              {Object.entries(SOURCE_TIME_LABELS).map(([key, label]) => <div key={key}>
                <dt>{label}</dt><dd><SnapshotTime value={task?.sourceTimes?.[key]} /></dd>
              </div>)}
            </dl>
          </details>
        </li>;
      })}
    </ul> : <p className="note">本次快照没有可展示的任务记录。</p>}
    {tasks.length > 0 && rows.length === 0 && <p className="note">本次快照没有匹配的任务。</p>}
  </div>;
}

export function MobileSharingPreview({ adapter }) {
  const [readState, setReadState] = useState(null);
  const request = useRef(null);

  useEffect(() => {
    setReadState(null);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [adapter]);

  const available = typeof adapter?.getMobileSharingPreview === 'function';
  const current = readState?.adapter === adapter ? readState : null;
  const result = current?.value;
  const loading = current?.status === 'loading';

  const preview = async () => {
    if (!available || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setReadState({ adapter, status: 'loading', value: result });
    try {
      const value = await readWithDeadline(() => adapter.getMobileSharingPreview(), controller);
      if (!isPreviewPayload(value)) throw new Error('invalid-preview');
      if (request.current === controller) setReadState({ adapter, status: 'loaded', value });
    } catch (error) {
      if (request.current === controller) setReadState({ adapter, status: 'failed', value: result,
        message: error?.name === 'TimeoutError' ? '本机任务快照读取超时。' : '本次读取失败或返回格式不受支持。' });
    } finally {
      if (request.current === controller) request.current = null;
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
        <button className="button button-primary" type="button" aria-disabled={loading} onClick={preview}>
          {result ? '重新读取本机快照' : '读取本机快照'}
        </button>
        <p className="note">只在点击后读取一次，不自动刷新。</p>
        <p className="note" role="status">{loading ? '正在读取本机任务记录。' : current?.status === 'loaded' ? '本机任务快照已读取。' : ''}</p>
        {current?.status === 'failed' && <p className="note" role="alert">{current.message}{result && '以下为上次读取的快照。'}可通过上方按钮重试。</p>}
        {result && <MobileSharingPreviewSummary snapshot={result.snapshot} coverage={result.coverage} />}
      </>}
  </section>;
}
