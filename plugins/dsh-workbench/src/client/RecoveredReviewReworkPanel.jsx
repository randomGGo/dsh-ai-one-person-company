import React, { useEffect, useState } from 'react';
import { createReworkUiController, reworkBounds, reworkStatusText } from './rework-ui-model.mjs';

const METHODS = ['getRecoveredReviewReworkState', 'previewRecoveredReviewRework', 'approveRecoveredReviewRework',
  'reserveRecoveredReviewRework', 'previewRecoveredReviewReworkActivation', 'activateRecoveredReviewRework', 'revokeRecoveredReviewRework'];
export function RecoveredReviewReworkPanel({ adapter, handoffId, step, initialRead, agents = [], busy = false, onViewHandoff }) {
  const [state, setState] = useState({ loading: true, unknown: true, receipt: null });
  const [controller, setController] = useState(null);
  useEffect(() => {
    if (!METHODS.every(name => typeof adapter?.[name] === 'function')) return;
    const next = createReworkUiController({ api: adapter, handoffId, stepId: step.id, onChange: setState });
    setController(next); void next.refresh(initialRead);
    return () => next.dispose();
  }, [adapter, handoffId, step.id, initialRead]);
  if (!METHODS.every(name => typeof adapter?.[name] === 'function')) return null;
  if (!state.receipt && step.status !== 'rework' && !state.error) return null;
  return <RecoveredReviewReworkView state={state} step={step} agents={agents} busy={busy || !controller}
    onStopWaiting={() => controller?.stopWaiting()} onRefresh={() => controller?.refresh()} onPreview={() => controller?.preview()}
    onApprove={input => controller?.approve(input)} onPrepare={() => controller?.prepare()}
    onStart={confirmed => controller?.start(confirmed)} onRevoke={confirmed => controller?.revoke(confirmed)} onViewHandoff={onViewHandoff} />;
}

