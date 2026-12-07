import React, { useEffect, useRef, useState } from 'react';
import { NativeTextAuthorizationPanel, permissionPresetLabel } from './NativeSessionPanels.jsx';
import { buildTaskContinuationEvidence, taskContinuationProgressIssue } from './task-continuation.mjs';
import { readWithDeadline } from './workspace-read.mjs';

const actionLabels = { approved: '批准续作', cancelled: '撤回批准', started: '启动续作' };

export function TaskContinuationPanel({ adapter, handoff, authorization, busy, onRefresh, onAuthorizationUpdated, onOpenTaskProgress, registerCheck }) {
  const [review, setReview] = useState(null);
  const [receiptId, setReceiptId] = useState(null);
  const [confirmOriginalResultReviewed, setConfirmOriginalResultReviewed] = useState(false);
  const [continuationSessionMode, setContinuationSessionMode] = useState('same-session');
  const [nativeSelection, setNativeSelection] = useState({ workspaceId: '', permissionPreset: '' });
  const [reviewedOriginalEvidenceKey, setReviewedOriginalEvidenceKey] = useState(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [operationBlock, setOperationBlock] = useState(null);
  const [inspection, setInspection] = useState(null);
  const inspectionInFlight = useRef(false);
  const heading = useRef(null);
  const blocked = busy || working;
  const inspectedProgressIssue = review?.status === 'blocked' && !review.outcomeUnknown
    ? taskContinuationProgressIssue(review.blockedReason) : null;
  const progressIssue = operationBlock ?? inspectedProgressIssue;
  const receiptEvidenceMatches = review?.existingReceipt !== receiptId || review?.existingReceiptEvidenceMatches === true;
  const authorizationReady = authorization?.status === 'active' && authorization.modelRequests < authorization.maxModelRequests
    && (!review?.preserveDshFileTools || authorization.allowDshFileTools === true);
  const controlledRecovery = review?.controlledRecovery;
  const workflowRecovery = review?.workflowRecovery;
  const managedRecovery = review?.managedSessionChoice;
  const nativeOptions = review?.nativeSessionSettingsOptions;
  const workspace = nativeOptions?.workspaces.find(item => item.id === nativeSelection.workspaceId);
  const preset = nativeOptions?.permissionPresets.find(item => item.value === nativeSelection.permissionPreset);
  const nativeSelectionReady = !nativeOptions || Boolean(workspace && preset);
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
    setErrorCode('');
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
      setErrorCode(code);
      setOperationBlock(taskContinuationProgressIssue(code));
      setMessage(expectedStatus && error?.name === 'TimeoutError'
        ? `${actionLabels[expectedStatus]}超过 15 秒，结果待核对。请重新检查原会话与续作条件。`
        : continuationErrorMessage(code));
      return null;
    } finally { setWorking(false); }
  };
  const inspect = async (event) => {
    if (inspectionInFlight.current) return null;
    inspectionInFlight.current = true;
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
    inspectionInFlight.current = false;
    setInspection(result ? null : 'failed');
    if (!result) clearReview();
    if (result) {
      setReview(result);
      if (result.existingReceiptStatus === 'approved') {
        setReceiptId(result.existingReceipt);
        if (result.existingNativeSelection) setNativeSelection(result.existingNativeSelection);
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
  useEffect(() => registerCheck?.(handoff.id, () => {
    if (!blocked) void inspect();
  }), [blocked, handoff.id, inspect, registerCheck]);
  const approve = async () => {
    const result = await runAction(() => adapter.approveTaskContinuation({ handoffId: handoff.id,
      expectedEvidence: buildTaskContinuationEvidence(review.review), confirmOriginalResultReviewed, continuationSessionMode,
      ...(nativeOptions ? { nativeSessionSelection: nativeSelection } : {}) }),
      '续作已批准。点「开始续作」后，Agent 才会继续。', 'approved');
    if (result?.receiptId) setReceiptId(result.receiptId);
    else clearReview();
  };
  const continueTask = async () => {
    const result = await runAction(() => adapter.continueTaskContinuation(receiptId), '已发起续作。可在任务详情跟进进度。', 'started');
    clearReview();
    if (result) await onRefresh?.();
  };
  const reconcileOriginal = async () => {
    if (!review?.review?.originalResultReviewRequired) {
      // Read the terminal evidence without finalizing the interrupted task as a failed execution.
      const checked = await inspect();
      if (checked?.status === 'reviewable') setMessage('已核对上次的执行结果。可按下方步骤续作。');
      return;
    }
    const refreshed = await onRefresh?.();
    if (refreshed !== true) {
      setMessage('暂时无法确认上次的执行结果，请先查看任务状态。');
      return;
    }
    setReviewedOriginalEvidenceKey(currentOriginalEvidenceKey);
    clearReview();
    setMessage('已读取上次的执行结果。请重新检查续作条件。');
  };
  const cancel = async () => {
    await runAction(() => adapter.cancelTaskContinuation(receiptId), '已撤回续作批准。', 'cancelled');
    clearReview();
  };
  return <section id={`task-continuation-${handoff.id}`} className="handoff-box" aria-label="人工核对并续作">
    <div className="section-title"><h4 ref={heading} tabIndex={-1}>续作中断任务</h4></div>
    {(!review || (review.status === 'blocked' && !receiptId)) && <div className="history-read-feedback">
      <p>先检查上次是否已有成果，再决定是否继续剩余的工作。</p>
      <button className="button button-primary" type="button" aria-disabled={blocked} onClick={blocked ? undefined : inspect}>
        {inspection === 'failed' ? '重新检查续作条件' : '检查续作条件'}
      </button>
      {inspection === 'loading' && <p role="status">正在检查续作条件…</p>}
      {inspection === 'failed' && message && <p className="execution-error" role="alert">{message}</p>}
    </div>}
    {review?.status === 'original_result_found' && <div className="execution-isolation-note">
      <b>已找回上次的成果</b><p>{review.originalResult.result?.summary ?? '上次的成果已保存到任务详情。'}</p>
      <p>如果这是分工中的一个阶段，可回到原工作流继续安排。</p>
      <details className="handoff-help"><summary>查看成果记录详情</summary>
        <small>回执 <code>{review.originalResult.receiptId}</code> · 摘要 <code>{review.originalResult.sourceEvidenceDigest}</code></small></details>
    </div>}
    {review?.status === 'blocked' && <p className="execution-error" role="alert">{continuationErrorMessage(review.blockedReason)}</p>}
    {progressIssue && onOpenTaskProgress && <button className="button" type="button" disabled={blocked}
      onClick={onOpenTaskProgress}>{progressIssue.action}</button>}
    {review?.status === 'reviewable' && <>
      {review.recoveryRequired && <p className="execution-error">上次续作已停止。核对已有成果后，可以重新批准剩余的工作。</p>}
      {controlledRecovery && <p className="execution-isolation-note">继续原巡查。请先更新本任务的授权，请求次数同时计入巡查额度和本次授权额度。</p>}
      <p>上次执行{continuationReasonLabel(review.review.terminalReason)}。请核对已保存的进展和下一步。</p>
      {review.review.originalTurnText && <details className="handoff-help">
        <summary>查看 Agent 上次的回答</summary><pre className="continuation-original-answer">{review.review.originalTurnText}</pre>
      </details>}
      <div className="execution-isolation-note"><b>{review.review.checkpoint.stage}</b><p>已完成：{review.review.checkpoint.progress}</p>
        {review.review.checkpoint.blockers?.length > 0 && <p>阻塞项：{review.review.checkpoint.blockers.join('；')}</p>}
        <p>下一步：{review.review.checkpoint.nextStep}</p><small>证据：{review.review.checkpoint.evidenceRefs?.join('；') || '无'}</small>
      </div>
      <details className="handoff-help"><summary>查看续作记录详情</summary><p>原请求 <code>{review.review.requestId}</code> · 会话 <code>{review.review.sessionId}</code></p>
        <p>进展记录 v{review.review.checkpointVersion} · 摘要 <code>{review.review.summaryDigest}</code></p>
        {review.review.originalTurnText && <p>原回答摘要 <code>{review.review.originalTurnDigest}</code></p>}</details>
      <button className="button" type="button" disabled={blocked} onClick={reconcileOriginal}>
        核对上次的执行结果
      </button>
      {review.review.originalResultReviewRequired && <label className="handoff-help"><input type="checkbox" checked={confirmOriginalResultReviewed}
        onChange={(event) => setConfirmOriginalResultReviewed(event.target.checked)} disabled={blocked || !originalResultChecked} />我已核对上次的执行情况，确认没有已保存的成果。只继续剩余工作。</label>}
      {workflowRecovery && !workflowRecovery.nativeRenewed && <p className="execution-isolation-note">继续这个阶段需要新授权。请先撤回仍有效的旧授权。如果工作流授权已过期或次数不足，回到原工作流确认剩余阶段。</p>}
      {review.managedSessionChoice?.status === 'unknown' && <fieldset className="handoff-help">
        <legend>选择如何继续</legend>
        <label><input type="radio" name={`continuation-session-${handoff.id}`} checked={continuationSessionMode === 'same-session'}
          disabled={blocked || Boolean(receiptId)} onChange={() => { setReceiptId(null); setContinuationSessionMode('same-session'); }} />继续原会话，使用已授权的历史记录</label>
        <label><input type="radio" name={`continuation-session-${handoff.id}`} checked={continuationSessionMode === 'governed-new-session'}
          disabled={blocked || Boolean(receiptId)} onChange={() => { setReceiptId(null); setContinuationSessionMode('governed-new-session'); }} />在新会话继续，仅带入已核对的接续资料</label>
      </fieldset>}
      {continuationSessionMode === 'governed-new-session' && <small>如需读取协作档案，请在下方的本次授权里勾选。</small>}
      {((workflowRecovery && workflowRecovery.nativeRenewed !== true)
        || (controlledRecovery && controlledRecovery.nativeRenewed !== true)
        || (!controlledRecovery && !authorizationReady)
        || managedRecovery?.status === 'unknown')
        && (!review.review.originalResultReviewRequired || confirmOriginalResultReviewed)
        && <NativeTextAuthorizationPanel key={`${handoff.id}-${continuationSessionMode}`} adapter={adapter} handoff={handoff} authorization={authorization} continuation
          continuationSessionMode={continuationSessionMode} autoPreview={Boolean(workflowRecovery && !workflowRecovery.nativeRenewed)}
          busy={blocked} formatDate={(value) => new Date(value).toLocaleString()}
          onUpdated={async (value, action) => {
            await onAuthorizationUpdated?.(value);
            setReview(null); setReceiptId(null);
            setMessage(action === 'revocation' ? '授权状态已核对，正在重新检查续作条件。' : '已保存授权，正在重新检查续作条件。');
            await inspect();
          }} />}
      {nativeOptions && <fieldset className="handoff-help">
        <legend>新会话的工作区与权限</legend>
        <p>这次续作会使用新会话，接在原任务上，只带入核对过的接续资料。批准后仍须手动开始。</p>
        {review.preserveDshFileTools && <p>文件访问沿用原授权目录。可选的权限不会超过原授权。</p>}
        {receiptId ? <p>已确认：{workspace?.label ?? workspace?.title ?? '工作区已变更'} · {preset ? permissionPresetLabel(preset) : '权限预设已变更'}</p>
          : nativeOptions.workspaces.length && nativeOptions.permissionPresets.length ? <div className="managed-session-choice-fields">
            <label>工作区<select disabled={blocked} value={workspace?.id ?? ''}
              onChange={event => setNativeSelection(current => ({ ...current, workspaceId: event.target.value }))}>
              <option value="">选择工作区</option>
              {nativeOptions.workspaces.map(item => <option key={item.id} value={item.id}>{item.label ?? item.title}</option>)}
            </select></label>
            <label>权限预设<select disabled={blocked} value={preset?.value ?? ''}
              onChange={event => setNativeSelection(current => ({ ...current, permissionPreset: event.target.value }))}>
              <option value="">选择权限预设</option>
              {nativeOptions.permissionPresets.map(item => <option key={item.value} value={item.value}>{permissionPresetLabel(item)}</option>)}
            </select></label>
          </div> : <p>当前没有可用于续作的工作区或权限预设。</p>}
      </fieldset>}
      {!receiptId && <button className={continuationAuthorizationReady && nativeSelectionReady ? 'button button-primary' : 'button'} type="button" disabled={blocked || !continuationAuthorizationReady || !nativeSelectionReady
        || (review.review.originalResultReviewRequired && (!originalResultChecked || !confirmOriginalResultReviewed))} onClick={approve}>{review.recoveryRequired ? '结束上次尝试并批准续作' : '批准这次续作'}</button>}
    </>}
    {receiptId && <>
      {!receiptEvidenceMatches && <p role="status">旧批准的证据已变化或暂不可核对。请撤回批准后重新检查。</p>}
      <div className="button-row">
        {receiptEvidenceMatches && <button className="button button-primary" type="button" disabled={blocked} onClick={continueTask}>开始续作</button>}
        <button className="button" type="button" disabled={blocked} onClick={cancel}>撤回批准</button>
      </div>
    </>}
    {working && inspection !== 'loading' && <p role="status">正在处理续作…</p>}
    {message && inspection !== 'failed' && <p role="status">{message}</p>}
    {(errorCode || review?.blockedReason) && <details className="handoff-help"><summary>查看问题详情</summary>
      <code>{errorCode || review.blockedReason}</code></details>}
  </section>;
}

function continuationReasonLabel(reason) {
  return ({ completed: '已结束', aborted: '已停止', blocked: '受阻',
    error: '遇到错误', 'max-tokens': '达到输出限制', interrupted: '已中断', failed: '失败' })[reason] ?? '状态待确认';
}

function continuationErrorMessage(code) {
  if (code === 'task-continuation-inspect-timeout') return '检查续作条件超过 15 秒。可以在原处重新检查。';
  if (code === 'task-continuation-inspect-incomplete') return '暂时无法确认能否续作，请重新检查。';
  const progressIssue = taskContinuationProgressIssue(code);
  if (progressIssue) return progressIssue.message;
  const message = ({
    'task-continuation-owner-required': '请用工作台管理员身份继续。',
    'task-continuation-owner-changed': '当前身份与批准时不同。请重新检查并批准。',
    'task-continuation-authorization-invalid': '此任务需要续作授权。请先核对上次的成果，再填写本次授权。',
    'task-continuation-authorization-stale': '授权已过期、撤回或用尽。请在核对成果后更新授权。',
    'task-continuation-authorization-changed': '授权范围或使用的模型已改变。请重新检查、授权和批准。',
    'goal-workflow-continuation-file-recovery-scope-changed': '原 DSH 会话的工作区或权限已变化，请核对原会话和原目录后再续作。',
    'continuation-native-session-settings-reselection-required': '在新会话继续前，需要重新选择 DSH 工作区和权限预设。请检查当前 DSH 是否提供可用设置，再核对原任务。',
    'continuation-native-session-settings-changed': '工作区、权限预设或原会话已变化。请重新检查续作条件和批准状态。',
    'continuation-native-file-scope-reselection-unavailable': '暂时无法核对这项任务的原文件权限。请返回原任务查看授权和已有成果。',
    'continuation-native-file-selection-outside-scope': '请选择与原授权指向同一目录的工作区，并选原权限或更严格的权限。',
    'continuation-native-file-authorization-required': '请先保存沿用原文件权限范围的续作授权。',
    'continuation-native-file-authorization-revoked': '原文件授权已撤回，无法沿用。可返回原任务核对已保存的进展和成果。',
    'continuation-native-full-access-unavailable': '续作请选择「仅可查看」或「工作区内修改」。',
    'dsh-native-session-settings-unavailable': '暂时无法读取 DSH 工作区或权限，请重新检查续作条件。',
    'dsh-native-workspace-unavailable': '所选工作区已不可用，请重新检查后选择可用的工作区。',
    'dsh-native-permission-preset-unavailable': '所选权限预设已不可用，请重新检查后选择可用的权限预设。',
    'task-continuation-original-result-review-required': '请核对上次的执行结果后再确认。',
    'task-continuation-original-result-found': '已找回并保存上次的成果，可在任务详情查看。',
    'task-continuation-outcome-unknown': '本次操作的结果待核对。请重新检查原会话与续作条件，再决定下一步。',
    'task-continuation-executor-did-not-bind': '暂时无法确认续作是否启动。请先查看任务状态。',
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
  return message ?? '暂时无法继续。请查看任务状态和授权，然后重新检查续作条件。';
}
