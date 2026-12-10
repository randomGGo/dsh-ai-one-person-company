import React, { useEffect, useRef, useState } from 'react';
import { readWithDeadline } from './workspace-read.mjs';

const STATUS_LABELS = {
  idle: '尚未检查',
  running: '正在检查',
  passed: '已检查范围未发现问题',
  issues: '发现待处理项',
  incomplete: '检查未完整完成',
  failed: '检查失败',
};

function checkedAt(value) {
  if (!value) return '暂无检查记录';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? `上次检查：${value}` : `上次检查：${date.toLocaleString()}`;
}

function errorText(error) {
  const code = typeof error === 'string' ? error : error?.message;
  if (code === 'archive-health-binding-stale') return '档案位置已变化，请重新打开该档案的体检报告。';
  if (code === 'archive-agent-unavailable') return '档案 Agent 或档案卡片暂不可用。恢复后可重试分派。';
  if (code === 'archive-health-check-running') return '已有体检正在运行，请稍后刷新报告。';
  if (code === 'archive-health-archive-busy') return '档案正在批量处理或等待恢复。完成后可重试体检。';
  return '检查未完成，请核对档案位置和读取权限后重试。';
}

export function ArchiveHealthPanel({ adapter, bindingId, disabled = false }) {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [open, setOpen] = useState(false);
  const sequence = useRef(0);
  const currentBinding = useRef(bindingId);
  currentBinding.current = bindingId;

  useEffect(() => {
    sequence.current += 1;
    setState(null);
    setBusy(false);
    setFeedback('');
  }, [adapter, bindingId]);

  useEffect(() => () => { sequence.current += 1; }, []);

  async function refresh() {
    if (!bindingId || typeof adapter?.getArchiveHealthState !== 'function') return;
    const request = ++sequence.current;
    try {
      const result = await readWithDeadline(() => adapter.getArchiveHealthState());
      if (request === sequence.current && currentBinding.current === bindingId && result?.bindingId === bindingId) {
        setState(result);
      }
    } catch (error) {
      if (request === sequence.current && currentBinding.current === bindingId) {
        setFeedback(errorText(error));
      }
    }
  }

  async function onDisclosureToggle(event) {
    const isOpen = event.currentTarget.open;
    setOpen(isOpen);
    if (isOpen && !busy) await refresh();
  }

  useEffect(() => {
    if (!open || busy || state?.status !== 'running') return undefined;
    const timer = setTimeout(refresh, 1000);
    return () => clearTimeout(timer);
  }, [open, busy, state]);

  async function updatePolicy(enabled) {
    if (busy || disabled || !bindingId || typeof adapter?.setArchiveHealthPolicy !== 'function') return;
    const request = ++sequence.current;
    setBusy(true);
    setFeedback('');
    try {
      const result = await adapter.setArchiveHealthPolicy({ bindingId, enabled });
      if (request === sequence.current && currentBinding.current === bindingId && result?.bindingId === bindingId) {
        setState(result);
      }
    } catch (error) {
      if (request === sequence.current && currentBinding.current === bindingId) setFeedback(errorText(error));
    } finally {
      if (request === sequence.current) setBusy(false);
    }
  }

  async function runCheck() {
    if (busy || disabled || !bindingId || typeof adapter?.runArchiveHealthCheck !== 'function') return;
    const request = ++sequence.current;
    setBusy(true);
    setFeedback('');
    setState((previous) => previous?.bindingId === bindingId ? { ...previous, status: 'running' } : previous);
    try {
      const result = await adapter.runArchiveHealthCheck(bindingId);
      if (request === sequence.current && currentBinding.current === bindingId && result?.bindingId === bindingId) {
        setState(result);
        if (result.status === 'failed') setFeedback('检查失败，请核对档案位置和读取权限后重试。');
      }
    } catch (error) {
      if (request === sequence.current && currentBinding.current === bindingId) setFeedback(errorText(error));
    } finally {
      if (request === sequence.current) setBusy(false);
    }
  }

  if (!bindingId) return null;
  const status = state?.status ?? 'idle';
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  const canEdit = !disabled && !busy && state?.bindingId === bindingId;

  return <details className="archive-import-panel" aria-label="例行档案体检与自动治理" onToggle={onDisclosureToggle}>
    <summary><span>例行档案体检与自动治理</span><small>{state?.bindingId === bindingId ? STATUS_LABELS[status] ?? STATUS_LABELS.idle : '查看状态'}</small></summary>
    {open && <div className="archive-settings-body">
      <p className="archive-current-path">本项检查已绑定档案的目录结构（最多 50 个项目），以及根入口和最多 51 个项目入口 Markdown 中累计最多 120 条相对链接；其他正文链接不在检查范围内。开启后，新问题会进入档案 Agent 待办，执行仍需用户启动。关闭后，手动检查只展示结果。</p>
      <p className="archive-current-path" role="status">{checkedAt(state?.lastCheckedAt)}{state?.nextCheckAt ? ` · 下次计划：${new Date(state.nextCheckAt).toLocaleString()}` : ''}</p>
      <div className="archive-setting-actions">
        <label className="archive-health-policy">
          <input type="checkbox" checked={Boolean(state?.enabled)} disabled={!canEdit || state?.bindingId !== bindingId}
            onChange={(event) => updatePolicy(event.target.checked)} />
          开启每日自动检查
        </label>
        <button className="button" type="button" disabled={disabled || busy || status === 'running' || state?.bindingId !== bindingId} onClick={runCheck}>
          {busy || status === 'running' ? '正在检查…' : status === 'failed' ? '重试检查' : '立即检查'}
        </button>
      </div>
      {busy && <p className="archive-current-path" role="status">正在检查当前绑定档案…</p>}
      {feedback && <p className="notice notice-error" role="alert">{feedback}</p>}
      {!feedback && state?.error && <p className="notice notice-error" role="alert">{errorText(state.error)}</p>}
      {state?.bindingId === bindingId && status === 'passed' && <p className="archive-current-path" role="status">本次已检查的档案结构和入口链接范围内未发现问题。</p>}
      {state?.bindingId === bindingId && status === 'incomplete' && <p className="archive-truncated" role="status">检查未能覆盖全部范围，请查看下方结果并稍后重试。</p>}
      {state?.bindingId === bindingId && issues.length > 0 && <ul className="archive-current-path archive-health-issues">
        {issues.map((issue, index) => <li key={issue.id ?? `${issue.code ?? 'issue'}:${issue.path ?? ''}:${index}`}>
          <code>{issue.path || '档案根目录'}</code> · {issue.message || '需要核对'}
          {issue.handoffId && <div>档案 Agent 待处理任务：<code>{issue.handoffId}</code></div>}
        </li>)}
      </ul>}
    </div>}
  </details>;
}
