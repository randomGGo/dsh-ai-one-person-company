import React, { useEffect, useState } from 'react';
import { formatLocalDateTime } from '../shared/local-dates.mjs';

const labels = {
  projects: '项目、模块与进展', tasks: '任务与检查点', preferences: '个人设置与提醒',
  agents: 'Agent 与岗位配置', 'agent-instructions': 'Agent 自定义指令草稿', 'archive-references': '档案与成果引用',
};

const errors = {
  'archive-recovery-manifest-changed': '清单已有变化，请重新读取后再操作。',
  'archive-recovery-binding-changed': '档案绑定已变化，请重新打开设置。',
};

export function ArchiveRecoveryWorkspace({ adapter, bindingId, onRestored }) {
  const [state, setState] = useState(null);
  const [scopes, setScopes] = useState(() => Object.keys(labels).filter(scope => scope !== 'agent-instructions'));
  const [mode, setMode] = useState('incremental');
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [summary, setSummary] = useState(null);
  const [conflictPreview, setConflictPreview] = useState(null);
  const [evidence, setEvidence] = useState(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    let live = true;
    adapter.getArchiveRecoveryState({ bindingId }).then(next => { if (live) setState(next); },
      () => { if (live) setMessage('暂时无法读取当前档案。'); });
    return () => { live = false; };
  }, [adapter, bindingId, open]);

  const run = async (action) => {
    setBusy(true);
    setMessage('');
    try {
      await action();
    } catch (error) {
      setMessage(Object.entries(errors).find(([key]) => error.message.includes(key))?.[1] ?? '操作暂未完成，可重新读取后重试。');
    } finally {
      setBusy(false);
    }
  };
  const input = { bindingId, scopes, fingerprint: state?.manifest?.fingerprint ?? null };

  return <details className="archive-recovery" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>工作台备份与恢复</summary>
    {state?.error && <p role="alert">{state.error === 'incompatible' ? '恢复清单版本较新，请更新工作台后再恢复。' : '恢复清单无法读取，请在档案中核对原文件。'}</p>}
    {state?.manifest && <p>备份时间 {formatLocalDateTime(state.manifest.generatedAt)} · {state.manifest.count} 条记录 ·
      {' '}{state.manifest.coverage.map(scope => labels[scope]).join('、')}</p>}
    {state?.pending && <p role="status">后台更新待补写。上一份有效清单可继续使用。</p>}
    <fieldset disabled={busy || !state || Boolean(state.error)}>
      <legend>选择范围</legend>
      {scopes.includes('agent-instructions') && <p>备份包含已验证版本的指令正文。恢复后请在 Agent 设置中核对并决定是否采用。</p>}
      {Object.entries(labels).map(([scope, label]) => <label key={scope}>
        <input type="checkbox" checked={scopes.includes(scope)} onChange={event => {
          setConfirmRestore(false);
          setScopes(items => event.target.checked ? [...items, scope] : items.filter(item => item !== scope));
        }} />{label}
      </label>)}
      <div className="button-row">
        <button className="button" type="button" disabled={!scopes.length} onClick={() =>
          run(async () => setState(await adapter.backupArchiveRecovery(input)))}>生成备份</button>
        <button className="button" type="button" disabled={!state?.autoUpdate && !scopes.length} onClick={() =>
          run(async () => setState(await adapter.setArchiveRecoveryAutoUpdate({ ...input, enabled: !state.autoUpdate })))}>
          {state?.autoUpdate ? '停止后台更新' : '启用后台更新'}
        </button>
      </div>
      {state?.manifest && <>
        <label>恢复方式<select value={mode} onChange={event => { setMode(event.target.value); setConfirmRestore(false); }}>
          <option value="incremental">增量合并</option><option value="overwrite">覆盖所选范围</option>
        </select></label>
        <label><input type="checkbox" checked={confirmRestore} onChange={event => setConfirmRestore(event.target.checked)} />
          {mode === 'overwrite' ? '确认覆盖所选范围内有可靠记录的项目' : '确认把所选记录合并到当前工作台'}</label>
        <button className="button" type="button" disabled={!confirmRestore || !scopes.some(scope => state.manifest.coverage.includes(scope))}
          onClick={() => run(async () => {
            const result = await adapter.restoreArchiveRecovery({ ...input, mode, confirmed: true });
            setSummary(result);
            setConflictPreview(null);
            setConfirmRestore(false);
            await onRestored?.();
          })}>恢复所选记录</button>
      </>}
    </fieldset>
    <button className="text-link" type="button" disabled={busy} onClick={() =>
      run(async () => { setState(await adapter.getArchiveRecoveryState({ bindingId })); setConfirmRestore(false); })}>重新读取清单</button>
    {typeof adapter.listArchiveRecoveryEvidence === 'function' && <button className="text-link" type="button" disabled={busy}
      onClick={() => run(async () => setEvidence(await adapter.listArchiveRecoveryEvidence({ bindingId })))}>查看本机已保存的待核对证据</button>}
    {evidence && <section className="archive-recovery-evidence" aria-label="本机恢复待核对证据">
      <h4>本机保存的待核对证据</h4>
      <p>以下内容不会进入执行队列，也不会修改 Agent 当前配置。</p>
      {evidence.tasks.length > 0 && <details open><summary>普通任务摘要（{evidence.tasks.length}）</summary><ul>
        {evidence.tasks.map(item => <li key={`${item.sourceBindingId}:${item.sourceManifestDigest}:${item.id}`}>
          <b>{item.goal}</b><p>来源任务 {item.id} · 状态 {item.sourceStatus} · {item.reason}</p>
        </li>)}
      </ul></details>}
      {evidence.agentInstructions.length > 0 && <details><summary>Agent 待采用指令草稿（{evidence.agentInstructions.length}）</summary><ul>
        {evidence.agentInstructions.map(item => <li key={`${item.sourceBindingId}:${item.sourceManifestDigest}:${item.agentId}:${item.sourceVersionId}`}>
          <details><summary>{item.sourceAgentName} · 版本 {item.sourceVersionNumber} · {item.instructionsDigest.slice(0, 12)}</summary>
            <p>这是不可变版本的待采用副本。请先人工核对，再自行决定是否在 Agent 配置中采用。</p>
            <pre className="operation-import-record">{item.instructions}</pre>
          </details>
        </li>)}
      </ul></details>}
      {evidence.tasks.length === 0 && evidence.agentInstructions.length === 0 && <p>当前绑定下没有已保存的待核对证据。</p>}
    </section>}
    {summary && <>
      <p role="status">已导入 {summary.imported} 条 · 保留本机 {summary.keptLocal} 条 · 待核对 {summary.conflicts.length} 条</p>
      {summary.conflicts.length > 0 && <details><summary>待核对记录</summary><ul>{summary.conflicts.map((item, index) =>
        <li key={`${item.type}:${item.id}:${index}`}>{item.type} · {item.id} {item.updatedAt ? `· ${formatLocalDateTime(item.updatedAt)}` : ''}
          {item.reason && <p>{item.reason}</p>}
          {typeof adapter.readArchiveRecoveryConflict === 'function' && <button className="button" type="button" disabled={busy}
            onClick={() => run(async () => setConflictPreview(await adapter.readArchiveRecoveryConflict({
              bindingId, fingerprint: summary.fingerprint, type: item.type, id: item.id,
            })))}>查看传入记录</button>}
        </li>)}</ul>
        {conflictPreview && <pre className="operation-import-record">{conflictPreview.preview}</pre>}
      </details>}
    </>}
    {message && <p role="alert">{message}</p>}
  </details>;
}
