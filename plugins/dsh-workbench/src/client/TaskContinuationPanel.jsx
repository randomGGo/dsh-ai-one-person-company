import React, { useRef, useState } from 'react';
import { NativeTextAuthorizationPanel } from './NativeSessionPanels.jsx';
import { buildTaskContinuationEvidence, taskContinuationProgressIssue } from './task-continuation.mjs';
import { readWithDeadline } from './workspace-read.mjs';

const actionLabels = { approved: '批准续作', cancelled: '撤回批准', started: '启动续作' };

export function TaskContinuationPanel({ adapter, handoff, authorization, busy, onRefresh, onAuthorizationUpdated, sessionReadbackLabel, onOpenTaskProgress }) {
  const [review, setReview] = useState(null);
  const [receiptId, setReceiptId] = useState(null);
  const [confirmOriginalResultReviewed, setConfirmOriginalResultReviewed] = useState(false);
  const [continuationSessionMode, setContinuationSessionMode] = useState('same-session');
  const [reviewedOriginalEvidenceKey, setReviewedOriginalEvidenceKey] = useState(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState('');
  const [operationBlock, setOperationBlock] = useState(null);
  const [inspection, setInspection] = useState(null);
  const heading = useRef(null);
  const blocked = busy || working;
  const inspectedProgressIssue = review?.status === 'blocked' && !review.outcomeUnknown
    ? taskContinuationProgressIssue(review.blockedReason) : null;
  const progressIssue = operationBlock ?? inspectedProgressIssue;
  const receiptEvidenceMatches = review?.existingReceipt !== receiptId || review?.existingReceiptEvidenceMatches === true;
  const authorizationReady = authorization?.status === 'active' && authorization.modelRequests < authorization.maxModelRequests;
  const controlledRecovery = review?.controlledRecovery;
  const workflowRecovery = review?.workflowRecovery;
  const managedRecovery = review?.managedSessionChoice;
  const managedRecoveryNeedsNewNative = managedRecovery?.status === 'unknown'
    && continuationSessionMode === 'governed-new-session'
    && authorization?.authorizationId === managedRecovery.nativeAuthorizationId;
  const continuationAuthorizationReady = authorizationReady && (!controlledRecovery || controlledRecovery.nativeRenewed === true)
    && (!workflowRecovery || workflowRecovery.nativeRenewed === true) && !managedRecoveryNeedsNewNative;
  const currentOriginalEvidenceKey = review?.review ? JSON.stringify([
    review.review.sessionId, review.review.requestId, review.review.terminalSeq, review.review.terminalReason,
    review.review.terminalTurn, review.review.snapshotCursor, review.review.sourceEvidenceDigest, review.review.originalTurnDigest,
  ]) : null;
  const originalResultChecked = currentOriginalEvidenceKey !== null && reviewedOriginalEvidenceKey === currentOriginalEvidenceKey;
  const clearReview = () => {
    setReview(null);
    setReceiptId(null);
    setConfirmOriginalResultReviewed(false);
  };
  const runAction = async (operation, success, expectedStatus) => {
    setWorking(true);
    setMessage('');
    setOperationBlock(null);
    try {
      const result = await (expectedStatus ? readWithDeadline(operation) : operation());
      if (result?.outcomeUnknown === true) throw new Error('task-continuation-outcome-unknown');
      if (result?.status === 'blocked' && expectedStatus) throw new Error(result.blockedReason ?? '续作被安全校验阻止');
      if (expectedStatus && result?.status !== expectedStatus) throw new Error('task-continuation-outcome-unknown');
      if (success) setMessage(success);
      return result;
    } catch (error) {
      const code = error?.message ?? String(error);
      setOperationBlock(taskContinuationProgressIssue(code));
      setMessage(expectedStatus && error?.name === 'TimeoutError'
        ? `${actionLabels[expectedStatus]}超过 15 秒，结果待核对。请重新检查原会话与续作条件。`
        : continuationErrorMessage(code));
      return null;
    } finally { setWorking(false); }
  };
  const inspect = async (event) => {
    const origin = event?.currentTarget;
    const restoreFocus = origin && origin.ownerDocument.activeElement === origin;
    setInspection('loading');
    const result = await runAction(async () => {
      let checked;
      try {
        checked = await readWithDeadline(() => adapter.inspectTaskContinuation(handoff.id));
      } catch (error) {
        if (error?.name === 'TimeoutError') throw new Error('task-continuation-inspect-timeout');
        throw error;
      }
      if (checked?.outcomeUnknown === true || checked?.status === 'blocked'
        || (checked?.status === 'reviewable' && checked.review?.checkpoint)
        || (checked?.status === 'original_result_found' && checked.originalResult)) return checked;
      throw new Error('task-continuation-inspect-incomplete');
    });
    setInspection(result ? null : 'failed');
    if (!result) clearReview();
    if (result) {
      setReview(result);
      if (result.existingReceiptStatus === 'approved') {
        setReceiptId(result.existingReceipt);
        setContinuationSessionMode(result.existingReceiptSessionMode === 'governed-new-session' ? 'governed-new-session' : 'same-session');
      } else setReceiptId(null);
      setConfirmOriginalResultReviewed(false);
      if (restoreFocus) requestAnimationFrame(() => {
        if (!origin.isConnected && origin.ownerDocument.activeElement === origin.ownerDocument.body) heading.current?.focus();
      });
      if (result.status === 'original_result_found') await onRefresh?.();
    }
    return result;
  };
  const approve = async () => {
    const result = await runAction(() => adapter.approveTaskContinuation({ handoffId: handoff.id,
      expectedEvidence: buildTaskContinuationEvidence(review.review), confirmOriginalResultReviewed, continuationSessionMode }),
      '已记录 Owner 核对；尚未启动续作', 'approved');
    if (result?.receiptId) setReceiptId(result.receiptId);
    else clearReview();
  };
  const continueTask = async () => {
    const result = await runAction(() => adapter.continueTaskContinuation(receiptId), '已提交新的受管请求', 'started');
    clearReview();
    if (result) await onRefresh?.();
  };
  const reconcileOriginal = async () => {
    const refreshed = await onRefresh?.();
    if (refreshed !== true) {
      setMessage('原会话追读尚未确认，未标记为已核对。请先查看任务状态。');
      return;
    }
    setReviewedOriginalEvidenceKey(currentOriginalEvidenceKey);
    clearReview();
    setMessage('原 Session 已只读追读；请重新检查当前任务状态后再决定是否续作。');
  };
  const cancel = async () => {
    await runAction(() => adapter.cancelTaskContinuation(receiptId), '已撤回未使用的续作凭据', 'cancelled');
    clearReview();
  };
  return <section id={`task-continuation-${handoff.id}`} className="handoff-box" aria-label="人工核对并续作">
    <div className="section-title"><div><p className="eyebrow">Owner 核对</p><h4 ref={heading} tabIndex={-1}>续作中断任务</h4></div></div>
    <p className="execution-isolation-note">只为同一任务建立新请求。继续前会重新核对权限、模型路由和资料范围；未知执行结果不会自动重发。</p>
    {(!authorization || authorization.status !== 'active' || authorization.modelRequests >= authorization.maxModelRequests
      || controlledRecovery && controlledRecovery.nativeRenewed !== true)
      && <p className="execution-error">{controlledRecovery
        ? '受控续作必须先完成原结果核对，再显式更新同一 occurrence 的 Native 授权；更新不会启动任务。'
        : '当前任务没有可用的未过期 Native 授权或授权余额已用完。请先检查原结果；完成核对后可在下方明确签发同一任务的新授权。'}</p>}
    {(!review || (review.status === 'blocked' && !receiptId)) && <div className="history-read-feedback">
      <button className="button" type="button" aria-disabled={blocked} onClick={blocked ? undefined : inspect}>
        {inspection === 'failed' ? '重新检查续作条件' : '检查原会话与续作条件'}
      </button>
      {inspection === 'loading' && <p role="status">正在检查原会话与续作条件…</p>}
      {inspection === 'failed' && message && <p className="execution-error" role="alert">{message}</p>}
    </div>}
    {review?.status === 'original_result_found' && <div className="execution-isolation-note">
      <b>原请求已完成，未发送新请求</b><p>{review.originalResult.result?.summary ?? '已从原 Session 收回结构化结果。'}</p>
      <small>收据：<code>{review.originalResult.receiptId}</code> · 结果摘要：<code>{review.originalResult.sourceEvidenceDigest}</code></small>
      <p>若属于多阶段流程，阶段结果已记录；母流程仍需 Owner 在原工作流中明确恢复。</p>
    </div>}
    {review?.status === 'blocked' && <p className="execution-error" role="alert">{continuationErrorMessage(review.blockedReason)}</p>}
    {progressIssue && onOpenTaskProgress && <button className="button" type="button" disabled={blocked}
      onClick={onOpenTaskProgress}>{progressIssue.action}</button>}
    {review?.status === 'reviewable' && <>
      {review.recoveryRequired && <p className="execution-error">上次续作尝试已停止且没有自动重放。请核对当前原会话终态；批准后将封存该尝试，并为剩余工作创建全新请求。</p>}
      {controlledRecovery && <p className="execution-isolation-note">受控巡查续作将沿用原 occurrence、项目和母授权，不创建新巡查或 dispatch。需先显式更新本任务 Native 授权；每次实际模型请求才分别计入母授权与 Native 额度。</p>}
      <p>原请求终态：{continuationReasonLabel(review.review.terminalReason)} · 同一任务、员工和会话已绑定。请核对检查点后决定批准。</p>
      {review.review.originalTurnText && <details className="handoff-help">
        <summary>只读查看原助手回答</summary><pre className="continuation-original-answer">{review.review.originalTurnText}</pre>
        <small>答案摘要：<code>{review.review.originalTurnDigest}</code> · 终态与游标同绑定。</small>
      </details>}
      <div className="execution-isolation-note"><b>{review.review.checkpoint.stage}</b><p>已完成：{review.review.checkpoint.progress}</p>
        {review.review.checkpoint.blockers?.length > 0 && <p>阻塞项：{review.review.checkpoint.blockers.join('；')}</p>}
        <p>下一步：{review.review.checkpoint.nextStep}</p><small>证据：{review.review.checkpoint.evidenceRefs?.join('；') || '无'}</small>
      </div>
      <details className="handoff-help"><summary>查看证据绑定</summary><p>原请求：<code>{review.review.requestId}</code> · Session：<code>{review.review.sessionId}</code></p>
        <p>检查点 v{review.review.checkpointVersion} · 摘要：<code>{review.review.summaryDigest}</code></p></details>
      <button className="button" type="button" disabled={blocked} onClick={reconcileOriginal}>
        {sessionReadbackLabel ?? '只读追读原 Session，核对已发生结果'}
      </button>
      {review.review.originalResultReviewRequired && <label className="handoff-help"><input type="checkbox" checked={confirmOriginalResultReviewed}
        onChange={(event) => setConfirmOriginalResultReviewed(event.target.checked)} disabled={blocked || !originalResultChecked} />我已追读并核对原 Session 的实际结果，确认尚无已保存结果；续作只处理尚未完成的工作。</label>}
      {workflowRecovery && <p className="execution-isolation-note">阶段续作须先显式更新本任务的 Native 授权。若旧授权仍有效，请先撤回；母授权过期或次数不足时，先在原工作流中重新确认剩余阶段。</p>}
      {review.managedSessionChoice?.status === 'unknown' && <fieldset className="handoff-help">
        <legend>选择续作会话方式</legend>
        <label><input type="radio" name={`continuation-session-${handoff.id}`} checked={continuationSessionMode === 'same-session'}
          disabled={blocked || Boolean(receiptId)} onChange={() => { setReceiptId(null); setContinuationSessionMode('same-session'); }} />沿用原 Session（需当前受管会话仍可核验；带入完整授权历史）</label>
        <label><input type="radio" name={`continuation-session-${handoff.id}`} checked={continuationSessionMode === 'governed-new-session'}
          disabled={blocked || Boolean(receiptId)} onChange={() => { setReceiptId(null); setContinuationSessionMode('governed-new-session'); }} />治理后新建受管 Session（只带入已核对的续作包，不复制原会话全文）</label>
      </fieldset>}
      {continuationSessionMode === 'governed-new-session' && <small>续作包与原会话全文分开处理；档案读取仅在下方为本次新 Native 授权单独勾选时允许，默认关闭。</small>}
      {((workflowRecovery && workflowRecovery.nativeRenewed !== true)
        || (controlledRecovery && controlledRecovery.nativeRenewed !== true)
        || (!controlledRecovery && (!authorization || authorization.status !== 'active' || authorization.modelRequests >= authorization.maxModelRequests))
        || managedRecovery?.status === 'unknown')
        && (!review.review.originalResultReviewRequired || confirmOriginalResultReviewed)
        && <NativeTextAuthorizationPanel key={`${handoff.id}-${continuationSessionMode}`} adapter={adapter} handoff={handoff} authorization={authorization} continuation
          continuationSessionMode={continuationSessionMode}
          busy={blocked} formatDate={(value) => new Date(value).toLocaleString()}
          onUpdated={async (value, action) => {
            await onAuthorizationUpdated?.(value);
            setReview(null); setReceiptId(null);
            setMessage(action === 'revocation' ? '已核对当前授权状态，正在重新检查续作证据。' : '新授权已显式签发；正在重新检查证据。');
            await inspect();
          }} />}
      {!receiptId && <button className="button" type="button" disabled={blocked || !continuationAuthorizationReady
        || (review.review.originalResultReviewRequired && (!originalResultChecked || !confirmOriginalResultReviewed))} onClick={approve}>{review.recoveryRequired ? '封存上次尝试并批准新请求' : '批准这次续作'}</button>}
    </>}
    {receiptId && <>
      {!receiptEvidenceMatches && <p role="status">旧批准的证据已变化或暂不可核对。请撤回批准后重新检查。</p>}
      <div className="button-row">
        {receiptEvidenceMatches && <button className="button button-primary" type="button" disabled={blocked} onClick={continueTask}>明确继续</button>}
        <button className="button" type="button" disabled={blocked} onClick={cancel}>撤回批准</button>
      </div>
    </>}
    {working && inspection !== 'loading' && <p role="status">正在等待续作操作回执…</p>}
    {message && inspection !== 'failed' && <p role="status">{message}</p>}
  </section>;
}

function continuationReasonLabel(reason) {
  return ({ completed: '回合已结束，需先核对是否已有结果', aborted: '回合已停止', blocked: '回合被阻断',
    error: '回合报错', 'max-tokens': '达到输出限制', interrupted: '回合已中断', failed: '回合失败' })[reason] ?? '终态未知';
}

function continuationErrorMessage(code) {
  if (code === 'task-continuation-inspect-timeout') return '检查续作条件超过 15 秒。可以在原处重新检查。';
  if (code === 'task-continuation-inspect-incomplete') return '续作条件返回不完整。请重新检查后再决定。';
  const progressIssue = taskContinuationProgressIssue(code);
  if (progressIssue) return progressIssue.message;
  const message = ({
    'task-continuation-owner-required': '只允许已认证的 DSH Owner 操作。',
    'task-continuation-owner-changed': '当前 Owner 身份与批准时不同；请重新检查并批准。',
    'task-continuation-authorization-invalid': '此任务没有有效授权；请在核对结果后明确签发续作授权。',
    'task-continuation-authorization-stale': '授权已过期、撤回或用尽；请在核对结果后明确签发新授权。',
    'task-continuation-authorization-changed': '授权范围或模型路由发生变化；请重新检查、授权和批准。',
    'task-continuation-original-result-review-required': '请只读追读原 Session，核对结果后再确认。',
    'task-continuation-original-result-found': '原 Session 中已找到合法结果；工作台已保存结果并结束此续作流程。',
    'task-continuation-outcome-unknown': '本次操作的结果待核对。请重新检查原会话与续作条件，再决定下一步。',
    'task-continuation-executor-did-not-bind': 'Host 未能确认新请求绑定；状态不确定，不会自动重试。',
    'task-continuation-prompt-not-started': '授权在启动前失效，未发送新请求；请重新核对状态与授权。',
    'ceo-controlled-prompt-intent-authorization-invalid': '授权在启动前失效，未发送新请求；请重新核对状态与授权。',
    'ceo-controlled-interrupted-recovery-requires-bound-parent-review': '此 CEO 巡查任务尚未完成受控续作所需的原结果核对与母授权重绑定，当前已阻止普通任务续作。请先核对原任务结果；不会自动重发。',
    'ceo-controlled-interrupted-recovery-preview-stale': '母授权或巡查绑定已变化；请重新检查原任务和当前授权条件。',
    'ceo-controlled-interrupted-recovery-authorization-stale': '母授权已撤回、过期、用尽或范围变化；请先核对授权状态，无法更新时不要继续此巡查任务。',
    'ceo-controlled-interrupted-recovery-authorization-invalid': '原巡查、项目或 Native 授权绑定无效；请重新检查原任务，工作台不会自动重发。',
    'ceo-controlled-interrupted-recovery-binding-invalid': '当前没有可恢复的同一巡查任务与原结果证据；请重新检查状态，不会创建新巡查。',
    'ceo-controlled-interrupted-recovery-binding-stale': '巡查续作状态已变化；请重新检查后再决定是否继续。',
    'ceo-controlled-budget-model-requests-exhausted': 'CEO 母授权的模型请求额度已用完；不能继续此巡查任务。',
    'ceo-controlled-grant-expired': 'CEO 母授权已过期；不能继续此巡查任务。',
  })[code];
  return message ? `${message}（${code}）` : `当前不能继续；请检查任务状态与授权后重新检查。（${code}）`;
}