export function RecoveredReviewReworkView({ state, step, agents = [], busy = false,
  onStopWaiting, onRefresh, onPreview, onApprove, onPrepare, onStart, onRevoke, onViewHandoff }) {
  const [executor, setExecutor] = useState('');
  const [reviewer, setReviewer] = useState('');
  const [minutes, setMinutes] = useState('60');
  const [confirmed, setConfirmed] = useState(false);
  const [startConfirmed, setStartConfirmed] = useState(false);
  const [revokeConfirmed, setRevokeConfirmed] = useState(false);
  useEffect(() => { setConfirmed(false); setStartConfirmed(false); setRevokeConfirmed(false); }, [state.preview, state.activationPreview, state.receipt]);
  const blocked = busy || state.loading;
  const receipt = state.receipt, preview = state.preview, activation = state.activationPreview;
  const scope = activation ?? preview ?? receipt?.binding;
  const future = receipt?.expiresAt > Date.now();
  const writable = !blocked && !state.unknown;
  const edit = setter => event => { setter(event.target.value); setConfirmed(false); };
  const participantName = participant => agents.find(agent => agent.id === participant?.agentId)?.name ?? participant?.agentId ?? '待核对';
  const files = scope?.requiredDeliverables ?? scope?.approvalFileBaseline?.files?.map(file => file.path) ?? [];
  return <section className="execution-isolation-note rework-owner-panel" aria-label={`返工与复核：${step.title}`}>
    <h4>返工与复核 · {step.title}</h4>
    <p>让原执行者修改，再由原独立审核者复核。不会自动追加下一轮返工。</p>
    {step.review?.note && <p>审核意见：{step.review.note}</p>}
    <button type="button" className="button" disabled={blocked} onClick={onRefresh}>刷新返工状态</button>
    {!receipt && <button type="button" className="button" disabled={blocked || state.unknown} onClick={onPreview}>查看本轮返工范围</button>}
    {scope && <>
      <p>执行者：{participantName(scope.participants?.executor)}；复核者：{participantName(scope.participants?.reviewer)}。</p>
      <p>执行模型：{scope.participants?.executor?.provider} / {scope.participants?.executor?.model}；复核模型：{scope.participants?.reviewer?.provider} / {scope.participants?.reviewer?.model}。</p>
      <p>工作区：{scope.workspaceSelection?.workspaceCanonicalPath}。执行者可修改工作区文件，复核者只读；文件内容会发送给对应模型，可能计费。</p>
      <p>需交付的文件：</p><ul>{files.map(file => <li key={file}>{file}</li>)}</ul>
      {scope.usedModelRequests != null && <p>此前已用 {scope.usedModelRequests} 次模型调用、{scope.usedDispatches} 次启动。旧用量保留，本轮单独授权。</p>}
    </>}
    {preview && !receipt && <>
      <div className="goal-workflow-continuation-bounds">
        <label>返工最多调用几次模型<input type="number" min="1" max="4" value={executor} disabled={blocked} onChange={edit(setExecutor)} /></label>
        <label>复核最多调用几次模型<input type="number" min="1" max="4" value={reviewer} disabled={blocked} onChange={edit(setReviewer)} /></label>
        <label>授权有效期（分钟）<input type="number" min="1" max="1440" value={minutes} disabled={blocked} onChange={edit(setMinutes)} /></label>
      </div>
      <p>每个角色最多 4 次模型调用，本轮最多启动 2 个任务。确认范围不会启动任务。</p>
      <label><input type="checkbox" checked={confirmed} disabled={blocked} onChange={event => setConfirmed(event.target.checked)} />我确认上述人员、模型、文件权限和本次调用上限。</label>
      <button type="button" className="button button-primary" disabled={!writable || !confirmed || !reworkBounds(executor, reviewer, minutes)}
        onClick={() => onApprove({ executor, reviewer, minutes, confirmed })}>确认范围（暂不启动）</button>
    </>}
    {receipt && <>
      <p role="status">{reworkStatusText(receipt.status)}</p>
      <p>本轮模型调用：返工 {receipt.executorUsed}/{receipt.additionalBudgets?.executorModelRequests} 次，复核 {receipt.reviewerUsed}/{receipt.additionalBudgets?.reviewerModelRequests} 次；最多启动 {receipt.additionalBudgets?.maxAdditionalDispatches} 个任务。有效至 {new Date(receipt.expiresAt).toLocaleString()}。</p>
      {(receipt.tasks ?? []).map(task => <p key={task.handoffId}>{task.role === 'executor' ? '返工任务' : '复核任务'}：{{ queued: '排队中', running: '进行中', completed: '已结束', preparing: '准备中', cancelled: '已取消' }[task.status] ?? '请打开任务核对'}
        {task.decision && <> · 结论：{{ accept: '通过', rework: '仍需修改', pending_verification: '待核实', check_failed: '检查未通过' }[task.decision] ?? '请查看详情'}</>}
        {onViewHandoff && receipt.binding?.participants?.[task.role]?.agentId && <button type="button" className="button" disabled={blocked}
          onClick={event => onViewHandoff(task.handoffId, receipt.binding.participants[task.role].agentId, event.currentTarget)}>查看任务</button>}</p>)}
      {future && ['approval-only', 'reserved_not_activated'].includes(receipt.status) && !activation && <button type="button" className="button" disabled={!writable} onClick={onPrepare}>准备并检查任务（不启动）</button>}
      {activation && future && receipt.status === 'reserved_not_activated' && <>
        <p>启动前范围已核对。点击下面按钮后才会开始返工，并在完成后使用本次复核额度。</p>
        <label><input type="checkbox" checked={startConfirmed} disabled={blocked} onChange={event => setStartConfirmed(event.target.checked)} />现在开始本轮返工与独立复核，可能产生模型费用。</label>
        <button type="button" className="button button-primary" disabled={!writable || !startConfirmed} onClick={() => onStart(startConfirmed)}>确认开始返工</button>
      </>}
      {receipt.status !== 'revoked' && <details>
        <summary>撤销本轮授权</summary>
        <p>停止后续调用，并请求中止进行中的任务。已产生的费用、结果和文件修改不会撤回。</p>
        <label><input type="checkbox" checked={revokeConfirmed} disabled={blocked} onChange={event => setRevokeConfirmed(event.target.checked)} />确认撤销本轮授权</label>
        <button type="button" className="button" disabled={!writable || !revokeConfirmed} onClick={() => onRevoke(revokeConfirmed)}>撤销授权</button>
      </details>}
      {receipt.revokedAt && <p>撤销时间：{new Date(receipt.revokedAt).toLocaleString()}。</p>}
    </>}
    {state.loading && <><p role="status">正在核对，请稍候…</p><button type="button" className="button" onClick={onStopWaiting}>停止等待（不取消任务）</button></>}
    {state.error && <><p role="alert">{state.error}</p><details><summary>查看错误详情</summary><code>{state.detail}</code></details></>}
  </section>;
}
