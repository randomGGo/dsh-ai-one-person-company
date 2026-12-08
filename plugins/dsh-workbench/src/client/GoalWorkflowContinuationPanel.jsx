import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { describeTodoActivity, taskGoalPreview } from './workspace-navigation.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { executionStatusText } from './actions.mjs';

const statusText = {
  active: '授权有效，按计划推进', paused: '已暂停', complete: '计划阶段已完成', cancelled: '已取消', revoked: '已撤回',
  expired: '授权已过期', 'budget-exhausted': '模型请求上限已用完', 'dispatch-limit-reached': '派发上限已用完', 'unknown-result': '结果未知，需先核对原任务',
  'controlled-wait': '受控Native收尾请求失败，等待核对续作',
  planned: '待启动', dispatched: '执行中或待审查', submitted: '等待独立审查', accepted: '已通过独立审查',
  running: '运行中', queued: '等待启动', completed: '已完成', failed: '失败', interrupted: '结果未知', unknown: '结果未知',
};

function usesPriorStageBinding(step) {
  return ['accepted', 'dispatched', 'submitted'].includes(step.status);
}

function defaultAssignments(workflow, handoff, grant) {
  const bound = new Map((grant?.policy?.plan ?? []).map(step => [step.id, step]));
  return {
    assigneeAgentIds: Object.fromEntries(workflow.steps.map((step) => [step.id,
      (usesPriorStageBinding(step) ? bound.get(step.id)?.assigneeId : null) ?? step.assigneeId ?? handoff.agentId])),
    reviewerAgentIds: Object.fromEntries(workflow.steps.map((step) => [step.id,
      (usesPriorStageBinding(step) ? bound.get(step.id)?.reviewerAgentId : null) ?? step.reviewerAgentId ?? ''])),
  };
}

function integerInRange(value, min, max) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max;
}

const previewErrorHints = {
  'goal-workflow-continuation-reviewer-required': '请为每个阶段选择不同的执行人和独立复核人。',
  'goal-workflow-continuation-participant-unavailable': '所选 Agent 已停用或不属于当前项目，请重新选择。',
  'goal-workflow-continuation-route-unavailable': '有参与者的模型线路不可用，请在 Agent 设置中核对。',
  'goal-workflow-continuation-accepted-stage-binding-missing': '已有阶段缺少连续推进绑定，请在对应工作流步骤中处理。',
  'goal-workflow-continuation-plan-unsupported': '当前计划含无法加入连续推进的阶段，请核对步骤的执行类型和状态。',
  'goal-workflow-required-files-workspace-required': '计划中有必交文件，请选择文件工作区及权限预设。',
  'needs-file-workspace': '该业务的工作区授权已变化，请重新选择工作区。',
};

const issueRejections = {
  'goal-workflow-continuation-preview-stale': '授权范围已变化。已保留表单，请重新预览后再确认。',
  'goal-workflow-continuation-bounds-invalid': '宿主核对时发现额度已变化。请重新预览后检查允许范围。',
  'needs-file-workspace': previewErrorHints['needs-file-workspace'],
};

function matchesAuthorizationReceipt(receipt, attempt) {
  const { input, previousGrantId } = attempt;
  return typeof receipt?.grantId === 'string' && receipt.grantId && receipt.grantId !== previousGrantId && typeof receipt.status === 'string'
    && receipt.handoffId === input.handoffId && receipt.policy?.previewDigest === input.expectedPreviewDigest
    && receipt.expiresAt === input.expiresAt && receipt.maxDispatches === input.maxDispatches
    && receipt.maxModelRequests === input.maxModelRequests;
}

function authorizationPending(attempt) {
  return ['submitting', 'unconfirmed', 'checking'].includes(attempt?.phase);
}

export function workflowDecisionEffectLabel(effect) {
  return effect === 'continue' ? '答复后继续现有授权范围内的工作流'
    : effect === 'stay_paused' ? '答复后保持暂停，不自动推进' : 'Host 未提供确定的答复后动作';
}

export function workflowDecisionWaitMessage(decision) {
  return {
    'waiting-finalization': '本轮正在收尾，结束后可答复。',
    'waiting-user': decision.answerReady === true ? '本轮已可靠完成，可以答复。' : '等待宿主确认原任务结果，当前不能答复。',
    'waiting-external': '等待你核实外部条件；Host 不会自动检查外部系统。',
    'result-unknown': '本轮结果未知，请先核对原任务结果。',
    'binding-review': '原确认的任务、轮次或授权需要核对。此记录目前无法答复，工作流仍在等待处理。',
    failed: '本轮执行失败，请先核对原任务。',
    cancelled: '本轮已取消，请先核对原任务。',
  }[decision.waitState];
}

export function WorkflowDecisionResult({ summary }) {
  const text = typeof summary === 'string' ? summary.trim() : '';
  if (!text) return null;
  const compact = text.replace(/\s+/gu, ' ');
  const preview = taskGoalPreview(compact);
  if (preview === text) return <small>当前结果：{summary}</small>;
  return <>
    <small className="workflow-decision-result-preview">当前结果：{preview}</small>
    <details className="workflow-decision-result">
      <summary>查看完整结果</summary>
      <p>{summary}</p>
    </details>
  </>;
}

function externalWaitReceipt(decision) {
  const receipt = decision?.conditionReceipt;
  return receipt && receipt.decisionId === decision.decisionId && receipt.version === decision.version
    && receipt.optionId === 'waiting' && receipt.outcome === 'condition-not-satisfied' ? receipt : null;
}

