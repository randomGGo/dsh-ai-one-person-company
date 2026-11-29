import React, { useEffect, useRef, useState } from 'react';
import './archive-batch-panel.css';

const MAX_CHANGES = 12;
const BATCH_STATUS = {
  applied: '已完成',
  'needs-recovery': '需要恢复核对',
  interrupted: '执行中断',
  failed: '执行失败',
  recovered: '已恢复',
  restored: '已恢复原文件',
  applying: '正在应用',
  'rolling-back': '正在恢复',
  waiting: '尚未处理',
  attempting: '正在核对',
};

function operationLabel(kind) {
  return kind === 'move' ? '移动档案文件' : '写回 Markdown';
}

function errorText(error) {
  const code = typeof error === 'string' ? error : error?.message;
  return ({
    'archive-batch-path-overlap': '同一文件在本批出现了多次。请保留一项对应操作。',
    'archive-batch-path-invalid': '请填写档案内的相对 Markdown 路径。',
    'archive-batch-content-too-large': '这一批正文过长。请减少文件数量或拆成小批。',
    'archive-batch-input-invalid': '请核对操作类型、文件路径及写入正文。',
    'archive-batch-binding-changed': '档案位置已变化，请重新打开并预览。',
    'archive-batch-recovery-required': '有尚未完成的批次。请先核对回执和恢复结果。',
    'archive-batch-recovery-content-changed': '文件在批次完成后有新改动，已保留当前内容。',
    'archive-batch-in-progress': '已有批次正在处理，请刷新回执查看结果。',
  })[code] ?? '操作未完成，请核对路径、权限和批次回执。';
}

function emptyChange(kind = 'move') {
  return kind === 'move'
    ? { kind, sourcePath: '', targetPath: '' }
    : { kind, targetPath: '', content: '' };
}

function receiptNeedsRecovery(status) {
  return ['applied', 'needs-recovery', 'interrupted'].includes(status);
}

