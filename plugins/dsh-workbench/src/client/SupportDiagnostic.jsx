import React, { useRef, useState } from 'react';
import pluginPackage from '../../package.json';
import releaseNotes from '../release/current.json';

const builtAt = typeof __WORKBENCH_BUILT_AT__ === 'undefined' ? null : __WORKBENCH_BUILT_AT__;

function isoTime(value) {
  if (typeof value !== 'string' || value.length > 32 || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function diagnosticEnvironment(adapter, preview, updateState) {
  const platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '';
  const clientPlatform = /^Win/i.test(platform) ? 'Windows' : /^(Mac|macOS)/i.test(platform) ? 'macOS'
    : /^(Android|iPhone|iPad|iPod|Linux|Chrome OS)/i.test(platform) ? platform.match(/^(Android|iPhone|iPad|iPod|Linux|Chrome OS)/i)[0].toLowerCase() : null;
  const { currentVersion, runningBuildTime } = updateState ?? {};
  const version = typeof currentVersion === 'string' && currentVersion.length <= 80
    && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(currentVersion) ? currentVersion : null;
  const buildTime = isoTime(runningBuildTime) === runningBuildTime ? runningBuildTime : null;
  return {
    schemaVersion: 1,
    app: { version: pluginPackage.version, buildTime: builtAt },
    host: version || buildTime ? { version, buildTime } : null,
    dshCompatibility: releaseNotes.dshCompatibility,
    clientPlatform,
    runtimeMode: adapter?.sharedBridge === true ? 'dsh-shared' : adapter?.persistentPreview === true ? 'local-persistent-preview'
      : preview ? 'synthetic-preview' : 'dsh-host',
  };
}

export function updateDiagnostic(updateState) {
  return {
    outcome: ['checked', 'checking', 'failed', 'cancelled', 'interrupted'].includes(updateState?.lastCheckOutcome)
      ? updateState.lastCheckOutcome : null,
    at: isoTime(updateState?.lastCheckAt),
    basis: ['attempt-start', 'legacy-recorded-time'].includes(updateState?.lastCheckAtBasis) ? updateState.lastCheckAtBasis : null,
    entry: '工作台设置 → 版本与更新 → 插件更新',
  };
}

export function failureDiagnostic(execution, archived) {
  const rateLimited = execution.diagnostic?.code === 'RATE_LIMIT';
  const afterResult = execution.diagnostic?.reasonKind === 'completed';
  return {
    status: execution.status,
    recordedAt: isoTime(execution.completedAt),
    category: rateLimited && !afterResult ? 'rate-limit' : afterResult && !rateLimited ? 'result-check-or-write-back' : null,
    entry: archived ? '原卡片已删除 → 历史交办 → 执行问题摘要' : '待办 → 当前任务详情 → 故障记录',
  };
}

export function SupportDiagnostic({ payload, label, description, filename }) {
  const text = JSON.stringify(payload, null, 2);
  const [feedback, setFeedback] = useState(null);
  const preview = useRef(null);
  const action = useRef(0);
  const copy = async ({ currentTarget: trigger }) => {
    const attempt = ++action.current;
    const field = preview.current;
    const isCurrent = () => attempt === action.current && field?.isConnected && field.value === text;
    try {
      await navigator.clipboard.writeText(text);
      if (isCurrent()) setFeedback({ text, message: '已复制到本机剪贴板。' });
    } catch {
      if (!isCurrent()) return;
      if (document.activeElement === trigger) {
        field.focus();
        field.select();
      }
      const selected = document.activeElement === field && field.selectionStart === 0 && field.selectionEnd === text.length;
      setFeedback({ text, message: selected ? '复制失败。已选中预览，可手动复制或下载 JSON。' : '复制失败。可从预览手动复制或下载 JSON。' });
    }
  };
  const download = () => {
    action.current += 1;
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    setFeedback({ text, message: '已请求下载本机诊断文件。' });
  };
  return <details className="release-diagnostic-tools">
    <summary>{label}</summary>
    <p>{description}</p>
    <div className="release-diagnostic-actions"><button className="button" type="button" onClick={copy}>复制诊断</button><button className="button" type="button" onClick={download}>下载 JSON</button></div>
    <p className="release-diagnostic-status" role="status">{feedback?.text === text ? feedback.message : ''}</p>
    <details className="release-diagnostic-preview-details">
      <summary>查看诊断内容</summary>
      <textarea ref={preview} className="release-diagnostic-preview" aria-label="脱敏诊断预览" readOnly value={text} rows={8} spellCheck={false} />
    </details>
  </details>;
}