export function GoalWorkflowContinuationPanel({ adapter, handoff, workflow, agents, decisionCapability = false, busy = false, onViewHandoff,
  issueAttempts, onIssueChange, onUpdated = () => {}, ceoWorkspaceRequired = false, ceoBudgetRequired = false }) {
  const fileWriteSteps = workflow.steps.filter(step => step.executionKind === 'file_write');
  const requiredFiles = fileWriteSteps.flatMap(step => step.requiredFiles ?? []);
  const requiresFileWorkspace = ceoWorkspaceRequired || fileWriteSteps.length > 0;
  const boundsHintId = useId();
  const localIssueAttempts = useRef(new Map());
  const [, refreshLocalIssue] = useState(0);
  const attempts = issueAttempts ?? localIssueAttempts.current;
  const issueState = attempts.get(handoff.id);
  const issueLocked = authorizationPending(issueState);
  const issueScope = useRef(null);
  const seenIssueReceipt = useRef(null);
  const checkIssueControl = useRef(null);
  const [grant, setGrant] = useState(undefined);
  const [preview, setPreview] = useState(null);
  const [previewRead, setPreviewRead] = useState({ pending: false, error: '' });
  const [assignments, setAssignments] = useState(() => defaultAssignments(workflow, handoff));
  const [ttlMinutes, setTtlMinutes] = useState('60');
  const [maxModelRequests, setMaxModelRequests] = useState(() => ceoWorkspaceRequired ? '8' : '');
  const [maxDispatches, setMaxDispatches] = useState('');
  const [fileToolsEnabled, setFileToolsEnabled] = useState(requiresFileWorkspace);
  const [fileOptions, setFileOptions] = useState(null);
  const [selectedWorkspaceId, setWorkspaceId] = useState('');
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const workspacePickerAnchor = useRef(null);
  const [selectedPermissionPreset, setPermissionPreset] = useState('');
  const [useRememberedWorkspace, setUseRememberedWorkspace] = useState(true);
  const [rememberProjectWorkspace, setRememberProjectWorkspace] = useState(false);
  const [projectWorkspaceScope, setProjectWorkspaceScope] = useState(null);
  const [projectWorkspaceBusy, setProjectWorkspaceBusy] = useState(false);
  const [projectWorkspaceError, setProjectWorkspaceError] = useState('');
  const [fileOptionsLoading, setFileOptionsLoading] = useState(false);
  const [fileOptionsError, setFileOptionsError] = useState('');
  const fileWorkspaceControl = useRef(null);
  const fileOptionsRetryFocus = useRef(null);
  const fileOptionsRequest = useRef(0);
  const previewRequest = useRef(0);
  const previewController = useRef(null);
  const invalidatePreview = () => {
    previewRequest.current += 1;
    previewController.current?.abort();
    previewController.current = null;
    setPreview(null);
    setPreviewRead({ pending: false, error: '' });
  };
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const stageRequest = useRef(null);
  const [error, setError] = useState('');
  const [renewing, setRenewing] = useState(false);
  const statusRefreshControl = useRef(null);
  const restoreStatusFocus = useRef(false);
  const dismissedOwnerReturn = useRef(null);
  const [refreshingGrant, setRefreshingGrant] = useState(false);
  const [decisionAnswers, setDecisionAnswers] = useState({});
  const [answeringDecision, setAnsweringDecision] = useState(null);
  const [decisionContinuationError, setDecisionContinuationError] = useState('');
  const answeringDecisionLock = useRef(false);
  const readGrant = (controller) => readWithDeadline(() => adapter.getGoalWorkflowContinuation(handoff.id), controller);

  useEffect(() => {
    issueScope.current = {};
    seenIssueReceipt.current = issueState?.receipt;
    return () => { issueScope.current = null; };
  }, [adapter, handoff.id]);

  useEffect(() => {
    invalidatePreview();
    setGrant(undefined);
    setRenewing(false);
    setRefreshingGrant(false);
    setAssignments(defaultAssignments(workflow, handoff));
    setFileToolsEnabled(requiresFileWorkspace); setFileOptions(null); setWorkspaceId(''); setPermissionPreset('');
    setMaxModelRequests(ceoWorkspaceRequired ? '8' : ''); setMaxDispatches('');
    setRememberProjectWorkspace(false);
    setUseRememberedWorkspace(true);
    setFileOptionsLoading(false); setFileOptionsError('');
    setWorkspacePickerOpen(false);
    void refreshStatus();
    return () => {
      const pending = stageRequest.current;
      stageRequest.current = null;
      pending?.abort();
      fileOptionsRequest.current += 1;
      previewRequest.current += 1;
      previewController.current?.abort();
      previewController.current = null;
    };
  }, [adapter, handoff.id, workflow, ceoWorkspaceRequired, ceoBudgetRequired]);

  useEffect(() => {
    let current = true;
    setProjectWorkspaceScope(null);
    setProjectWorkspaceError('');
    const cardId = handoff.snapshot?.card?.id;
    if (!cardId || typeof adapter.getCeoProjectWorkspace !== 'function') return () => { current = false; };
    void readWithDeadline(() => adapter.getCeoProjectWorkspace({ cardId }))
      .then(value => { if (current) setProjectWorkspaceScope(value); })
      .catch(() => { if (current) setProjectWorkspaceError('无法读取该业务的工作区授权状态。'); });
    return () => { current = false; };
  }, [adapter, handoff.id, handoff.snapshot?.card?.id]);

  useEffect(() => {
    if (!issueState?.receipt || seenIssueReceipt.current === issueState.receipt) return;
    seenIssueReceipt.current = issueState.receipt;
    const pending = stageRequest.current;
    stageRequest.current = null;
    pending?.abort();
    setLoading(false);
    setReadError('');
    setGrant(issueState.receipt);
    setRenewing(false);
    invalidatePreview();
  }, [issueState?.receipt]);

  useLayoutEffect(() => {
    const origin = issueState?.control;
    if (issueState?.phase !== 'unconfirmed' || !origin) return;
    issueState.control = null;
    if (origin.ownerDocument.activeElement === origin) checkIssueControl.current?.focus();
  }, [issueState?.phase]);

  const act = async (work) => {
    setError('');
    try {
      const value = await work();
      setGrant(value?.grantId ? value : await readGrant());
      invalidatePreview();
      setRenewing(false);
      await onUpdated();
    } catch (reason) { setError(reason?.message ?? '操作失败；请刷新后核对状态'); }
  };

  async function refreshStatus() {
    if (stageRequest.current) return;
    const controller = new AbortController();
    stageRequest.current = controller;
    setLoading(true);
    setReadError('');
    setError('');
    try {
      const latest = await readGrant(controller);
      if (stageRequest.current !== controller) return;
      if (latest !== null && (typeof latest?.status !== 'string' || latest.handoffId && latest.handoffId !== handoff.id)) {
        throw new Error('授权状态回执无效');
      }
      setGrant(latest);
      refreshDecisionContinuationNotice(latest);
    } catch (reason) {
      if (stageRequest.current === controller) setReadError(reason?.name === 'TimeoutError' ? '授权状态读取超过 15 秒。' : '授权状态读取失败。');
    } finally {
      if (stageRequest.current === controller) { stageRequest.current = null; setLoading(false); }
    }
  }

  const beginRenewal = async () => {
    const request = ++previewRequest.current;
    setPreview(null);
    setError('');
    setRefreshingGrant(true);
    try {
      const latest = await readGrant();
      if (request !== previewRequest.current) return;
      if (!latest?.grantId) throw new Error('未能读取续签所需的最新授权和累计用量');
      setGrant(latest);
      setAssignments(defaultAssignments(workflow, handoff, latest));
      setRenewing(true);
    } catch (reason) {
      if (request === previewRequest.current) setError(`续签前未能刷新最新授权和累计用量；仍保留上次读取状态，未重置额度。${reason?.message ? ` ${reason.message}` : ''}`);
    } finally {
      if (request === previewRequest.current) setRefreshingGrant(false);
    }
  };

  const refreshDecisionContinuationNotice = (latest, hadContinuationError = Boolean(decisionContinuationError)) => {
    if (!hadContinuationError) return;
    if (['active','complete'].includes(latest?.status) && !latest.reason) {
      setDecisionContinuationError('');
    } else {
      setDecisionContinuationError(latest?.reason
        ? `当前阻塞原因：${latest.reason}`
        : `工作流当前状态：${statusText[latest?.status] ?? latest?.status ?? '未知'}；请核对阶段状态`);
    }
  };

  const makePreview = async () => {
    if (previewController.current) return;
    const request = ++previewRequest.current;
    const controller = new AbortController();
    previewController.current = controller;
    setPreview(null);
    setPreviewRead({ pending: true, error: '' });
    setError('');
    try {
      const value = await readWithDeadline(() => adapter.previewGoalWorkflowContinuation({ handoffId: handoff.id,
        assigneeAgentIds: assignments.assigneeAgentIds, reviewerAgentIds: assignments.reviewerAgentIds,
        ...(fileToolsEnabled ? { fileTools: { workspaceId, permissionPreset } } : {}),
        ...(rememberedWorkspace ? { rememberedWorkspaceScopeId: rememberedWorkspace.scopeId } : {}) }), controller);
      if (request !== previewRequest.current) return;
      if (!value?.previewDigest || !value.participants || !Number.isSafeInteger(value.maxDispatches)
        || value.rootHandoffId && value.rootHandoffId !== handoff.id) {
        throw new Error('授权预览回执无效');
      }
      setPreview(value);
      const usedDispatches = value.usedDispatches ?? grant?.dispatches ?? 0;
      if (value.recoveredTextRework) setMaxModelRequests(String(Math.min(100, value.usedModelRequests + 4)));
      else if (automaticTextRenewal && value.ownerReturnedTextSteps?.length === 1
        && value.maxDispatches - usedDispatches === 2 && Number.isSafeInteger(value.usedModelRequests)
        && value.usedModelRequests >= 0 && value.usedModelRequests + 2 <= 100) {
        setMaxModelRequests(current => current || String(value.usedModelRequests + 2));
      }
      if ((ceoBudgetRequired || automaticTextRenewal) && Number.isSafeInteger(value.recommendedModelRequests)) {
        setMaxModelRequests(current => current || String(value.recommendedModelRequests));
      }
      setMaxDispatches((current) => Number.isSafeInteger(Number(current)) && Number(current) > usedDispatches
        && Number(current) <= value.maxDispatches ? current : String(value.maxDispatches));
    } catch (reason) {
      if (request === previewRequest.current) {
        if (reason?.message === 'needs-file-workspace') setProjectWorkspaceScope(null);
        setPreviewRead({ pending: false, error: reason?.name === 'TimeoutError'
          ? '预览授权范围超过 15 秒。已保留表单，可原位重试。'
          : `预览授权范围失败。${previewErrorHints[reason?.message] ?? '已保留表单，可原位重试。'}` });
      }
    } finally {
      if (previewController.current === controller) {
        previewController.current = null;
        setPreviewRead((state) => state.pending ? { ...state, pending: false } : state);
      }
    }
  };

  const showIssue = (attempt, phase, message, receipt) => {
    attempt.phase = phase;
    attempt.message = message;
    attempt.receipt = receipt;
    if (!authorizationPending(attempt)) attempt.control = null;
    if (onIssueChange) onIssueChange();
    else refreshLocalIssue((value) => value + 1);
  };

  const runIssue = async (attempt, checking) => {
    const scope = issueScope.current;
    showIssue(attempt, checking ? 'checking' : 'submitting', checking ? '正在核对本次授权…' : '正在提交授权，请稍候…');
    try {
      const receipt = checking ? await readGrant() : await readWithDeadline(() => adapter.issueGoalWorkflowContinuation(attempt.input));
      if (attempts.get(handoff.id) !== attempt) return;
      if (!matchesAuthorizationReceipt(receipt, attempt)) {
        showIssue(attempt, 'unconfirmed', checking ? '暂未查到本次授权。请稍后再次核对。' : '授权结果待核对。请先读取本次授权记录。');
        return;
      }
      let message = checking ? '已核对本次授权已记录。请查看阶段状态。' : '本次授权已记录。请查看阶段状态。';
      if (!checking && attempt.rememberProjectWorkspace && attempt.input.fileTools?.permissionPreset === 'workspace-write') {
        try {
          const scope = await adapter.approveCeoProjectWorkspace({ cardId: handoff.snapshot?.card?.id,
            sourceHandoffId: handoff.id, sourceGrantId: receipt.grantId, expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000 });
          setProjectWorkspaceScope(scope);
          message = '本次授权已记录；已记住此业务的工作区 7 天，可随时撤销。';
        } catch {
          message = '本次授权已记录；记住工作区失败。当前任务授权有效，可在下次授权时重试。';
        }
      }
      showIssue(attempt, 'recorded', message, receipt);
      if (issueScope.current === scope) {
        try { await onUpdated(); }
        catch {
          if (attempts.get(handoff.id) === attempt) showIssue(attempt, 'recorded', '本次授权已记录。工作台刷新失败，可重新读取阶段状态。', receipt);
        }
      }
    } catch (reason) {
      if (attempts.get(handoff.id) !== attempt) return;
      const rejection = !checking && issueRejections[reason?.message];
      if (rejection) {
        if (issueScope.current === scope) {
          invalidatePreview();
          if (reason.message === 'needs-file-workspace') setProjectWorkspaceScope(null);
        }
        showIssue(attempt, 'rejected', rejection);
      } else {
        showIssue(attempt, 'unconfirmed', checking ? '暂时无法核对本次授权。请重试读取。' : '授权结果待核对。请先读取本次授权记录。');
      }
    }
  };

  const issue = (event) => {
    if (!preview || busy || !previewInputsReady || invalidTtl || invalidModelRequests || invalidDispatches || authorizationPending(attempts.get(handoff.id))) return;
    const input = { handoffId: handoff.id, assigneeAgentIds: assignments.assigneeAgentIds, reviewerAgentIds: assignments.reviewerAgentIds,
      ...(fileToolsEnabled ? { fileTools: { workspaceId, permissionPreset } } : {}),
      ...(rememberedWorkspace ? { rememberedWorkspaceScopeId: rememberedWorkspace.scopeId } : {}),
      expectedPreviewDigest: preview.previewDigest,
      expiresAt: Math.min(Date.now() + Number(ttlMinutes) * 60_000, rememberedWorkspace?.expiresAt ?? Infinity),
      maxModelRequests: Number(maxModelRequests), maxDispatches: Number(maxDispatches) };
    const attempt = { input, previousGrantId: preview.previousGrant?.grantId ?? grant?.grantId, control: event?.currentTarget,
      rememberProjectWorkspace };
    attempts.set(handoff.id, attempt);
    setError('');
    return runIssue(attempt, false);
  };

  const chooseFileTools = async (enabled, retryControl, pickedWorkspaceId) => {
    const request = ++fileOptionsRequest.current;
    setFileToolsEnabled(enabled);
    invalidatePreview();
    setFileOptions(null);
    setWorkspaceId('');
    setPermissionPreset('');
    setFileOptionsLoading(enabled);
    setFileOptionsError('');
    if (!enabled) return;
    try {
      if (typeof adapter.getManagedSessionReuseChoice !== 'function') throw new Error('当前Host未提供DSH工作区和权限选择');
      const choice = await readWithDeadline(() => adapter.getManagedSessionReuseChoice(handoff.id));
      if (request !== fileOptionsRequest.current) return;
      const options = choice?.nativeSessionSettingsOptions ?? null;
      if (options?.workspaces?.length && options?.permissionPresets?.length && retryControl && retryControl.ownerDocument.activeElement === retryControl) {
        fileOptionsRetryFocus.current = request;
      }
      setFileOptions(options);
      if (pickedWorkspaceId) {
        if (options?.workspaces?.some(item => item.id === pickedWorkspaceId)) setWorkspaceId(pickedWorkspaceId);
        else setFileOptionsError('尚未读到所选 DSH 工作区，请重新选择。');
      }
      if (requiresFileWorkspace && options?.permissionPresets?.some(item => item.value === 'workspace-write')) {
        setPermissionPreset('workspace-write');
      }
    } catch (reason) {
      if (request === fileOptionsRequest.current) setFileOptionsError(reason?.name === 'TimeoutError'
        ? '工作区与权限选项读取超过 15 秒。' : '工作区与权限选项读取失败。');
    } finally {
      if (request === fileOptionsRequest.current) setFileOptionsLoading(false);
    }
  };

  useEffect(() => {
    if (requiresFileWorkspace) void chooseFileTools(true);
  }, [adapter, handoff.id, workflow, requiresFileWorkspace]);

  const answerDecision = async (decision) => {
    const selection = decisionAnswers[decision.decisionId];
    const optionId = selection?.version === decision.version ? selection.optionId : null;
    if (!optionId || decision.status !== 'pending_user' || decision.answerReady !== true || answeringDecisionLock.current) return;
    answeringDecisionLock.current = true;
    setAnsweringDecision(decision.decisionId);
    setError('');
    try {
      const saved = await adapter.answerGoalWorkflowDecision({ decisionId: decision.decisionId, expectedVersion: decision.version, optionId });
      const continuationError = saved?.continuationError
        ? typeof saved.continuationError === 'string' ? saved.continuationError : saved.continuationError.message ?? saved.continuationError.code ?? '未提供原因'
        : '';
      setDecisionContinuationError(continuationError);
      if (saved?.decision) {
        setGrant((value) => ({ ...value, decisions: (value?.decisions ?? []).map((item) => item.decisionId === saved.decision.decisionId ? saved.decision : item) }));
      }
      setDecisionAnswers((value) => { const next = { ...value }; delete next[decision.decisionId]; return next; });
      try {
        const latest = await readGrant();
        setGrant(latest);
        refreshDecisionContinuationNotice(latest, Boolean(continuationError));
        await onUpdated();
      } catch (reason) {
        setError(`答案已记录，但读取最新工作流状态失败：${reason?.message ?? '请刷新后核对'}`);
      }
    } catch (reason) {
      try {
        const latest = await readGrant();
        setGrant(latest);
        const current = latest?.decisions?.find((item) => item.decisionId === decision.decisionId && item.version === decision.version);
        const answerSaved = current?.status === 'answered' && current.answer?.optionId === optionId;
        const waitingSaved = externalWaitReceipt(current)?.optionId === optionId;
        if (answerSaved || waitingSaved) {
          setDecisionAnswers((value) => { const next = { ...value }; delete next[decision.decisionId]; return next; });
          refreshDecisionContinuationNotice(latest);
          try { await onUpdated(); } catch { setError('已查回答复回执，工作台刷新失败，可重新读取阶段状态。'); }
          return;
        }
      } catch { /* Keep the previous selection if a receipt cannot be read. */ }
      setError(`本次答复结果待核对。可刷新阶段状态，原选项已保留。${reason?.message ? ` ${reason.message}` : ''}`);
    } finally {
      answeringDecisionLock.current = false;
      setAnsweringDecision(null);
    }
  };

  const eligible = agents.filter((agent) => agent.status === 'enabled'
    && (agent.projectName === null || agent.projectName === handoff.snapshot.card?.projectName));
  const eligibleIds = new Set(eligible.map(agent => agent.id));
  const priorStages = new Map((grant?.policy?.plan ?? []).map(step => [step.id, step]));
  const incompatibleStage = workflow.steps.find(step => usesPriorStageBinding(step) && !priorStages.has(step.id));
  const unsupportedStage = workflow.steps.find(step => !['local_text', 'file_write'].includes(step.executionKind ?? 'local_text')
    || !['planned', 'rework', 'accepted', 'dispatched', 'submitted'].includes(step.status));
  const canConfigureNew = grant === null && !incompatibleStage && !unsupportedStage && !renewing;
  const rememberedWorkspace = ceoBudgetRequired && requiresFileWorkspace && canConfigureNew && useRememberedWorkspace
    && projectWorkspaceScope?.cardId === handoff.snapshot?.card?.id && projectWorkspaceScope?.expiresAt > Date.now()
    && fileOptions?.workspaces?.some(item => item.id === projectWorkspaceScope.selection.workspaceId)
    && fileOptions?.permissionPresets?.some(item => item.value === projectWorkspaceScope.selection.permissionPreset)
    ? projectWorkspaceScope : null;
  const workspaceId = rememberedWorkspace?.selection.workspaceId ?? selectedWorkspaceId;
  const permissionPreset = rememberedWorkspace?.selection.permissionPreset ?? selectedPermissionPreset;
  const compactSetup = canConfigureNew && !loading && !readError && !issueState && !error;
  const missingRoles = workflow.steps.some(step => {
    if (usesPriorStageBinding(step)) return false;
    const executor = assignments.assigneeAgentIds[step.id];
    const reviewer = assignments.reviewerAgentIds[step.id];
    return !eligibleIds.has(executor) || !eligibleIds.has(reviewer) || executor === reviewer;
  });
  const stageTitles = new Map(workflow.steps.map((step, index) => [step.id, { title: step.title, number: index + 1 }]));
  const participantName = id => agents.find(agent => agent.id === id)?.name ?? id ?? '未记录';
  const reworkNeedsAuthorization = grant?.status === 'paused'
    && ['independent-review-did-not-accept', 'independent-review-requested-rework', 'routine-rework-budget-insufficient',
      'routine-rework-scope-changed', 'model-request-budget-exhausted', 'dispatch-budget-exhausted', 'owner-delivery-returned'].includes(grant.reason)
    && workflow.steps.some(step => step.status === 'rework');
  const textReviewRecovered = grant?.reason === 'failed-review-recovery-finished' && grant.policy?.failedReviewRecovery?.textOnly
    && workflow.steps.some(step => step.status === 'accepted' && step.review?.reviewTask?.handoffId === grant.policy.failedReviewRecovery.handoffId);
  const recoveredTextRework = grant?.status === 'paused' && ['independent-review-did-not-accept', 'owner-delivery-returned'].includes(grant.reason)
    && grant.policy?.failedReviewRecovery?.textOnly && workflow.steps.filter(step => step.status !== 'accepted').length === 1
    && workflow.steps.some(step => step.status === 'rework' && step.review?.decision === 'rework'
      && (step.review.ownerDeliveryReturn && grant.reason === 'owner-delivery-returned' ? step.review.history?.at(-1) : step.review)
        ?.reviewTask?.handoffId === grant.policy.failedReviewRecovery.handoffId);
  const stageBusy = busy || issueLocked || loading || refreshingGrant || Boolean(answeringDecision);
  const stageActionsDisabled = stageBusy || Boolean(readError);
  const formBusy = busy || issueLocked;
  const fileChoicesAvailable = Boolean(fileOptions?.workspaces?.length && fileOptions?.permissionPresets?.length);
  const canPreviewTextRenewal = (recoveredTextRework || grant?.reason === 'owner-delivery-returned'
    || grant?.reason === 'independent-review-did-not-accept'
      && workflow.steps.some(step => step.status === 'rework' && step.review?.reviewedBy?.source === 'owner')
    || ['dispatch-budget-exhausted','model-request-budget-exhausted'].includes(grant?.reason)
      && workflow.steps.some(step => step.status === 'rework' && step.review?.reviewedBy?.source === 'agent' && step.review?.reviewTask?.handoffId))
    && (grant.policy?.finalTextReview === true || grant.policy?.routineRework?.finalTextReview === true)
    && !grant.policy?.fileTools && !requiresFileWorkspace && !fileToolsEnabled && !incompatibleStage && !unsupportedStage
    && workflow.steps.filter(step => step.status !== 'accepted').length === 1
    && workflow.steps.some(step => step.status === 'rework' && step.executionKind === 'local_text');
  const prepareOwnerReturn = canPreviewTextRenewal && grant.reason === 'owner-delivery-returned' && grant.grantId
    && ['paused', 'failed-result'].includes(grant.status)
    && !grant.decisions?.some(decision => decision.status === 'pending_user' || decision.needsBindingReview);
  useEffect(() => {
    if (!prepareOwnerReturn || renewing || stageActionsDisabled || dismissedOwnerReturn.current === grant.grantId) return;
    setAssignments(defaultAssignments(workflow, handoff, grant));
    setRenewing(true);
  }, [prepareOwnerReturn, renewing, stageActionsDisabled, grant, workflow, handoff]);
  const automaticTextRenewal = renewing && canPreviewTextRenewal;
  const automaticPreview = ((ceoWorkspaceRequired || ceoBudgetRequired) && canConfigureNew) || automaticTextRenewal;
  const previewInputsReady = !loading && !readError && !fileOptionsLoading && !missingRoles
    && (!fileToolsEnabled || fileChoicesAvailable && workspaceId && permissionPreset);
  useEffect(() => {
    if (automaticPreview && previewInputsReady) void makePreview();
  }, [automaticPreview, previewInputsReady, assignments, workspaceId, permissionPreset, rememberedWorkspace?.scopeId]);
  const minModelRequests = (preview?.usedModelRequests ?? grant?.modelRequests ?? 0) + 1;
  const minDispatches = (preview?.usedDispatches ?? grant?.dispatches ?? 0) + 1;
  const maxPreviewDispatches = preview?.maxDispatches ?? workflow.steps.length * 2;
  const invalidTtl = !integerInRange(ttlMinutes, 1, 43200);
  const invalidModelRequests = !integerInRange(maxModelRequests, minModelRequests, 100);
  const invalidDispatches = !integerInRange(maxDispatches, minDispatches, maxPreviewDispatches);
  const plannedParticipants = !missingRoles;
  const [participantsOpen, setParticipantsOpen] = useState(null);
  const plannedParticipantSummary = workflow.steps.map((step, index) => `阶段 ${index + 1}：${participantName(assignments.assigneeAgentIds[step.id])} 执行，${participantName(assignments.reviewerAgentIds[step.id])} 复核`).join('；');
  useLayoutEffect(() => {
    if (!fileChoicesAvailable || busy || fileOptionsRetryFocus.current !== fileOptionsRequest.current) return;
    fileOptionsRetryFocus.current = null;
    const control = fileWorkspaceControl.current;
    if (control && control.ownerDocument.activeElement === control.ownerDocument.body) control.focus();
  }, [busy, fileChoicesAvailable]);
  useLayoutEffect(() => {
    if (renewing || !restoreStatusFocus.current) return;
    restoreStatusFocus.current = false;
    statusRefreshControl.current?.focus();
  }, [renewing]);
  return <section className={`goal-workflow-continuation${compactSetup ? ' continuation-setup' : ''}`} aria-label="工作流连续推进授权">
    {!compactSetup && <h4>连续推进授权</h4>}
    {loading && <p role="status">正在读取授权状态…</p>}
    {readError && <p role="alert">{readError}{grant !== undefined ? '下方保留上次读取状态。请重试后再操作。' : '请重试读取当前任务的授权状态。'}</p>}
    {!renewing && <div className="button-row workflow-continuation-refresh">
      <button ref={statusRefreshControl} className="button" type="button" aria-disabled={stageBusy} onClick={() => {
        if (!stageBusy) return refreshStatus();
      }}>{readError ? '重试读取阶段状态' : '刷新阶段状态'}</button>
    </div>}
    {renewing && <button className="button" type="button" disabled={formBusy} onClick={() => {
      if (grant?.reason === 'owner-delivery-returned') dismissedOwnerReturn.current = grant.grantId;
      restoreStatusFocus.current = true;
      invalidatePreview();
      setRenewing(false);
    }}>返回当前授权状态</button>}
    {grant === undefined ? null : grant && !renewing ? <>
      {refreshingGrant ? <p role="status">正在读取续签前最新授权和累计用量…</p>
        : <p>状态：{statusText[grant.status] ?? grant.status} · 已派发 {grant.dispatches}/{grant.maxDispatches} · 已用模型请求 {grant.modelRequests}/{grant.maxModelRequests}</p>}
      {['budget-exhausted', 'dispatch-limit-reached'].includes(grant.status) && <section aria-label="需董事长决定">
        <h5>需董事长决定 · 追加执行额度</h5>
        <p>建议先核对当前结果和剩余步骤。追加额度前，后续步骤保持暂停。</p>
      </section>}
      {grant.policy?.fileTools?.selection && <p>文件工作区：{grant.policy.fileTools.selection.workspaceCanonicalPath}；执行者按DSH预设处理，独立审核者只读。</p>}
      {grant.reason && <p>{grant.reason === 'routine-rework-budget-insufficient' ? '剩余请求或派发额度不足。在追加授权前，返工和复核保持暂停。'
        : grant.reason === 'routine-rework-scope-changed' ? '文件工作区授权已变化。核对工作区后重新授权才能继续。'
        : grant.reason === 'owner-delivery-returned' ? '终验已记录退回意见。重新授权后可启动返工与复核。'
        : textReviewRecovered ? '原成果已通过重开的独立审核。剩余阶段等待补充授权。'
        : reworkNeedsAuthorization ? '独立复核已退回。重新授权后才能启动返工与下一次复核。'
        : grant.reason === 'stage-result-unknown' ? '阶段结果未知；系统不会自动重发。请先核对原任务。'
        : grant.reason === 'goal-workflow-controlled-wait' ? '受控Native额度已用尽，来源任务仍未完成；请核对原终态和B07续作包。'
          : `暂停原因：${grant.reason}`}</p>}
      {grant.tasks?.length > 0 && <ol>{grant.tasks.map((task) => {
        const stage = stageTitles.get(task.stepId);
        const status = statusText[task.executionStatus] ?? (task.executionStatus === 'missing' ? '任务记录暂不可读'
          : task.executionStatus ? executionStatusText(task.executionStatus) : '待创建任务');
        return <li key={task.requestId}>{stage ? `阶段 ${stage.number} · ${stage.title || '未命名'}` : '阶段名称不可用'} · {task.role === 'executor' ? '执行' : '独立复核'} · {status}</li>;
      })}</ol>}
      <div className="button-row">
        {grant.status === 'active' && <button className="button" type="button" disabled={stageActionsDisabled} onClick={() => act(() => adapter.pauseGoalWorkflowContinuation(handoff.id))}>暂停后续阶段</button>}
        {!grant.policy?.failedReviewRecovery && !reworkNeedsAuthorization && ['paused','active'].includes(grant.status) && <button className="button button-primary" type="button" disabled={stageActionsDisabled} onClick={() => act(() => adapter.resumeGoalWorkflowContinuation(handoff.id))}>继续已授权流程</button>}
        {['active','paused','controlled-wait'].includes(grant.status) && <button className="button" type="button" disabled={stageActionsDisabled} onClick={() => act(() => adapter.cancelGoalWorkflowContinuation(handoff.id))}>取消剩余阶段</button>}
        {(!grant.policy?.failedReviewRecovery || textReviewRecovered || recoveredTextRework) && !['complete','cancelled','revoked'].includes(grant.status)
          && workflow.steps.some((step) => step.status !== 'accepted')
          && <button className="button" type="button" disabled={stageActionsDisabled || grant.status === 'active' && grant.expiresAt > Date.now() && grant.modelRequests < grant.maxModelRequests && grant.dispatches < grant.maxDispatches}
            onClick={beginRenewal}>{refreshingGrant ? '正在读取最新用量…' : recoveredTextRework ? '预览并授权本步文字返工' : '预览并重新授权剩余阶段'}</button>}
      </div>
      {(grant.decisions ?? []).length > 0 && <WorkflowDecisionCards decisions={grant.decisions} rootHandoffId={handoff.id}
        answers={decisionAnswers} decisionCapability={decisionCapability} busy={stageActionsDisabled} answeringDecision={answeringDecision}
        continuationError={decisionContinuationError} onRefresh={refreshStatus} onViewHandoff={onViewHandoff}
        onAnswerChange={(decisionId, version, optionId) => setDecisionAnswers((value) => ({ ...value, [decisionId]: { version, optionId } }))}
        onAnswer={answerDecision} />}
    </> : (canConfigureNew || (!loading && !readError)) && (incompatibleStage ? <p role="status">「{incompatibleStage.title || '当前阶段'}」已有执行或复核记录，缺少连续推进授权绑定。请在对应工作流步骤中继续处理。</p>
      : unsupportedStage ? <p role="status">「{unsupportedStage.title || '当前阶段'}」的执行类型或当前状态无法加入连续推进。请在对应工作流步骤中处理。</p>
      : <details className="workflow-continuation-config" open={renewing || requiresFileWorkspace || ceoBudgetRequired || undefined}>
      <summary>{renewing ? '重新配置剩余阶段' : '配置连续推进授权'}</summary>
      {!loading && !readError && <>
      <p>{grant ? `已累计使用 ${grant.dispatches} 次派发、${grant.modelRequests} 次模型分发。新上限按累计总数填写。`
        : ceoWorkspaceRequired || ceoBudgetRequired ? '确认本次范围后，任务会按原方案启动。'
          : `${issueLocked ? '' : '尚未授权。'}你可以逐步派发，也可以在这里选好执行人与复核人，确认授权后按计划推进。`}</p>
      <p>默认处理任务文本。可另选 DSH 文本文件工具，复核保持只读。档案、终端、网络、外发和指标写回沿各自的授权流程。</p>
      <p>请求上限按 DSH 发起请求的次数计算。费用、Token 和服务商内部重试单独计算。</p>
      {plannedParticipants && <p>已按任务方案预设执行与复核人员：{plannedParticipantSummary}。</p>}
      <details open={participantsOpen ?? !plannedParticipants} onToggle={event => setParticipantsOpen(event.currentTarget.open)}>
        <summary>{plannedParticipants ? '查看或调整执行与复核人员' : '选择执行人与独立复核人'}</summary>
      {workflow.steps.map((step, index) => {
        const executor = assignments.assigneeAgentIds[step.id];
        const reviewer = assignments.reviewerAgentIds[step.id];
        const bound = priorStages.get(step.id);
        return <fieldset className="workflow-continuation-participants" key={step.id}>
          <legend>阶段 {index + 1} · {step.title || '未命名'}</legend>
          {(usesPriorStageBinding(step) || recoveredTextRework) ? <p>沿用已绑定人员。执行 {participantName(bound?.assigneeId)}，独立复核 {participantName(bound?.reviewerAgentId)}。</p> : <>
            <label>连续推进执行人<select aria-label={`连续推进执行人 · 阶段 ${index + 1}`} disabled={formBusy || !eligible.length} value={eligibleIds.has(executor) ? executor : ''}
              onChange={(event) => {
                const next = event.target.value;
                invalidatePreview();
                setAssignments(value => ({
                  assigneeAgentIds: { ...value.assigneeAgentIds, [step.id]: next },
                  reviewerAgentIds: { ...value.reviewerAgentIds, [step.id]: value.reviewerAgentIds[step.id] === next ? '' : value.reviewerAgentIds[step.id] },
                }));
              }}>
              <option value="">选择执行人</option>{eligible.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select></label>
            <label>连续推进独立复核人<select aria-label={`连续推进独立复核人 · 阶段 ${index + 1}`} disabled={formBusy || eligible.length < 2} value={eligibleIds.has(reviewer) && executor !== reviewer ? reviewer : ''}
              onChange={(event) => { invalidatePreview(); setAssignments(value => ({ ...value, reviewerAgentIds: { ...value.reviewerAgentIds, [step.id]: event.target.value } })); }}>
              <option value="">选择另一位复核人</option>{eligible.filter(agent => agent.id !== executor).map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select></label>
            {eligible.length < 2 ? <p className="note">连续推进至少需要两位可用成员，分别负责执行和独立复核。</p>
              : (!eligibleIds.has(executor) || !eligibleIds.has(reviewer) || executor === reviewer) && <p className="note">请选择可用且不同的执行人和独立复核人。</p>}
          </>}
        </fieldset>;
      })}
      </details>
      {recoveredTextRework ? <p>仅重新执行退回的文字步骤，再由原独立审核者复核。已通过步骤和原会话记录保留。</p> : <fieldset>
        <legend>{requiresFileWorkspace ? '必需的DSH文件工作区' : 'DSH文本文件工具'}</legend>
        {requiresFileWorkspace && <>
          <p>{rememberedWorkspace ? `已选用该业务授权的工作区。本次有效期最晚至 ${new Date(rememberedWorkspace.expiresAt).toLocaleString()}。`
            : automaticPreview ? '选择工作区后会显示授权范围。确认后开始执行。'
            : '此任务需要文件工作区。请选择工作区，预览授权范围后确认。'}</p>
          {requiredFiles.length > 0 && <p>必交文件：{requiredFiles.join('、')}</p>}
          {ceoWorkspaceRequired && requiredFiles.length > 0 && <p>工作台在复核时随任务记录保存必交文本文件的本地只读副本（UTF-8，单份最多 64 KiB），供返工对照和终验。</p>}
        </>}
        {!requiresFileWorkspace && <label><input type="checkbox" checked={fileToolsEnabled} disabled={formBusy || fileOptionsLoading}
          onChange={(event) => { void chooseFileTools(event.target.checked); }} />允许本计划在指定DSH工作区处理文本文件</label>}
        {fileToolsEnabled && <>
          <p>执行Agent按所选DSH预设读取或修改文本，只读预设不能写入；独立审核Agent仅可读取。文件内容和工具结果会发送给本次所选模型。权限与写入审批沿用DSH设置，不含终端、联网、搜索或图片工具。</p>
          <label>DSH工作区<select ref={fileWorkspaceControl} disabled={formBusy || !fileChoicesAvailable} value={workspaceId}
            onChange={(event) => { setUseRememberedWorkspace(false); setWorkspaceId(event.target.value); setPermissionPreset(permissionPreset); invalidatePreview(); }}>
            <option value="">选择工作区</option>{(fileOptions?.workspaces ?? []).map((item) => <option key={item.id} value={item.id}>{item.label ?? item.title}</option>)}
          </select></label>
          {automaticPreview && adapter.renderDshWorkspacePicker && <div className="button-row" onMouseDownCapture={event => {
            const item = event.target.closest?.('button[role="menuitem"]');
            if (event.button !== 0 || !item) return;
            // Native focus can scroll the task pane and move the portalled menu before mouseup.
            event.preventDefault();
            item.focus({ preventScroll: true });
          }}>
            <button className="button" type="button" ref={workspacePickerAnchor} disabled={formBusy || fileOptionsLoading}
              aria-haspopup="menu" aria-expanded={workspacePickerOpen}
              onClick={() => setWorkspacePickerOpen(open => !open)}>选择或添加 DSH 工作区</button>
            {adapter.renderDshWorkspacePicker({ open: workspacePickerOpen, anchorRef: workspacePickerAnchor,
              selectedId: workspaceId || undefined, onClose: () => setWorkspacePickerOpen(false),
              onPick: id => {
                setWorkspacePickerOpen(false);
                if (!formBusy && !fileOptionsLoading) {
                  setUseRememberedWorkspace(false);
                  void chooseFileTools(true, undefined, id);
                }
              } })}
          </div>}
          <label>DSH权限预设<select disabled={formBusy || !fileChoicesAvailable} value={permissionPreset}
            onChange={(event) => { setUseRememberedWorkspace(false); setWorkspaceId(workspaceId); setPermissionPreset(event.target.value); invalidatePreview(); }}>
            <option value="">选择权限预设</option>{(fileOptions?.permissionPresets ?? []).filter(item => (requiresFileWorkspace ? ['workspace-write'] : ['read-only', 'workspace-write']).includes(item.value))
              .map((item) => <option key={item.value} value={item.value}>{{ 'read-only': '仅可查看', 'workspace-write': '工作区内修改' }[item.value]}</option>)}
          </select></label>
          {permissionPreset === 'workspace-write' && <label><input type="checkbox" checked={rememberProjectWorkspace} disabled={formBusy}
            onChange={event => setRememberProjectWorkspace(event.target.checked)} />授权后记住该业务工作区 7 天，供此业务后续任务使用</label>}
          {permissionPreset === 'workspace-write' && <p>这是单独的可选授权。后续任务仍需自身获得文件执行授权；审核者始终只读。授权绑定当前业务，可随时撤销，最长 7 天。</p>}
          {fileOptionsLoading && <p role="status">正在读取工作区和权限预设…</p>}
          {fileOptionsError && <p role="alert">{fileOptionsError}</p>}
          {!fileOptionsLoading && !fileOptionsError && !fileChoicesAvailable && <p role="status">没有可选的工作区或权限预设。</p>}
          {!fileChoicesAvailable && <button className="button" type="button" aria-disabled={formBusy || fileOptionsLoading}
            onClick={(event) => {
              if (!formBusy && !fileOptionsLoading) return chooseFileTools(true, event?.currentTarget);
            }}>重新读取工作区和权限</button>}
        </>}
      </fieldset>}
      <div className="goal-workflow-continuation-bounds">
        <label>有效期（分钟）<input type="number" min="1" max="43200" value={ttlMinutes} disabled={formBusy} aria-invalid={preview && invalidTtl || undefined}
          aria-describedby={preview ? boundsHintId : undefined} onChange={(event) => setTtlMinutes(event.target.value)} /></label>
        <label>模型请求上限（分发次数）<input type="number" min={minModelRequests} max="100" value={maxModelRequests} disabled={formBusy}
          aria-invalid={preview && invalidModelRequests || undefined} aria-describedby={preview ? boundsHintId : undefined}
          onChange={(event) => setMaxModelRequests(event.target.value)} /></label>
        <label>累计阶段派发上限<input type="number" min={minDispatches} max={maxPreviewDispatches} value={maxDispatches} disabled={formBusy}
          aria-invalid={preview && invalidDispatches || undefined} aria-describedby={preview ? boundsHintId : undefined}
          onChange={(event) => setMaxDispatches(event.target.value)} /></label>
      </div>
      {preview && <p id={boundsHintId}>{minModelRequests > 100 || minDispatches > maxPreviewDispatches
        ? '当前预览没有可用的模型请求或派发额度。'
        : `本次将授权 ${maxModelRequests} 次模型请求、最多 ${maxDispatches} 次阶段派发，有效期 ${ttlMinutes} 分钟。${ceoWorkspaceRequired ? 'CEO与人事前置请求分别受各自授权控制。' : `可调整范围：模型请求 ${minModelRequests}–100 次、阶段派发 ${minDispatches}–${maxPreviewDispatches} 次。`}`}</p>}
      {(!automaticPreview || previewRead.error || issueState?.phase === 'rejected' && !preview && !previewRead.pending) &&
        <button className="button" type="button" aria-disabled={previewRead.pending} disabled={formBusy || !previewInputsReady}
          onClick={makePreview}>{automaticPreview ? '重试读取授权范围' : '预览授权范围'}</button>}
      {previewRead.pending && <p role="status">{automaticPreview ? '正在读取授权范围…' : '正在预览授权范围…'}</p>}
      {previewRead.error && <p role="alert">{previewRead.error}</p>}
      {preview && <div className="execution-isolation-note">
        {preview.routineRework && <p>额度够用时，同一执行人与独立复核人可在原范围内完成一次返工。费用和请求上限按本次授权执行。</p>}
        <p>将固定此根任务、计划和参与 Agent 当前的指令版本与模型路线。执行阶段会创建独立 Native 授权，每次分发同时计入本任务和母授权次数。</p>
        {fileToolsEnabled && <p>文件范围：{preview.fileTools?.selection?.workspaceCanonicalPath
          ?? fileOptions?.workspaces?.find((item) => item.id === workspaceId)?.title ?? workspaceId}。权限：{permissionPreset === 'workspace-write' ? '工作区内修改' : '仅可查看'}。独立复核只读。</p>}
        {(preview.carriedDecisions ?? []).length > 0 && <section aria-label="续签后绑定的既有决定">
          <p>本次确认会把以下同一计划范围内的既有决定绑定到新授权；待决问题会保留并更新版本，已答复内容只作为原授权范围内的上下文。</p>
          <ul>{preview.carriedDecisions.map((decision) => <li key={decision.decisionId}>
            {decision.question} · {decision.status === 'pending_user' ? '保留待答复（旧版本作废）'
              : `已确认：${decision.answer?.label ?? '已记录'}；影响：${decision.answer?.impact ?? '按原授权范围处理'}`}
          </li>)}</ul>
        </section>}
        {preview.ownerRecoveryEvidence && <p>本次只更新原阶段的工作流授权，已用次数会保留。授权后该阶段仍暂停。请打开原子任务，更新执行授权并核对后选择继续。</p>}
        <ul>{Object.values(preview.participants).map((participant) => <li key={participant.agentId}><b>{agents.find((agent) => agent.id === participant.agentId)?.name ?? participant.agentId}</b> · {participant.provider}/{participant.model}<details className="handoff-help"><summary>Agent ID</summary><code>{participant.agentId}</code></details></li>)}</ul>
        <button className="button button-primary" type="button" disabled={busy || !previewInputsReady || invalidTtl || invalidModelRequests || invalidDispatches} aria-disabled={issueLocked} onClick={issue}>
          {preview.ownerRecoveryEvidence ? '明确续签母授权（保持阶段暂停）' : '确认一次性授权并启动'}</button>
      </div>}
      </>}
    </details>)}
    {issueState && <div className="execution-isolation-note">
      <p role={['unconfirmed', 'rejected'].includes(issueState.phase) ? 'alert' : 'status'}>{issueState.message}</p>
      {['unconfirmed', 'checking'].includes(issueState.phase) && <button ref={checkIssueControl} className="button" type="button"
        aria-disabled={busy || issueState.phase === 'checking'} onClick={() => {
          const attempt = attempts.get(handoff.id);
          if (!busy && attempt?.phase === 'unconfirmed') return runIssue(attempt, true);
        }}>核对本次授权</button>}
    </div>}
    {projectWorkspaceScope && <p>该业务已授权工作区至 {new Date(projectWorkspaceScope.expiresAt).toLocaleString()}。同一业务的一键交办可在此范围内自动执行，审核者只读。<button className="button" type="button" disabled={projectWorkspaceBusy}
      onClick={async () => {
        setProjectWorkspaceBusy(true); setProjectWorkspaceError('');
        try {
          await adapter.revokeCeoProjectWorkspace({ cardId: handoff.snapshot?.card?.id });
          if (rememberedWorkspace) invalidatePreview();
          setProjectWorkspaceScope(null);
        }
        catch { setProjectWorkspaceError('撤销失败，请重试或刷新状态。'); }
        finally { setProjectWorkspaceBusy(false); }
      }}>撤销该业务工作区授权</button></p>}
    {projectWorkspaceError && <p role="alert">{projectWorkspaceError}</p>}
    {grant !== undefined && typeof adapter.previewFailedGoalWorkflowReview === 'function'
      && typeof adapter.approveFailedGoalWorkflowReview === 'function' && typeof adapter.startFailedGoalWorkflowReview === 'function'
      && <FailedReviewRecoveryPanel key={handoff.id} adapter={adapter} handoff={handoff} workflow={workflow}
        grant={grant} agents={agents} busy={stageActionsDisabled} onUpdated={async () => { await refreshStatus(); await onUpdated(); }} />}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function WorkflowDecisionCards({ decisions, rootHandoffId, answers, decisionCapability, busy, answeringDecision, continuationError, onRefresh, onViewHandoff, onAnswerChange, onAnswer }) {
  return <section className="daily-review-queues" aria-label="工作流待决策">
    <h4>工作流待决策</h4>
    <p>回答绑定到根任务、决策版本和原执行请求；答复不会签发费用、工具或写入授权。</p>
    {!decisionCapability && <p role="note">暂时无法提交这项工作流决定。请刷新后再试。</p>}
    {continuationError && <div role="alert"><p>答案已记录，但续作受阻：{decisionContinuationErrorText(continuationError)}。请刷新阶段状态并检查授权。</p><button className="button" type="button" disabled={busy} onClick={onRefresh}>刷新阶段状态</button></div>}
    {decisions.map((decision) => {
      const chosen = decision.options?.find((option) => option.id === (decision.answer?.optionId ?? decision.answer));
      const recommended = decision.options?.find((option) => option.id === decision.recommendedOptionId);
      const pending = decision.status === 'pending_user';
      const answerReady = decision.answerReady === true;
      const selectedOptionId = answers[decision.decisionId]?.version === decision.version ? answers[decision.decisionId].optionId : null;
      const waitMessage = workflowDecisionWaitMessage(decision);
      const conditionReceipt = externalWaitReceipt(decision);
      const needsSource = decision.controlledWaitSourceValid === true
        || pending && (!answerReady && decision.waitState === 'waiting-user' || ['result-unknown', 'failed', 'cancelled'].includes(decision.waitState));
      const sourceAction = needsSource ? describeTodoActivity({ id: rootHandoffId }, { decision }).nextAction : null;
      const canOpenSource = Boolean(sourceAction?.handoffId && typeof onViewHandoff === 'function');
      return <article className="review-queue-row" key={decision.decisionId}>
        <div>
          <b>{decision.question}</b>
          <small>决策版本 {decision.version}</small>
          {!pending && <p role="status">{decision.status === 'answered' ? `已答复：${chosen?.label ?? decision.answer?.optionId ?? decision.answer ?? '记录已保存'}` : waitMessage && decision.needsBindingReview === true ? waitMessage : '此决策已过期，不能按旧版本答复。'}</p>}
          {pending && !answerReady && <p role="note">{waitMessage ?? 'Host 尚未确认本轮可以答复，请刷新状态后再试。'}</p>}
          {pending && answerReady && waitMessage && <p role="status">{waitMessage}</p>}
          {pending && conditionReceipt && <p role="status">
            已记录外部条件尚未满足 · {new Date(conditionReceipt.checkedAt).toLocaleString()}
          </p>}
          {decision.blockedReason && <small>阻塞问题：{decision.blockedReason}</small>}
          {decision.controlledWaitSourceValid === true && <small role="note">原Native收尾请求已到受控限额边界并返回失败终态；未保存为业务完成。请核对来源任务终态、检查点和剩余步骤，再按当前授权明确续作。</small>}
          {canOpenSource && <div className="button-row">
            <button className="button" type="button" disabled={busy}
              onClick={event => onViewHandoff(sourceAction, event.currentTarget)}>{sourceAction.label}</button>
          </div>}
          {!pending && recommended && <small>推荐：{recommended.label} · 影响：{recommended.impact} · {workflowDecisionEffectLabel(recommended.effect)}</small>}
          <WorkflowDecisionResult key={decision.version} summary={decision.resultSummary} />
          {(decision.completedSteps ?? []).length > 0 && <small>已完成：{decision.completedSteps.map((step) => `${step.title ?? step.stepId}${step.resultSummary ? `（${step.resultSummary}）` : ''}`).join('；')}</small>}
          {(decision.remainingSteps ?? []).length > 0 && <small>答复后剩余动作：{decision.remainingSteps.map((step) => `${step.title ?? step.stepId}${step.status ? ` · ${statusText[step.status] ?? step.status}` : ''}`).join('；')}</small>}
          {pending && <fieldset>
            <legend>选择一项</legend>
            {(decision.options ?? []).map((option) => <label key={option.id}>
              <input type="radio" name={`workflow-decision-${decision.decisionId}`} value={option.id} checked={selectedOptionId === option.id}
                disabled={busy || !decisionCapability || !answerReady} onChange={() => onAnswerChange(decision.decisionId, decision.version, option.id)} />
              {option.label} · 影响：{option.impact} · {workflowDecisionEffectLabel(option.effect)}
              {option.id === decision.recommendedOptionId && '（推荐）'}
            </label>)}
          </fieldset>}
          <details><summary>绑定记录</summary><small>
            根任务 {rootHandoffId} · 决策 {decision.decisionId} · 来源 {decision.handoffId ?? '—'}
            {decision.stepId ? ` · 阶段 ${decision.stepId}` : ''}{decision.attempt ? ` · 第 ${decision.attempt} 轮` : ''}
            {` · 工作流请求 ${decision.taskRequestId ?? '—'} · 执行请求 ${decision.requestId ?? '—'}`}
            {decision.sessionId ? ` · Session ${decision.sessionId}` : ''}
          </small></details>
        </div>
        {pending && (answerReady || !canOpenSource) && <button className="button button-primary" type="button" disabled={busy || !decisionCapability || !answerReady || !selectedOptionId}
          onClick={() => onAnswer(decision)}>{answeringDecision === decision.decisionId ? '正在记录…' : answerReady ? '记录此决定' : '等待本轮状态'}</button>}
      </article>;
    })}
  </section>;
}

export function FailedReviewRecoveryPanel({ adapter, handoff, workflow, grant, agents = [], busy = false, onUpdated }) {
  const [preview, setPreview] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [requests, setRequests] = useState('4');
  const [minutes, setMinutes] = useState('60');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const epoch = useRef(0);
  const recovery = receipt ?? grant?.policy?.failedReviewRecovery ?? null;
  const unrecordedTextReview = grant?.status === 'paused' && grant.reason === 'independent-review-did-not-accept'
    && !grant.policy?.failedReviewRecovery && (grant.policy?.finalTextReview || grant.policy?.routineRework?.finalTextReview);
  const failedSteps = workflow.steps.filter((step) => step.status === 'submitted' && !step.review
    && (step.reviewAssignment?.status === 'failed' || unrecordedTextReview && step.reviewAssignment?.status === 'completed'
      && step.executionKind === 'local_text' && !step.requiredFiles?.length));
  const binding = JSON.stringify(workflow.steps.map((step) => [step.id, step.status, step.attempt, step.reviewAssignment]));
  useEffect(() => { epoch.current += 1; setPreview(null); setWorking(false); return () => { epoch.current += 1; }; }, [handoff.id, binding]);
  useEffect(() => {
    if (grant?.policy?.failedReviewRecovery) setReceipt(null);
  }, [grant]);

  const run = async (operation) => {
    if (lock.current || busy) return;
    lock.current = true;
    setWorking(true);
    setError('');
    const current = epoch.current;
    try { await operation(() => current === epoch.current); }
    catch (reason) { if (current === epoch.current) setError(reason?.message ?? '操作结果未确认，请刷新阶段状态后核对；不会自动重试。'); }
    finally { lock.current = false; if (current === epoch.current) setWorking(false); }
  };
  const makePreview = (stepId) => run(async (isCurrent) => {
    setPreview(null);
    const result = await adapter.previewFailedGoalWorkflowReview({ handoffId: handoff.id, stepId });
    if (isCurrent()) {
      setRequests(String(result.maxAdditionalModelRequests ?? 4));
      setPreview(result);
    }
  });
  const approve = () => run(async (isCurrent) => {
    if (!preview) return;
    const saved = await adapter.approveFailedGoalWorkflowReview({ handoffId: handoff.id, stepId: preview.stepId,
      expectedPreviewDigest: preview.previewDigest, maxModelRequests: Number(requests), expiresAt: Date.now() + Number(minutes) * 60_000 });
    if (!isCurrent()) return;
    setReceipt(saved); setPreview(null);
    await onUpdated?.();
  });
  const start = () => run(async (isCurrent) => {
    if (!recovery?.recoveryId) return;
    const result = await adapter.startFailedGoalWorkflowReview({ recoveryId: recovery.recoveryId });
    if (!isCurrent()) return;
    setReceipt({ ...recovery, ...result });
    if (result.status === 'blocked') setError(result.reason ?? result.blockedReason ?? '审核未能启动，请刷新核对状态，不会自动重试。');
    await onUpdated?.();
  });
  const expiresAt = recovery?.expiresAt ?? grant?.expiresAt;
  const approved = recovery && (!expiresAt || expiresAt > Date.now()) && (recovery.status === 'approved'
    || !recovery.status && grant?.reason === 'failed-review-recovery-approved');
  if (!failedSteps.length && !recovery) return null;
  return <FailedReviewRecoveryView failedSteps={failedSteps} preview={preview} recovery={recovery}
    approved={Boolean(approved)} agents={agents} requests={requests} minutes={minutes} busy={busy || working}
    error={error} onPreview={makePreview} onApprove={approve} onStart={start}
    onRequests={setRequests} onMinutes={setMinutes} />;
}

export function FailedReviewRecoveryView({ failedSteps = [], preview, recovery, approved = false, agents = [],
  requests = '4', minutes = '60', busy = false, error = '', onPreview, onApprove, onStart, onRequests, onMinutes }) {
  const maxRequests = preview?.maxAdditionalModelRequests ?? 4;
  const boundsValid = Number.isSafeInteger(Number(requests)) && Number(requests) >= 1 && Number(requests) <= maxRequests
    && Number.isSafeInteger(Number(minutes)) && Number(minutes) >= 1 && Number(minutes) <= 1440;
  return <section className="execution-isolation-note" aria-label="仅重开失败的独立审核"
    style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', display: 'grid', gap: 8, fontSize: 13 }}>
    <h4>仅重开失败的独立审核</h4>
    <p>保留原失败记录、会话和累计用量，只让原独立审核 Agent 重新只读核对同一份成果。CEO 与执行者零新增启动，不自动返工。</p>
    <p>此处需要单独授权 1 次启动。{preview?.textOnly || recovery?.textOnly ? '本轮只核对已提交的文字成果，最多 1 次模型请求。' : '最多 4 次模型请求，若成果有文件，会使用授权范围内的文件内容。'}</p>
    {!recovery && failedSteps.map((step) => <button key={step.id} type="button" className="button" disabled={busy}
      onClick={() => onPreview(step.id)}>核对“{step.title}”的审核恢复范围</button>)}
    {preview && !recovery && <>
      <p>此前累计：{preview.usedDispatches} 次启动、{preview.usedModelRequests} 次模型请求。</p>
      <p>审核 Agent：{agents.find((agent) => agent.id === preview.reviewerAgentId)?.name ?? preview.reviewerAgentId}</p>
      {preview.routeChange ? <p>本次改用 {preview.routeChange.next.provider} / {preview.routeChange.next.model}。原复核使用 {preview.routeChange.previous.provider} / {preview.routeChange.previous.model}。</p>
        : preview.participant && <p>模型渠道：{preview.participant.provider} / {preview.participant.model}</p>}
      {preview.files?.root && <p>只读工作区：{preview.files.root}</p>}
      <ul>{(Array.isArray(preview.files) ? preview.files : preview.files?.files ?? []).map((file) => <li key={file.path}>{file.path} · {file.size} 字节</li>)}</ul>
      <details><summary>冻结证据</summary><p>原审核任务：{preview.sourceReviewHandoffId}</p><p>成果摘要：{preview.resultDigest}</p></details>
      <div className="goal-workflow-continuation-bounds">
        <label>本次新增模型请求上限<input type="number" min="1" max={maxRequests} value={requests} disabled={busy || maxRequests === 1} onChange={(event) => onRequests(event.target.value)} /></label>
        <label>本次授权有效期（分钟）<input type="number" min="1" max="1440" value={minutes} disabled={busy} onChange={(event) => onMinutes(event.target.value)} /></label>
      </div>
      <button type="button" className="button button-primary" disabled={busy || !boundsValid} onClick={onApprove}>
        {preview.routeChange ? '批准本次改用新模型（暂不启动）' : '批准本次审核范围（暂不启动）'}
      </button>
    </>}
    {recovery && <>
      <p>审核恢复记录：{recovery.recoveryId}；本次最多新增 {recovery.additionalModelRequests ?? recovery.maxModelRequests ?? '已批准的'} 次模型请求、1 次启动。</p>
      {recovery.routeChange && <p>本次已批准 {recovery.routeChange.next.provider} / {recovery.routeChange.next.model}。</p>}
      <p role="status">{recovery.status === 'queued' ? '审核已排队，等待空闲执行槽位；不会重复派发，可取消本次流程。' : recovery.status === 'cancelled' ? '本次审核恢复已取消，不会自动重新启动。' : approved ? '范围已批准，审核尚未启动。刷新或重新打开不会自动启动。' : '审核恢复已进入处理或终态，请刷新阶段状态核对；不会自动重复启动。'}</p>
      {approved && <button type="button" className="button button-primary" disabled={busy} onClick={onStart}>使用本次新授权启动一次只读审核</button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function decisionContinuationErrorText(reason) {
  if (reason === 'goal-workflow-controlled-wait') return '受控Native额度已用完。请打开来源任务核对原终态与B07续作包，并检查剩余授权。';
  if (reason === 'goal-workflow-continuation-budget-blocked') return '工作流派发或模型额度不足；请在核对剩余阶段后重新授权。';
  return reason;
}