export function ArchiveBatchPanel({ adapter, bindingId, disabled = false }) {
  const [opened, setOpened] = useState(false);
  const [state, setState] = useState(null);
  const [changes, setChanges] = useState([]);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [confirmApply, setConfirmApply] = useState(false);
  const [confirmRecovery, setConfirmRecovery] = useState('');
  const [feedback, setFeedback] = useState('');
  const sequence = useRef(0);
  const currentBinding = useRef(bindingId);
  currentBinding.current = bindingId;

  useEffect(() => {
    sequence.current += 1;
    setState(null);
    setChanges([]);
    setPlan(null);
    setBusy(false);
    setLoading(false);
    setConfirmApply(false);
    setConfirmRecovery('');
    setFeedback('');
  }, [adapter, bindingId]);
  useEffect(() => () => { sequence.current += 1; }, []);

  async function readHistory() {
    if (!bindingId || typeof adapter?.getArchiveBatchState !== 'function') return;
    const request = ++sequence.current;
    setLoading(true);
    try {
      const result = await adapter.getArchiveBatchState(bindingId);
      if (request === sequence.current && currentBinding.current === bindingId && result?.bindingId === bindingId) setState(result);
    } catch (error) {
      if (request === sequence.current && currentBinding.current === bindingId) setFeedback(errorText(error));
    } finally {
      if (request === sequence.current) setLoading(false);
    }
  }

  function editChanges(next) {
    setChanges(next);
    setPlan(null);
    setConfirmApply(false);
    setFeedback('');
  }

  function onToggle(event) {
    const value = event.currentTarget.open;
    setOpened(value);
    if (value && !busy) readHistory();
  }

  async function preview() {
    if (busy || disabled || !bindingId || !changes.length || typeof adapter?.previewArchiveBatch !== 'function') return;
    const request = ++sequence.current;
    const requestChanges = changes;
    setBusy(true);
    setPlan(null);
    setConfirmApply(false);
    setFeedback('');
    try {
      const result = await adapter.previewArchiveBatch({ bindingId, changes: requestChanges });
      if (request === sequence.current && currentBinding.current === bindingId && result?.bindingId === bindingId) {
        setPlan({ ...result, changes: requestChanges });
      }
    } catch (error) {
      if (request === sequence.current && currentBinding.current === bindingId) setFeedback(errorText(error));
    } finally {
      if (request === sequence.current) setBusy(false);
    }
  }

  async function apply() {
    if (busy || disabled || !plan?.canApply || !confirmApply || plan.bindingId !== bindingId || plan.changes !== changes) return;
    const request = ++sequence.current;
    setBusy(true);
    setFeedback('');
    setConfirmApply(false);
    try {
      const result = await adapter.applyArchiveBatch({ bindingId, digest: plan.digest, changes });
      if (request !== sequence.current || currentBinding.current !== bindingId) return;
      setFeedback(`批次回执：${BATCH_STATUS[result?.status] ?? result?.status ?? '已记录'}。`);
      setPlan(null);
      const history = await adapter.getArchiveBatchState(bindingId);
      if (request === sequence.current && currentBinding.current === bindingId && history?.bindingId === bindingId) setState(history);
    } catch (error) {
      if (request === sequence.current && currentBinding.current === bindingId) {
        if (error?.message === 'archive-batch-preview-stale') {
          setPlan(null);
          setFeedback('文件或目标位置已变化，请重新预览后再确认。');
          return;
        }
        setFeedback(`未确认批次结果：${errorText(error)} 已刷新回执，请先核对历史记录，不要重复提交。`);
        try {
          const history = await adapter.getArchiveBatchState(bindingId);
          if (request === sequence.current && currentBinding.current === bindingId && history?.bindingId === bindingId) setState(history);
        } catch { /* Keep the original uncertainty message visible. */ }
      }
    } finally {
      if (request === sequence.current) setBusy(false);
    }
  }

  async function recover(batchId) {
    if (busy || disabled || confirmRecovery !== batchId || typeof adapter?.recoverArchiveBatch !== 'function') return;
    const request = ++sequence.current;
    setBusy(true);
    setConfirmRecovery('');
    setFeedback('');
    try {
      const receipt = await adapter.recoverArchiveBatch({ bindingId, batchId });
      if (request !== sequence.current || currentBinding.current !== bindingId) return;
      setFeedback(`恢复回执：${BATCH_STATUS[receipt?.status] ?? receipt?.status ?? '已记录'}。`);
      const history = await adapter.getArchiveBatchState(bindingId);
      if (request === sequence.current && currentBinding.current === bindingId && history?.bindingId === bindingId) setState(history);
    } catch (error) {
      if (request === sequence.current && currentBinding.current === bindingId) {
        setFeedback(`未确认恢复结果：${errorText(error)} 已刷新回执，请先核对历史记录，不要重复恢复。`);
        try {
          const history = await adapter.getArchiveBatchState(bindingId);
          if (request === sequence.current && currentBinding.current === bindingId && history?.bindingId === bindingId) setState(history);
        } catch { /* Keep the original uncertainty message visible. */ }
      }
    } finally {
      if (request === sequence.current) setBusy(false);
    }
  }

  if (!bindingId) return null;
  const rows = state?.bindingId === bindingId && Array.isArray(state.batches) ? state.batches : [];
  const planCurrent = plan?.bindingId === bindingId && plan?.changes === changes;
  const planBlocked = !planCurrent || !plan.canApply;
  const canUse = !disabled && !busy;

  return <details className="archive-import-panel" aria-label="旧档批量迁移与多文件写回" onToggle={onToggle}>
    <summary><span>旧档批量迁移与多文件写回</span><small>{rows.length ? `批次记录 ${rows.length}` : '预览后确认'}</small></summary>
    {opened && <div className="archive-settings-body">
      <p className="archive-current-path">在当前档案内移动 Markdown，或写回已核对的完整正文。每批最多 12 项，填写档案内相对路径，目标目录须已存在。</p>
      {state?.available === false && <p className="archive-truncated" role="status">当前平台不可执行批量迁移。请在 Windows DSH 使用。</p>}
      <section className="archive-batch-editor" aria-label="变更清单">
        <h4>变更清单（{changes.length}/{MAX_CHANGES}）</h4>
        {changes.map((change, index) => <fieldset className="archive-batch-row" key={index}>
          <legend>第 {index + 1} 项</legend>
          <label>操作类型
            <select value={change.kind} disabled={!canUse} onChange={(event) => editChanges(changes.map((item, row) => row === index ? emptyChange(event.target.value) : item))}>
              <option value="move">移动档案文件</option><option value="write">写回 Markdown</option>
            </select>
          </label>
          {change.kind === 'move' && <label>来源文件路径<input value={change.sourcePath} disabled={!canUse} placeholder="例如：旧目录/项目入口.md" onChange={(event) => editChanges(changes.map((item, row) => row === index ? { ...item, sourcePath: event.target.value } : item))} /></label>}
          <label>目标文件路径<input value={change.targetPath} disabled={!canUse} placeholder="例如：项目/项目入口.md" onChange={(event) => editChanges(changes.map((item, row) => row === index ? { ...item, targetPath: event.target.value } : item))} /></label>
          {change.kind === 'write' && <label>写入的完整 Markdown 内容<textarea rows={5} value={change.content} disabled={!canUse} onChange={(event) => editChanges(changes.map((item, row) => row === index ? { ...item, content: event.target.value } : item))} /></label>}
          <button className="button" type="button" disabled={!canUse} onClick={() => editChanges(changes.filter((_, row) => row !== index))}>移除此项</button>
        </fieldset>)}
        <div className="archive-setting-actions">
          <button className="button" type="button" disabled={!canUse || changes.length >= MAX_CHANGES} onClick={() => editChanges([...changes, emptyChange()])}>添加迁移项</button>
          <button className="button" type="button" disabled={!canUse || !state?.available || changes.length === 0} onClick={preview}>{busy ? '正在预览…' : '预览这批变更'}</button>
        </div>
      </section>
      {planCurrent && <section className="archive-batch-preview" aria-label="变更预览">
        <h4>预览结果</h4>
        {!plan.canApply && <p className="notice notice-error" role="alert">存在无法应用的目标或冲突。请逐项处理阻塞项后重新预览。</p>}
        <ol>{(plan.operations ?? []).map((operation, index) => <li key={`${operation.kind}:${operation.targetPath}:${index}`}>
          <b>{operationLabel(operation.kind)}</b> · <code>{operation.sourcePath ? `${operation.sourcePath} → ` : ''}{operation.targetPath}</code>
          {operation.issue && <p className="notice notice-error">阻塞：{operation.issue}</p>}
          {operation.warning && <p className="archive-truncated">提示：{operation.warning}</p>}
          {(operation.before !== undefined || operation.after !== undefined) && <details><summary>查看完整变更内容</summary>
            {operation.before !== undefined && <label>{operation.beforeLabel ?? '变更前'}<textarea rows={6} readOnly value={operation.before ?? ''} /></label>}
            {operation.after !== undefined && <label>{operation.afterLabel ?? '变更后'}<textarea rows={6} readOnly value={operation.after ?? ''} /></label>}
          </details>}
        </li>)}</ol>
        {plan.canApply && <div className="archive-setting-actions">
          {!confirmApply
            ? <button className="button" type="button" disabled={!canUse || planBlocked} onClick={() => setConfirmApply(true)}>确认应用这批变更</button>
            : <><p role="alert">将按此方案修改 {plan.operations?.length ?? changes.length} 项档案文件。请确认路径与内容无误。</p>
              <button className="button" type="button" disabled={!canUse || planBlocked} onClick={apply}>再次确认并执行</button>
              <button className="button" type="button" disabled={!canUse} onClick={() => setConfirmApply(false)}>返回核对</button></>}
        </div>}
      </section>}
      {feedback && <p className="notice notice-error" role="alert">{feedback}</p>}
      <section className="archive-batch-history" aria-label="批次回执">
        <h4>批次回执与恢复</h4>
        <div className="archive-setting-actions"><button className="button" type="button" disabled={busy || loading}
          onClick={readHistory}>刷新回执</button></div>
        {loading && <p role="status">正在读取批次回执…</p>}
        {!rows.length && <p>暂无批次记录。</p>}
        {rows.map((batch) => <article key={batch.id}>
          <h5><code>{batch.id}</code> · {BATCH_STATUS[batch.status] ?? batch.status}</h5>
          {batch.error && <p>{errorText(batch.error)}</p>}
          <ol>{(batch.steps ?? []).map((step, index) => <li key={`${step.kind}:${step.targetPath}:${index}`}>
            {operationLabel(step.kind)}：<code>{step.sourcePath ? `${step.sourcePath} → ` : ''}{step.targetPath}</code> · {BATCH_STATUS[step.status] ?? step.status}{step.reason ? ` · ${errorText(step.reason)}` : ''}
          </li>)}</ol>
          {receiptNeedsRecovery(batch.status) && <div className="archive-setting-actions">
            {confirmRecovery !== batch.id
              ? <button className="button" type="button" disabled={!canUse} onClick={() => setConfirmRecovery(batch.id)}>恢复前核对</button>
              : <><span role="alert">恢复会核对该批次回执并继续必要的恢复步骤。</span>
                <button className="button" type="button" disabled={!canUse} onClick={() => recover(batch.id)}>确认恢复</button>
                <button className="button" type="button" disabled={!canUse} onClick={() => setConfirmRecovery('')}>取消</button></>}
          </div>}
        </article>)}
      </section>
    </div>}
  </details>;
}
