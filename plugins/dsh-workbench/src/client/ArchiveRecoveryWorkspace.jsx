import React, { useEffect, useState } from 'react';
import { formatLocalDateTime } from '../shared/local-dates.mjs';

const labels = {
  projects: '项目、模块与进展', tasks: '任务与检查点', preferences: '个人设置与提醒',
  agents: 'Agent 与岗位配置', 'agent-instructions': 'Agent 指令草稿与自定义模板', 'archive-references': '档案与成果引用',
};

const errors = {
  'archive-recovery-manifest-changed': '清单已有变化，请重新读取后再操作。',
  'archive-recovery-binding-changed': '档案绑定已变化，请重新打开设置。',
  'recovery-task-evidence-changed': '来源证据或引用摘要已有变化，请重新打开任务详情。',
  'recovery-task-evidence-incomplete': '完整成果或可验证引用不足，不能通过或签收。',
  'recovery-task-review-stage-changed': '来源审核阶段已有变化，请重新读取任务详情。',
  'recovery-task-owner-stage-required': '任务尚未到本机 Owner 签收阶段。',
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
  const [taskEvidenceDetail, setTaskEvidenceDetail] = useState(null);
  const [taskReviewReason, setTaskReviewReason] = useState('');
  const [taskReviewConfirmed, setTaskReviewConfirmed] = useState(false);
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
  const localReview = taskEvidenceDetail?.localReview;
  const sourceReviewStatus = taskEvidenceDetail?.sourceEvidence?.review?.status;
  const waitingOwnerSignoff = localReview?.reviewDecision?.status === 'passed' && !localReview?.ownerDecision;
  const localReviewClosed = Boolean(localReview?.ownerDecision || localReview?.reviewDecision?.status === 'returned');
  const canOpenReview = sourceReviewStatus === 'pending_review' && !localReview?.reviewDecision;
  const canOpenOwnerSignoff = (sourceReviewStatus === 'pending_user' && !localReview?.ownerDecision) || waitingOwnerSignoff;

  return <details className="archive-recovery" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>工作台备份与恢复</summary>
    {state?.error && <p role="alert">{state.error === 'incompatible' ? '恢复清单版本较新，请更新工作台后再恢复。' : '恢复清单无法读取，请在档案中核对原文件。'}</p>}
    {state?.manifest && <p>备份时间 {formatLocalDateTime(state.manifest.generatedAt)} · {state.manifest.count} 条记录 ·
      {' '}{state.manifest.coverage.map(scope => labels[scope]).join('、')}</p>}
    {state?.pending && <p role="status">后台更新待补写。上一份有效清单可继续使用。</p>}
    <fieldset disabled={busy || !state || Boolean(state.error)}>
      <legend>选择范围</legend>
      {scopes.includes('agent-instructions') && <p>备份包含已验证版本的指令正文与本机自定义模板。恢复后可在 Agent 设置中核对并选择采用。</p>}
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
          <b>{item.goal}</b><p>档案来源任务编号 <input aria-label="原任务编号" readOnly value={item.id} onClick={event => event.currentTarget.select()} /> · 来源状态 {item.sourceEvidence?.sourceState?.status ?? item.sourceStatus} · {item.reason}</p>
          <button className="button" type="button" disabled={busy || typeof adapter.readArchiveRecoveryEvidenceTask !== 'function'}
            onClick={() => run(async () => setTaskEvidenceDetail(await adapter.readArchiveRecoveryEvidenceTask({ bindingId, taskId: item.id,
              sourceBindingId: item.sourceBindingId, sourceManifestDigest: item.sourceManifestDigest })))}>
            按原任务编号回查</button>
        </li>)}
      </ul></details>}
      {taskEvidenceDetail && <section aria-label="原任务只读恢复详情">
        <h4>原任务只读详情：{taskEvidenceDetail.id}</h4>
        <p role="note">以下内容来自恢复档案，未经本机核验；来源签收、成果和文件记录都不构成本机签收或执行授权。本机恢复回执只记录证据复核，不创建任务、不排队执行，也不恢复旧 Session 或权限。</p>
        <p>来源任务编号 <code>{taskEvidenceDetail.id}</code> · 原状态 {taskEvidenceDetail.sourceStatus} · 创建时间 {taskEvidenceDetail.createdAt || '未记录'}</p>
        <p>{taskEvidenceDetail.reason}</p>
        {taskEvidenceDetail.sourceEvidence?.sourceState?.kind && <p>任务类型 {taskEvidenceDetail.sourceEvidence.sourceState.kind} · 来源阶段 {taskEvidenceDetail.sourceEvidence.sourceState.status ?? '未知'}</p>}
        {taskEvidenceDetail.sourceEvidence?.checkpoint?.stage && <><h5>来源进度检查点</h5>
          <p>阶段：{taskEvidenceDetail.sourceEvidence.checkpoint.stage}</p>
          {taskEvidenceDetail.sourceEvidence.checkpoint.progress && <p>进展：{taskEvidenceDetail.sourceEvidence.checkpoint.progress}</p>}
          {taskEvidenceDetail.sourceEvidence.checkpoint.nextStep && <p>下一步：{taskEvidenceDetail.sourceEvidence.checkpoint.nextStep}</p>}
          {taskEvidenceDetail.sourceEvidence.checkpoint.blockers?.length > 0 && <><p>待处理项：</p><ul>{taskEvidenceDetail.sourceEvidence.checkpoint.blockers.map((item, index) => <li key={index}>{item}</li>)}</ul></>}
          {taskEvidenceDetail.sourceEvidence.checkpoint.evidenceRefs?.length > 0 && <><p>来源证据引用：</p><ul>{taskEvidenceDetail.sourceEvidence.checkpoint.evidenceRefs.map(ref => <li key={ref}><code>{ref}</code></li>)}</ul></>}
        </>}
        {taskEvidenceDetail.sourceEvidence?.execution?.summary && <><h5>来源成果摘要</h5><p>{taskEvidenceDetail.sourceEvidence.execution.summary}</p></>}
        {taskEvidenceDetail.sourceEvidence?.execution?.result?.metrics?.length > 0 && <><h5>来源成果数据</h5>
          <pre className="operation-import-record">{JSON.stringify(taskEvidenceDetail.sourceEvidence.execution.result.metrics, null, 2)}</pre></>}
        {taskEvidenceDetail.sourceEvidence?.review?.status && <><h5>来源审核记录（待本机核证）</h5>
          <p>来源状态 {taskEvidenceDetail.sourceEvidence.review.status} · 风险级别 {taskEvidenceDetail.sourceEvidence.review.risk ?? '未记录'} · 时间 {taskEvidenceDetail.sourceEvidence.review.decidedAt ?? '未记录'}</p>
          {taskEvidenceDetail.sourceEvidence.review.resultSummary && <p>验收摘要：{taskEvidenceDetail.sourceEvidence.review.resultSummary}</p>}
          {taskEvidenceDetail.sourceEvidence.review.rationale && <p>依据：{taskEvidenceDetail.sourceEvidence.review.rationale}</p>}
          {taskEvidenceDetail.sourceEvidence.review.reason && <p>结论说明：{taskEvidenceDetail.sourceEvidence.review.reason}</p>}
        </>}
        {taskEvidenceDetail.sourceEvidence?.deliverables?.length > 0 && <><h5>成果文件引用（相对路径，仅供核对）</h5><ul>
          {taskEvidenceDetail.sourceEvidence.deliverables.map(file => <li key={`${file.path}:${file.digest}`}><code>{file.path}</code> · 来源状态 {file.status} · SHA-256 {file.digest}
            · 当前档案核验 {taskEvidenceDetail.referenceChecks?.find(item => item.path === file.path)?.verified ? '匹配' : '未匹配'}</li>)}
        </ul></>}
        {localReview?.reviewDecision && <p role="status">本机恢复复核回执：{localReview.reviewDecision.status === 'passed' ? '复核通过，待 Owner 签收' : '复核退回'} · {localReview.reviewDecision.decidedAt} · {localReview.reviewDecision.reason}</p>}
        {localReview?.ownerDecision && <p role="status">本机 Owner 决定：{localReview.ownerDecision.status === 'accepted' ? '确认来源证据' : '退回待核对'} · {localReview.ownerDecision.decidedAt} · {localReview.ownerDecision.reason}</p>}
        {taskEvidenceDetail.importedHistory?.length > 0 && <details><summary>档案中的历史恢复回执（只读来源记录）</summary><ul>
          {taskEvidenceDetail.importedHistory.map((receipt, index) => <li key={`${receipt.phase}:${receipt.decidedAt}:${index}`}>
            {receipt.phase === 'review' ? '历史复核' : '历史 Owner 决定'} · {receipt.status} · {receipt.decidedAt} · {receipt.reason}
            <p>{receipt.resultSummary}</p><small>来源结果摘要 SHA-256 {receipt.resultDigest} · 回执绑定摘要 {receipt.evidenceDigest}</small>
          </li>)}
        </ul></details>}
        {!localReviewClosed && (canOpenReview || canOpenOwnerSignoff) && <section aria-label="本机恢复证据复核">
            <h5>{canOpenOwnerSignoff ? '本机 Owner 签收' : '本机人工复核'}</h5>
            <p>{taskEvidenceDetail.evidenceReady ? '成果摘要和当前档案中的引用均可核验。' : '完整成果缺失或引用未能在当前档案核验；只能退回待核对，不能通过或签收。'}</p>
            <label>本机处理理由<textarea value={taskReviewReason} maxLength={1000} onChange={event => setTaskReviewReason(event.target.value)} /></label>
            <label><input type="checkbox" checked={taskReviewConfirmed} onChange={event => setTaskReviewConfirmed(event.target.checked)} />我已核对上方档案来源内容；本机回执只审核这些证据，不恢复旧 Session 或授权</label>
            {canOpenOwnerSignoff
              ? <div className="button-row">
                <button className="button" type="button" disabled={busy || typeof adapter.decideArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim() || !taskEvidenceDetail.evidenceReady}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.decideArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'accept', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机确认来源证据</button>
                <button className="button" type="button" disabled={busy || typeof adapter.decideArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim()}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.decideArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'reject', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机退回待核对</button>
              </div>
              : <div className="button-row">
                <button className="button" type="button" disabled={busy || typeof adapter.reviewArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim() || !taskEvidenceDetail.evidenceReady}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.reviewArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'pass', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机复核通过，转 Owner 签收</button>
                <button className="button" type="button" disabled={busy || typeof adapter.reviewArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim()}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.reviewArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'return', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机退回复核</button>
              </div>}
          </section>}
      </section>}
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
