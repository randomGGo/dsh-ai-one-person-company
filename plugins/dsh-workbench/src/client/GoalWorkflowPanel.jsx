import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatLocalDateTime as formatDate } from '../shared/local-dates.mjs';
import { completedResultForHandoff, executionStatusText, messageOf } from './actions.mjs';
import { GoalWorkflowContinuationPanel } from './GoalWorkflowContinuationPanel.jsx';
import { RecoveredReviewReworkPanel } from './RecoveredReviewReworkPanel.jsx';
import { workflowAttemptHistory } from './workflow-attempt-history.mjs';
import { createInitialReworkReader } from './rework-ui-model.mjs';
import { focusDeliveryAcceptance, WorkflowCheckScenario, WorkflowDeliveryDetail, WorkflowHistoricalReview, WorkflowResultPreview, WorkflowRoleGuideSnapshot } from './TaskDeliverablesPanel.jsx';
import { WorkflowRunReproductionDraft, workflowRunReproductionFromDraft } from './WorkflowRunReproduction.jsx';
import { workflowRunReproductionValid, workflowRunScopeMatches } from '../shared/workflow-run-reproduction.mjs';
import { currentWorkflowReview, deliveryAcceptanceId } from './task-review-evidence.mjs';
import { completedWorkflowDeliverySummary, latestAcceptedWorkflowDelivery, pendingWorkflowDeliveryAcceptances, returnableWorkflowDeliverySteps } from '../shared/workflow-delivery-acceptance.mjs';
import { goalWorkflowOwnerSaveBinding, goalWorkflowOwnerSaveMatches } from '../shared/goal-workflow-owner-save.mjs';
import { openWorkflowSourceHandoff, workflowExecutionActivity, workflowParentLink } from './workspace-navigation.mjs';
import { activeWorkflowStep, workflowExecutionProgress } from '../shared/active-workflow-step.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { TaskNumberControl } from './TaskNumberControl.jsx';
import { emptyGoalWorkflowStepDraft, goalWorkflowDraftRequiredFiles, goalWorkflowDraftScenario, goalWorkflowDraftWithRoleGuide,
  goalWorkflowPlanInput, goalWorkflowScenarioComplete, goalWorkflowStepDraft, goalWorkflowStepGoalLength, goalWorkflowStepValidation, savedGoalWorkflowMatchesDraft, updateGoalWorkflowDraftAcceptance } from './goal-workflow-plan-draft.mjs';
import { GOAL_WORKFLOW_MAX_STEPS, GOAL_WORKFLOW_CHILD_GOAL_LIMIT, goalWorkflowAcceptanceLines,
  WORKFLOW_SCENARIO_FIELDS, WORKFLOW_SCENARIO_FIELD_LIMIT } from '../shared/goal-workflow-acceptance.mjs';

export function canAssignWorkflowAgent(agent, card) {
  return Boolean(card && agent.status === 'enabled'
    && (agent.id === card.responsibleAgentId || agent.projectName === card.projectName));
}

function WorkflowRelatedTask({ title, numberLabel, assignment, reviewer, children }) {
  return <div className="workflow-related-task">
    <div className="workflow-related-task-header">
      <div className="workflow-related-task-summary">
        <b>{title}</b>
        <span className="status-pill">{executionStatusText(assignment.status)}</span>
        {assignment.reviewerAgentId && <small>复核人 · {reviewer?.name || '资料不可用'}</small>}
        {Number.isSafeInteger(assignment.reviewRound) && assignment.reviewRound > 1 && <small>第 {assignment.reviewRound} 次复核</small>}
      </div>
      {children}
    </div>
    <details className="workflow-related-task-number">
      <summary>{numberLabel}</summary>
      <code>{assignment.handoffId}</code>
      {assignment.reviewerAgentId && !reviewer?.name && <small>复核人编号 <code>{assignment.reviewerAgentId}</code></small>}
      <TaskNumberControl key={assignment.handoffId} id={assignment.handoffId} />
    </details>
  </div>;
}

function WorkflowScenarioDraft({ step, disabled, onChange, errorId }) {
  const lines = goalWorkflowAcceptanceLines(step.acceptance);
  const criteria = [...new Set(lines)];
  const labels = { input: '输入或前置条件', action: '操作', expected: '预期可见结果' };
  return <>
    <label><input type="checkbox" disabled={disabled} checked={Boolean(step.scenariosEnabled)}
      aria-invalid={Boolean(errorId)} aria-describedby={errorId}
      onChange={(event) => onChange({ scenariosEnabled: event.target.checked })} />填写逐项验收场景</label>
    {step.scenariosEnabled && <>
      <small>每行验收标准对应一个场景。可以用固定样例描述正常、空输入和无效输入等情况。</small>
      {criteria.length !== lines.length && <p role="note">有重复的验收标准，请给每个场景写一条不同的验收标准。</p>}
      {criteria.map((criterion) => {
        const scenario = goalWorkflowDraftScenario(step, criterion);
        return <details key={criterion}><summary>{criterion} · {goalWorkflowScenarioComplete(scenario) ? '内容已填齐' : '待补齐'}</summary>
          {WORKFLOW_SCENARIO_FIELDS.map((field) => <label key={field}>{labels[field]}
            <textarea disabled={disabled} maxLength={WORKFLOW_SCENARIO_FIELD_LIMIT} rows={2} value={scenario[field] ?? ''}
              onChange={(event) => onChange({ scenarioDrafts: { ...step.scenarioDrafts,
                [criterion]: { ...scenario, [field]: event.target.value } } })} />
          </label>)}
        </details>;
      })}
    </>}
  </>;
}

async function readAssignedControls(adapter, handoffId, controller) {
  if (typeof adapter.listAssignedTaskControls !== 'function') return null;
  try {
    const records = await readWithDeadline(() => adapter.listAssignedTaskControls(handoffId), controller);
    return Array.isArray(records) ? records : null;
  } catch { return null; }
}

function matchesTaskWorkflow(workflow, handoffId) {
  return workflow?.handoffId === handoffId && Array.isArray(workflow.steps);
}

const workflowDispatchNext = '[data-workflow-dispatch-assignee]:not(:disabled), [data-workflow-action-focus="dispatch"]:not(:disabled)';
const workflowReviewNext = '[data-workflow-reviewer]:not(:disabled), [data-workflow-action-focus="review"]:not(:disabled), .workflow-owner-review > summary';

const workflowActionFeedback = {
  dispatch: { kind: 'dispatch', label: '正在派发子任务…' },
  'read-dispatch': { kind: 'dispatch', label: '正在核对派发状态…' },
  'assign-review': { kind: 'review', label: '正在创建独立复核任务…' },
  'read-review-assignment': { kind: 'review', label: '正在核对复核分配…' },
  archive: { kind: 'archive', label: '正在归档工作流…' },
  'read-archive': { kind: 'archive', label: '正在核对归档状态…' },
};

function assignmentDraftKey(handoffId, stepId, attempt, kind, resultDigest) {
  return JSON.stringify([handoffId, stepId, attempt, kind, kind === 'review' ? resultDigest : null]);
}

export function WorkflowAttemptHistory({ workflow, handoffId, step, handoffs, statusText, inspectAttemptFile, onViewHandoff }) {
  const [viewedNumber, setViewedNumber] = useState(null);
  const history = workflowAttemptHistory(workflow, handoffId, step.id, viewedNumber);
  const renderAttempt = (attempt, index, Entry = 'li') => {
    if (!attempt) return <Entry key={index}>此条记录暂不可核对。</Entry>;
    const priorChild = handoffs.find((item) => item.id === attempt.childHandoffId);
    return <Entry key={attempt.attempt ?? index} className="workflow-attempt-entry">
      {Number.isSafeInteger(attempt.attempt) && attempt.attempt > 0 ? `第 ${attempt.attempt} 次` : '尝试编号待核对'} · {statusText(attempt.status)}
      {attempt.childHandoffId && <p>子任务：{priorChild ? <>
        <span>{priorChild.goal} · {executionStatusText(priorChild.execution?.status)}</span>{' '}
        <button className="button" type="button"
          onClick={event => onViewHandoff(priorChild, { preserveSameCardDraft: true, trigger: event.currentTarget })}>查看子任务详情</button>
      </> : attempt.childHandoffId}</p>}
      {attempt.result?.summary && <WorkflowResultPreview text={attempt.result.summary} />}
      <WorkflowHistoricalReview key={attempt.resultDigest} attempt={attempt} current={attempt.attempt === step.attempt}
        acceptanceItems={step.acceptanceItems} requiredFiles={step.requiredFiles} statusText={statusText} onPreviewAttemptFile={inspectAttemptFile} />
    </Entry>;
  };
  return <details>
    <summary>派发与返工历史（{step.attempts.length} 次）</summary>
    {history && <label>查看执行尝试（只读）
      <select value={viewedNumber === null || history.selected === history.current ? '' : history.selected.attempt}
        onChange={event => setViewedNumber(event.target.value ? Number(event.target.value) : null)}>
        <option value="">最新 · 第 {history.current.attempt} 次 · {statusText(history.current.status)}</option>
        {history.attempts.slice(1).map(attempt => <option key={attempt.attempt} value={attempt.attempt}>第 {attempt.attempt} 次 · {statusText(attempt.status)}</option>)}
      </select>
    </label>}
    {history ? renderAttempt(history.selected, 0, 'div') : <ol>{step.attempts.map((attempt, index) => renderAttempt(attempt, index))}</ol>}
  </details>;
}

export function GoalWorkflowPanel({ adapter, acceptanceDrafts, planDrafts, assignmentDrafts, issueAttempts, onIssueChange, handoff, useGoalAsPlanTitle, ceoWorkspaceRequired = false, ceoBudgetRequired = false, ceoContinuationIssued = false, agents, handoffs, workspaceBindingVersions, workspaceBindingAvailable, decisionCapability, busy, onAction, onViewHandoff, onFocusPlanInput,
  onFocusDeliveryReceipt, onRefreshWorkspace, onDeliveryRead, refreshToken, liveRevision, deliveryFocus, deliveryFocusRevision, onDeliveryFocused, stepFocus, onStepFocused, onConfigureStepAgent, renderRelatedSections }) {
  const planId = useId();
  const [workflowRead, setWorkflowRead] = useState(null);
  const latestWorkflowRead = useRef(null);
  latestWorkflowRead.current = workflowRead;
  const [retryRevision, setRetryRevision] = useState(0);
  const localPlanDrafts = useMemo(() => new Map(), [adapter]);
  const taskPlanDrafts = planDrafts ?? localPlanDrafts;
  const [, repaintPlanDraft] = useState(0);
  const planDraft = taskPlanDrafts.get(handoff.id);
  const originalGoal = useGoalAsPlanTitle ? handoff.goal?.trim() : '';
  const suggestedTitle = originalGoal && originalGoal.length <= 200 && !/[\r\n]/u.test(originalGoal) ? originalGoal : '';
  const steps = planDraft?.steps ?? [{ ...emptyGoalWorkflowStepDraft(), title: suggestedTitle }];
  const writePlanDraft = (draft) => {
    if (draft) taskPlanDrafts.set(handoff.id, draft);
    else taskPlanDrafts.delete(handoff.id);
    repaintPlanDraft(revision => revision + 1);
  };
  const setSteps = (update) => writePlanDraft({ steps: typeof update === 'function' ? update(steps) : update, needsReadback: false });
  const [planValidationTask, setPlanValidationTask] = useState(null);
  const [discardPlanTask, setDiscardPlanTask] = useState(null);
  const [planSave, setPlanSave] = useState(null);
  const [suggestion, setSuggestion] = useState(null);
  const [suggestionUnavailable, setSuggestionUnavailable] = useState(false);
  const [drafts, setDrafts] = useState({});
  const localAssignments = useMemo(() => new Map(), [adapter]);
  const assignments = assignmentDrafts ?? localAssignments;
  const [, repaintAssignments] = useState(0);
  const writeAssignment = (key, change) => {
    if (change) assignments.set(key, { ...assignments.get(key), ...change });
    else assignments.delete(key);
    repaintAssignments(revision => revision + 1);
  };
  const [actionActivity, setActionActivity] = useState(null);
  const [, refreshAcceptanceDraft] = useState(0);
  const localAcceptanceDrafts = useRef(new Map());
  const acceptanceNotes = acceptanceDrafts ?? localAcceptanceDrafts.current;
  const changeAcceptanceNote = (key, note) => {
    if (note) acceptanceNotes.set(key, note);
    else acceptanceNotes.delete(key);
    refreshAcceptanceDraft((n) => n + 1);
  };
  // undefined is pending, null is unavailable, and an array is a verified read.
  const [assignedControls, setAssignedControls] = useState(undefined);
  const [assignedControlDrafts, setAssignedControlDrafts] = useState({});
  const [assignedControlBusy, setAssignedControlBusy] = useState(false);
  const [deliveryReadVersions, setDeliveryReadVersions] = useState({});
  const [archiveRecovery, setArchiveRecovery] = useState(null);
  const [error, setError] = useState('');
  const [deliveryFocusMessage, setDeliveryFocusMessage] = useState('');
  const [stepFocusMessage, setStepFocusMessage] = useState('');
  const assignedControlOperation = useRef(null);
  const actionOperation = useRef(null);
  const assignedControlReadbackVersion = useRef(0);
  const deliveryActionFocus = useRef(null);
  const sequence = useRef(0);
  const workflowRegion = useRef(null);
  const pendingAcceptancePicker = useRef(null);
  const firstPlanInput = useRef(null);
  const retryReadControl = useRef(null);
  const planOperation = useRef(null);
  const planActionFocus = useRef(null);
  const savePlanControl = useRef(null);
  const checkPlanControl = useRef(null);
  const planStepFocus = useRef(null);
  const keepPlanDraftControl = useRef(null);
  const scope = useMemo(() => ({ adapter, handoffId: handoff.id }),
    [adapter, handoff.id, handoff.execution?.sessionId, handoff.execution?.requestId, refreshToken, deliveryFocusRevision, retryRevision]);
  const currentRead = workflowRead?.scope === scope ? workflowRead : null;
  const workflow = currentRead?.workflow ?? null;
  const waitingForDispatch = workflow?.status === 'active' && workflow.steps.length > 0 && workflow.steps.every(step => step.status === 'planned');
  const eligibleAgents = agents.filter(agent => canAssignWorkflowAgent(agent, handoff.snapshot.card));
  const soleCardOwner = eligibleAgents.length === 1 && eligibleAgents[0].id === handoff.snapshot.card?.responsibleAgentId
    ? eligibleAgents[0] : null;
  const projectName = handoff.snapshot.card?.projectName;
  const planStatus = planSave?.scope === scope ? planSave : null;
  const planLocked = Boolean(planDraft?.needsReadback || ['saving', 'checking'].includes(planStatus?.phase));
  const fileReworkSteps = workflow?.steps.filter(step => step.requiredFiles?.length) ?? [];
  const reworkStepKey = JSON.stringify(fileReworkSteps.map(step => step.id));
  const initialReworkRead = useMemo(() => createInitialReworkReader(scope.adapter, scope.handoffId, JSON.parse(reworkStepKey)), [scope, reworkStepKey]);
  const readError = currentRead?.error;
  const loading = currentRead === null;
  useEffect(() => {
    if (document.activeElement !== workflowRegion.current) return;
    if (readError && !busy) retryReadControl.current?.focus();
    else if (firstPlanInput.current) onFocusPlanInput?.(firstPlanInput.current, workflowRegion.current);
  }, [busy, loading, readError, onFocusPlanInput]);
  useEffect(() => {
    const pending = planActionFocus.current;
    if (!pending) return;
    if (pending.scope !== scope) { planActionFocus.current = null; return; }
    if (busy || planStatus?.phase === 'saving' || planStatus?.phase === 'checking') return;
    planActionFocus.current = null;
    const document = pending.control.ownerDocument;
    if (document.activeElement !== pending.control && document.activeElement !== document.body) return;
    const target = workflow ? workflowRegion.current?.querySelector(workflowDispatchNext) ?? workflowRegion.current
      : planLocked ? checkPlanControl.current : savePlanControl.current;
    target?.scrollIntoView({ block: 'nearest' });
    target?.focus({ preventScroll: true });
  }, [scope, workflow, busy, planStatus, planLocked]);
  useEffect(() => {
    const target = planStepFocus.current;
    if (!target) return;
    planStepFocus.current = null;
    if (target.scope !== scope) return;
    const controls = workflowRegion.current?.querySelectorAll('[data-workflow-plan-title]');
    const field = controls?.[target.index] ?? workflowRegion.current;
    if (onFocusPlanInput) onFocusPlanInput(field);
    else {
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: 'nearest' });
    }
  }, [scope, steps, onFocusPlanInput, discardPlanTask]);
  useEffect(() => {
    if (discardPlanTask === handoff.id) keepPlanDraftControl.current?.focus();
  }, [discardPlanTask, handoff.id]);
  useEffect(() => {
    if (!actionActivity?.finished || busy) return;
    if (actionActivity.scope === scope && actionActivity.dispatchedAttempt
      && (workflow?.steps.find(step => step.id === actionActivity.stepId)?.attempt ?? 0) < actionActivity.dispatchedAttempt) return;
    setActionActivity(null);
    if (actionActivity.scope !== scope || actionActivity.advanceToAcceptance) return;
    const { control, stepId, kind } = actionActivity;
    const document = control.ownerDocument;
    if (document.activeElement !== control && document.activeElement !== document.body) return;
    const area = stepId ? Array.from(workflowRegion.current?.querySelectorAll('[data-workflow-step]') ?? [])
      .find((element) => element.dataset.workflowStep === stepId) : workflowRegion.current;
    const nextReview = actionActivity.advanceToReview ? area?.querySelector(workflowReviewNext) : null;
    if (nextReview && onFocusDeliveryReceipt) {
      const heading = area?.querySelector('.workflow-step-heading h5');
      onFocusDeliveryReceipt(nextReview, heading, { withinTaskPane: true, keepTargetVisible: true });
      return;
    }
    const nextControl = nextReview ?? area?.querySelector(`[data-workflow-action-focus="${kind}"]:not(:disabled)`);
    const manualResult = kind === 'owner-save' && nextControl?.closest('details.workflow-manual-result');
    if (manualResult) manualResult.open = true;
    const target = kind === 'owner-save' && !nextControl?.getClientRects().length
      ? area?.querySelector('.workflow-step-heading h5') ?? workflowRegion.current : nextControl ?? workflowRegion.current;
    target?.scrollIntoView({ block: 'center', inline: 'nearest' });
    target?.focus({ preventScroll: true });
  }, [actionActivity, busy, scope, workflow, onFocusDeliveryReceipt]);
  const retryWorkflow = (event) => {
    if (event.currentTarget === document.activeElement) workflowRegion.current?.focus({ preventScroll: true });
    setRetryRevision((revision) => revision + 1);
  };
  const setWorkflow = (value) => {
    if (value === null || matchesTaskWorkflow(value, handoff.id)) {
      setWorkflowRead((old) => old?.scope === scope ? { scope, workflow: value } : old);
    }
  };
  const relatedSections = useMemo(() => renderRelatedSections?.({ workflow, loading, readError,
    retry: () => setRetryRevision((revision) => revision + 1) }), [renderRelatedSections, workflow, loading, readError]);
  useEffect(() => {
    setAssignedControlBusy(false);
    return () => { assignedControlOperation.current = null; };
  }, [adapter, handoff.id]);
  useEffect(() => {
    const request = ++sequence.current;
    const controller = new AbortController();
    let disposed = false;
    const { adapter, handoffId } = scope;
    const background = latestWorkflowRead.current?.scope === scope && Boolean(latestWorkflowRead.current.workflow);
    if (!background) {
      setError(''); setSuggestion(null);
      setDeliveryFocusMessage(''); setSuggestionUnavailable(false); setAssignedControls(undefined);
    }
    const load = async () => {
      let value;
      try {
        value = await readWithDeadline(() => adapter.getGoalWorkflow(handoffId), controller);
        if (value !== null && !matchesTaskWorkflow(value, handoffId)) {
          throw new Error('返回的工作流与当前任务不匹配。');
        }
      } catch (reason) {
        if (request === sequence.current && !background) {
          setWorkflowRead({ scope, error: messageOf(reason) || '暂时无法连接工作流', timedOut: reason?.name === 'TimeoutError' });
        }
        return;
      }
      if (request !== sequence.current) return;
      const restored = taskPlanDrafts.get(handoffId);
      if (restored && savedGoalWorkflowMatchesDraft(value, restored.steps)) {
        writePlanDraft(null);
        if (restored.needsReadback) setPlanSave({ scope, phase: 'complete', message: '已核对保存结果，计划与原草稿一致。' });
      }
      const previous = latestWorkflowRead.current;
      if (previous?.scope !== scope || JSON.stringify(previous.workflow) !== JSON.stringify(value)) {
        setWorkflowRead({ scope, workflow: value });
        if (value) onDeliveryRead?.(value);
      }
      if (!value && typeof adapter.getGoalWorkflowSuggestion === 'function') {
        try {
          const suggested = await readWithDeadline(() => adapter.getGoalWorkflowSuggestion(handoffId), controller);
          if (request === sequence.current) setSuggestion(suggested);
        } catch { if (request === sequence.current) setSuggestionUnavailable(true); }
      } else if (value && value.status !== 'child' && !value.parentHandoffId
        && typeof adapter.previewAssignedTaskControl === 'function'
        && value.steps?.some(step => step.status === 'dispatched' && step.childHandoffId)
        && !assignedControlOperation.current?.readback) {
        const readback = assignedControlReadbackVersion.current;
        const controls = await readAssignedControls(adapter, handoffId, controller);
        if (!disposed && readback === assignedControlReadbackVersion.current) setAssignedControls(controls);
      }
    };
    void load();
    return () => { disposed = true; sequence.current += 1; controller.abort(); };
  }, [scope, taskPlanDrafts, onDeliveryRead, liveRevision]);
  const openDeliveryAcceptance = (stepId) => {
    const target = document.getElementById(deliveryAcceptanceId(stepId));
    return Boolean(target && workflowRegion.current?.contains(target) && focusDeliveryAcceptance(target, onFocusDeliveryReceipt));
  };
  const focusWorkflowStep = (stepId, sourceResultId) => {
    const step = Array.from(workflowRegion.current?.querySelectorAll('[data-workflow-step]') ?? [])
      .find(element => element.dataset.workflowStep === stepId);
    const heading = step?.querySelector('header > h5');
    if (!heading) return false;
    const currentStep = workflow?.steps.find(item => item.id === stepId);
    const status = currentStep?.status;
    const submitControl = sourceResultId && currentStep?.childHandoffId === sourceResultId
      ? step.querySelector('[data-workflow-submit-result]:not(:disabled)') : null;
    const nextControl = submitControl ?? (['planned', 'rework'].includes(status)
      ? step.querySelector(workflowDispatchNext)
      : step.querySelector(status === 'submitted' ? workflowReviewNext
        : '[data-workflow-child-start]:not(:disabled), [data-workflow-child-result]:not(:disabled)'));
    if (status === 'submitted' || submitControl || nextControl?.hasAttribute('data-workflow-child-result')) {
      const criteria = step.querySelector('details.workflow-step-criteria');
      if (criteria) criteria.open = true;
    }
    if (onFocusDeliveryReceipt) onFocusDeliveryReceipt(nextControl || heading, heading, {
      withinTaskPane: true, keepTargetVisible: Boolean(nextControl),
    });
    else (nextControl || heading).focus();
    return true;
  };
  useEffect(() => {
    const pending = deliveryActionFocus.current;
    if (!pending) return;
    deliveryActionFocus.current = null;
    if (pending.scope !== scope) return;
    const active = workflowRegion.current?.ownerDocument.activeElement;
    if (active && active !== active.ownerDocument.body && active !== pending.control) return;
    if (pending.returned && focusWorkflowStep(pending.stepId)) return;
    if (!openDeliveryAcceptance(pending.stepId)) workflowRegion.current?.focus();
  }, [scope, workflow, deliveryReadVersions]);
  useEffect(() => {
    if (!deliveryFocus || loading) return;
    if (readError) {
      if (!busy) retryReadControl.current?.focus();
      return;
    }
    if (workflow) onDeliveryRead(workflow);
    let focused;
    let fallback;
    if (deliveryFocus.choosePending) {
      const pending = pendingWorkflowDeliveryAcceptances(workflow);
      focused = pending.length === 1 ? openDeliveryAcceptance(pending[0].stepId)
        : focusDeliveryAcceptance(pendingAcceptancePicker.current, onFocusDeliveryReceipt);
      fallback = '待验收步骤已变化。可在此查看当前进度。';
    } else {
      const receiptTarget = deliveryFocus.latestReceipt ? latestAcceptedWorkflowDelivery(workflow) : deliveryFocus;
      const step = receiptTarget && workflow?.steps.find(item => item.id === receiptTarget.stepId);
      focused = Boolean(step && step.attempt === receiptTarget.attempt && openDeliveryAcceptance(step.id));
      fallback = deliveryFocus.latestReceipt ? '暂未找到可查看的验收回执。可在此核对当前分工与成果。'
        : '该待终验步骤或轮次已变化，请核对当前工作流。';
    }
    if (!focused) {
      if (!error) setDeliveryFocusMessage(fallback);
      workflowRegion.current?.focus();
    }
    onDeliveryFocused(handoff.id, deliveryFocus);
  }, [busy, deliveryFocus, deliveryFocusRevision, loading, workflow, handoff.id, error, readError, onDeliveryFocused, onDeliveryRead, onFocusDeliveryReceipt]);
  useEffect(() => {
    if (!stepFocus || loading || readError) return;
    const frame = requestAnimationFrame(() => {
      const region = workflowRegion.current;
      if (region && region.ownerDocument.activeElement === region) {
        setStepFocusMessage(focusWorkflowStep(stepFocus.stepId, stepFocus.sourceResultId) ? '' : '原步骤暂不可定位，可查看当前工作流的现有步骤。');
      }
      onStepFocused?.(stepFocus);
    });
    return () => cancelAnimationFrame(frame);
  }, [stepFocus, loading, readError, workflow, onFocusDeliveryReceipt, onStepFocused]);
  const changeDraft = (id, field, value) => setDrafts((old) => ({ ...old, [id]: { ...(old[id] ?? {}), [field]: value } }));
  const act = async (input, focusControl) => {
    const archiving = input.action === 'archive' || input.action === 'read-archive';
    const request = sequence.current;
    const activity = workflowActionFeedback[input.action];
    const operation = activity && focusControl ? { ...activity, scope, stepId: input.stepId, control: focusControl } : null;
    if (operation) {
      if (busy || actionOperation.current?.scope === scope) return;
      actionOperation.current = operation;
      setActionActivity(operation);
    }
    const assignmentKey = activity?.kind === 'dispatch' || activity?.kind === 'review'
      ? assignmentDraftKey(handoff.id, input.stepId, input.attempt, activity.kind, input.resultDigest) : null;
    if (input.action === 'dispatch' || input.action === 'assign-review') {
      writeAssignment(assignmentKey, { agentId: input.agentId ?? input.reviewerAgentId, pending: input });
    }
    setError('');
    try {
      const saved = await onAction({ handoffId: handoff.id, ...input });
      if (operation?.kind === 'dispatch' && matchesTaskWorkflow(saved, handoff.id)) {
        const step = saved.steps.find(item => item.id === input.stepId);
        if (step?.attempt > input.attempt) operation.dispatchedAttempt = step.attempt;
      }
      if (input.action === 'accept-delivery' && matchesTaskWorkflow(saved, handoff.id)) {
        const attempt = saved.steps.find(item => item.id === input.stepId)?.attempts
          ?.find(item => item.attempt === input.attempt && item.resultDigest === input.resultDigest);
        if (attempt?.deliveryAcceptance?.resultDigest === input.resultDigest) {
          acceptanceNotes.delete(JSON.stringify([handoff.id, input.stepId, input.attempt, input.resultDigest]));
        }
      }
      if (input.action === 'return-delivery') {
        if (!matchesTaskWorkflow(saved, handoff.id)) throw new Error('goal-workflow-delivery-return-unconfirmed');
        acceptanceNotes.delete(JSON.stringify([handoff.id, input.stepId, input.attempt, input.resultDigest, 'return']));
      }
      if (archiving && !saved) throw new Error('goal-workflow-archive-unconfirmed');
      if (assignmentKey && request === sequence.current && matchesTaskWorkflow(saved, handoff.id) && assignments.has(assignmentKey)) {
        const step = saved.steps.find(item => item.id === input.stepId);
        if (activity.kind === 'dispatch' && step?.attempt > input.attempt) {
          setDrafts(old => {
            const next = { ...old };
            delete next[JSON.stringify([input.stepId, input.attempt, 'result'])];
            return next;
          });
        }
        const stillChoosing = step?.attempt === input.attempt && (activity.kind === 'dispatch'
          ? ['planned', 'rework'].includes(step.status) : step.status === 'submitted' && !step.reviewAssignment
            && step.attempts?.at(-1)?.resultDigest === input.resultDigest);
        writeAssignment(assignmentKey, stillChoosing ? { pending: null } : null);
      }
      if (saved && request === sequence.current) {
        if (archiving) setArchiveRecovery(null);
        if (['accept-delivery', 'return-delivery'].includes(input.action)) {
          deliveryActionFocus.current = { scope, stepId: input.stepId, control: focusControl, returned: input.action === 'return-delivery' };
        }
        sequence.current += 1;
        setWorkflow(saved);
      }
    } catch (reason) {
      if (['accept-delivery', 'return-delivery'].includes(input.action)) throw reason;
      if (archiving) {
        if (request === sequence.current) setArchiveRecovery({
          handoffId: handoff.id, readFailed: input.action === 'read-archive', timedOut: reason?.name === 'TimeoutError',
        });
        return;
      }
      if (request === sequence.current) setError(messageOf(reason));
    } finally {
      if (operation && actionOperation.current === operation) {
        actionOperation.current = null;
        setActionActivity({ ...operation, finished: true });
      }
    }
  };
  const refreshDelivery = async (stepId, focusControl) => {
    const request = sequence.current;
    const latest = await readWithDeadline(() => adapter.getGoalWorkflow(handoff.id));
    if (request !== sequence.current || !matchesTaskWorkflow(latest, handoff.id)) {
      throw new Error('goal-workflow-delivery-refresh-failed');
    }
    deliveryActionFocus.current = { scope, stepId, control: focusControl };
    setWorkflow(latest);
    onDeliveryRead(latest);
    setDeliveryReadVersions(old => ({ ...old, [stepId]: (old[stepId] ?? 0) + 1 }));
  };
  const reconcileCollector = async (step, control, checking = false) => {
    if (busy || actionOperation.current?.scope === scope) return;
    const key = assignmentDraftKey(handoff.id, step.id, step.attempt, 'collection');
    const request = sequence.current;
    const operation = { scope, stepId: step.id, control, kind: 'collection',
      label: checking ? '正在核对收集任务…' : '正在创建收集任务…' };
    actionOperation.current = operation;
    setActionActivity(operation);
    if (!checking) writeAssignment(key, { pending: true });
    try {
      if (!checking) await readWithDeadline(() => adapter.createGoalWorkflowCollectionHandoff({ handoffId: handoff.id, stepId: step.id }));
      if (request !== sequence.current) return;
      const latest = await readWithDeadline(() => adapter.getGoalWorkflow(handoff.id));
      if (request !== sequence.current || !matchesTaskWorkflow(latest, handoff.id)) return;
      const current = latest.steps.find(item => item.id === step.id);
      const sameAttempt = current && current.attempt === step.attempt && current.childHandoffId === step.childHandoffId;
      if (sameAttempt && !current.collectionAssignment && !checking) return;
      writeAssignment(key, sameAttempt && current.status === 'dispatched' && !current.collectionAssignment
        ? { pending: false, verifiedMissing: true } : null);
      sequence.current += 1;
      setWorkflow(latest);
      onDeliveryRead?.(latest);
    } catch {
      // A missing response leaves the original write unconfirmed. Read the workflow before another create.
    } finally {
      if (actionOperation.current === operation) {
        actionOperation.current = null;
        setActionActivity({ ...operation, finished: true });
      }
    }
  };
  const reconcileOwnerSave = async (step, key, control, submission) => {
    if (busy || actionOperation.current?.scope === scope) return;
    const checking = !submission;
    const pending = checking ? assignments.get(key) : {
      ...submission, pending: true, status: step.status,
      intent: { id: globalThis.crypto.randomUUID(), binding: goalWorkflowOwnerSaveBinding(step) },
    };
    if (!pending?.pending) return;
    const reviewing = pending.input.action === 'review';
    const label = reviewing ? '人工复核' : '结果提交';
    const request = sequence.current;
    const operation = { scope, stepId: step.id, control, kind: 'owner-save',
      label: checking ? `正在核对${label}…` : `正在保存${label}…` };
    actionOperation.current = operation;
    setActionActivity(operation);
    if (!checking) writeAssignment(key, { ...pending, feedback: null, error: null });
    try {
      const latest = checking ? await readWithDeadline(() => adapter.getGoalWorkflow(handoff.id))
        : await onAction({ handoffId: handoff.id, stepId: step.id, ...pending.input, ownerSave: pending.intent });
      if (request !== sequence.current) return;
      if (!matchesTaskWorkflow(latest, handoff.id)) throw new Error('goal-workflow-owner-save-unconfirmed');
      const current = latest.steps.find(item => item.id === step.id);
      const { id, binding } = pending.intent;
      const attempt = current?.attempts?.find(item => item.attempt === binding.attempt && item.childHandoffId === binding.childHandoffId);
      const confirmed = reviewing ? [attempt?.review, ...(attempt?.review?.history ?? [])].some(item => item?.ownerSaveId === id)
        : attempt?.submissionSaveId === id;
      if (!confirmed && !checking) throw new Error('goal-workflow-owner-save-unconfirmed');
      const sameAttempt = current?.attempt === binding.attempt && current?.childHandoffId === binding.childHandoffId;
      operation.advanceToReview = !reviewing && confirmed && sameAttempt && latest.status === 'active' && current?.status === 'submitted';
      operation.advanceToAcceptance = reviewing && pending.input.decision === 'accept' && sameAttempt
        && attempt?.review?.ownerSaveId === id && attempt.resultDigest === binding.resultDigest
        && typeof adapter.recordGoalWorkflowDeliveryAcceptance === 'function'
        && pendingWorkflowDeliveryAcceptances(latest).some(item => item.stepId === step.id && item.attempt === binding.attempt);
      const same = latest.status === 'active' && current?.status === pending.status && goalWorkflowOwnerSaveMatches(current, binding);
      if (confirmed || same) setDrafts(old => {
        const next = { ...old };
        if (confirmed) delete next[pending.draftKey];
        else next[pending.draftKey] ??= pending.draft;
        return next;
      });
      writeAssignment(key, { pending: false, error: null, draft: !confirmed && same ? pending.draft : null,
        acceptanceAttempt: operation.advanceToAcceptance ? binding.attempt : null,
        feedback: operation.advanceToAcceptance ? `第 ${binding.attempt} 轮复核已通过。请核对成果并确认验收。`
          : operation.advanceToReview ? `第 ${binding.attempt} 轮成果已提交，等待复核。`
          : confirmed ? `已核对第 ${binding.attempt} 轮${label}回执。` : same ? '本次保存尚无回执。草稿已保留，可继续修改或提交。'
          : '当前步骤已有变化。请核对最新轮次和记录。' });
      sequence.current += 1;
      if (operation.advanceToAcceptance) deliveryActionFocus.current = { scope, stepId: step.id, control };
      setWorkflow(latest);
      onDeliveryRead?.(latest);
    } catch (reason) {
      if (request !== sequence.current) return;
      const code = reason?.message;
      if (checking) {
        writeAssignment(key, { error: '暂时无法读取当前步骤，可以重新核对。' });
      } else if (['goal-workflow-owner-step-changed', 'goal-workflow-step-not-submittable',
        'goal-workflow-step-not-reviewable', 'goal-workflow-not-active', 'goal-workflow-rework-files-changed'].includes(code)) {
        writeAssignment(key, { error: '当前步骤、轮次或文件已变化，请核对当前状态。' });
      } else {
        const error = code === 'goal-workflow-review-checks-incomplete' ? '请逐项核对验收标准。所有检查通过后才能记录复核通过。'
          : code === 'goal-workflow-required-files-not-verified' ? '必交文件尚未核验。请核对本轮文件后再记录通过。'
          : ['goal-workflow-rework-files-binding-required', 'goal-workflow-rework-files-unverified',
            'manual-workflow-file-review-report-commit-mismatch'].includes(code) ? messageOf(reason) : null;
        if (error) {
          setDrafts(old => ({ ...old, [pending.draftKey]: old[pending.draftKey] ?? pending.draft }));
          writeAssignment(key, { pending: false, error });
        }
      }
    } finally {
      if (actionOperation.current === operation) {
        actionOperation.current = null;
        setActionActivity({ ...operation, finished: true });
      }
    }
  };
  const runAssignedControl = async (action, readback = false) => {
    if (assignedControlOperation.current) return;
    const operation = { readback };
    assignedControlOperation.current = operation;
    setAssignedControlBusy(true); setError('');
    if (readback) {
      assignedControlReadbackVersion.current += 1;
      setAssignedControls(undefined);
    }
    try { await action?.(operation); }
    catch (reason) { if (assignedControlOperation.current === operation) setError(messageOf(reason)); }
    if (assignedControlOperation.current !== operation) return;
    if (readback) {
      const records = await readAssignedControls(adapter, handoff.id);
      if (assignedControlOperation.current !== operation) return;
      setAssignedControls(records);
    }
    assignedControlOperation.current = null;
    setAssignedControlBusy(false);
  };
  const previewAssignedControl = (child) => {
    if (!assignedControls) return;
    const ttlMinutes = Number(assignedControlDrafts[child.id]?.ttlMinutes ?? 60);
    if (!Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) {
      setError('授权时长须为 1 至 1440 分钟。'); return;
    }
    const input = { parentHandoffId: handoff.id, childHandoffId: child.id, expiresAt: Date.now() + ttlMinutes * 60_000 };
    return runAssignedControl(async (operation) => {
      const preview = await adapter.previewAssignedTaskControl(input);
      if (assignedControlOperation.current !== operation) return;
      setAssignedControlDrafts((old) => ({ ...old, [child.id]: { ttlMinutes, preview: { input, previewDigest: preview.previewDigest, detail: preview } } }));
    });
  };
  const issueAssignedControl = (childId) => {
    const preview = assignedControlDrafts[childId]?.preview;
    if (!assignedControls || !preview) return;
    return runAssignedControl(() => {
      setAssignedControlDrafts((old) => { const next = { ...old }; delete next[childId]; return next; });
      return adapter.issueAssignedTaskControl({ ...preview.input, expiresAt: preview.detail.expiresAt,
        expectedPreviewDigest: preview.previewDigest });
    }, true);
  };
  const revokeAssignedControl = (controlId) => {
    if (assignedControls) return runAssignedControl(() => adapter.revokeAssignedTaskControl({ controlId }), true);
  };
  const statusText = (status) => ({ active: '进行中', complete: '已完成', archived: '已归档', planned: '待派发', dispatched: '已派发', submitted: '待复核', accepted: '已验收', accept: '验收通过', rework: '待返工', passed: '通过', pending_verification: '待核验', check_failed: '检查失败' })[status] ?? status;
  const stepIssues = !workflow ? steps.map(goalWorkflowStepValidation) : [];
  const runPlanOperation = async (control, phase) => {
    if (busy || planOperation.current?.scope === scope) return;
    const operation = { scope };
    planOperation.current = operation;
    planActionFocus.current = { scope, control };
    if (phase === 'saving') writePlanDraft({ steps, needsReadback: true });
    setPlanSave({ scope, phase });
    const request = sequence.current;
    try {
      const saved = phase === 'checking' ? await readWithDeadline(() => adapter.getGoalWorkflow(handoff.id))
        : await onAction({ handoffId: handoff.id, action: 'plan', acceptanceMode: 'itemized', steps: goalWorkflowPlanInput(steps) });
      if (request !== sequence.current) return;
      if (phase === 'checking' && saved === null) {
        writePlanDraft({ steps, needsReadback: false });
        setPlanSave({ scope, phase: 'empty', message: '本次未读到已保存的计划。草稿仍在，可以继续编辑或保存。' });
        return;
      }
      if (!matchesTaskWorkflow(saved, handoff.id)) throw new Error('返回的计划无法与当前任务核对。');
      if (savedGoalWorkflowMatchesDraft(saved, steps)) {
        writePlanDraft(null);
        setPlanSave({ scope, phase: 'complete', message: phase === 'checking' ? '已找到保存的计划。' : '分工已保存。' });
      } else setPlanSave(null);
      sequence.current += 1;
      setWorkflow(saved);
      if (phase === 'checking') onDeliveryRead?.(saved);
    } catch (reason) {
      if (request !== sequence.current) return;
      if (phase === 'saving' && reason?.code === 'plan-input-invalid') {
        writePlanDraft({ steps, needsReadback: false });
        setPlanSave({ scope, phase: 'invalid', message: messageOf(reason) });
        return;
      }
      const message = phase === 'checking' ? '当前计划读取失败。草稿已保留，可以再次核对。'
        : `计划保存未确认。${messageOf(reason)} 草稿已保留，请核对当前计划。`;
      setPlanSave({ scope, phase: 'unconfirmed', message });
    } finally {
      if (planOperation.current === operation) planOperation.current = null;
    }
  };
  const savePlan = (event) => {
    if (planLocked || busy || planOperation.current?.scope === scope) return;
    if (stepIssues.some((issues) => Object.values(issues).some(Boolean))) {
      setPlanValidationTask(handoff.id);
      requestAnimationFrame(() => {
        const invalidField = workflowRegion.current?.querySelector('fieldset [aria-invalid="true"]');
        const options = invalidField?.closest('.workflow-plan-options');
        if (options) options.open = true;
        if (onFocusPlanInput) onFocusPlanInput(invalidField);
        else {
          invalidField?.focus({ preventScroll: true });
          invalidField?.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
      });
      return;
    }
    void runPlanOperation(event.currentTarget, 'saving');
  };
  const executionKindLabel = (kind) => ({ local_text: '本机文本', archive_read: '读取档案', file_write: '写入文件', external_send: '外部发送', publish: '发布', terminal: '终端命令', spend: '资金操作', change_permissions: '修改权限', change_direction: '变更方向' })[kind] ?? kind;
  const hasStepInput = steps.length > 1 || steps.some((step) => (step.title.trim() && step.title !== suggestedTitle) || step.acceptance.trim() || step.requiredFilesText.trim()
    || step.executionKind !== 'local_text' || step.scenariosEnabled || Object.keys(step.scenarioDrafts).length > 0);
  const discardPlan = planDraft && (!planLocked || workflow) && <div className="button-row">
    {discardPlanTask === handoff.id ? <>
      <span>清空此任务的计划草稿？</span>
      <button ref={keepPlanDraftControl} className="button" type="button" disabled={busy} onClick={() => { planStepFocus.current = { scope, index: 0 }; setDiscardPlanTask(null); }}>保留计划草稿</button>
      <button className="button" type="button" disabled={busy} onClick={() => {
        setDiscardPlanTask(null); setPlanValidationTask(null); setPlanSave(null);
        planStepFocus.current = { scope, index: 0 };
        writePlanDraft(null);
      }}>确认清空</button>
    </> : <button className="button" type="button" disabled={busy} onClick={() => setDiscardPlanTask(handoff.id)}>清空计划草稿</button>}
  </div>;
  const archiveUnconfirmed = archiveRecovery?.handoffId === handoff.id && workflow?.status === 'complete';
  const archiveProgress = actionActivity?.scope === scope && actionActivity.kind === 'archive' && !actionActivity.finished;
  const canAcceptDelivery = !archiveUnconfirmed && workflow?.status !== 'archived' && typeof adapter.recordGoalWorkflowDeliveryAcceptance === 'function';
  const unconfirmedDeliveries = pendingWorkflowDeliveryAcceptances(workflow);
  const nextAcceptance = canAcceptDelivery ? unconfirmedDeliveries[0] : null;
  const activeStep = nextAcceptance ? null : activeWorkflowStep(workflow);
  const nextDeliveryAction = nextAcceptance ? <button className="button button-primary" type="button" disabled={busy}
    onClick={() => openDeliveryAcceptance(nextAcceptance.stepId)}>验收下一项 · {nextAcceptance.stepTitle}</button>
    : activeStep?.status === 'planned' && <button className="button button-primary" type="button" disabled={busy}
      onClick={() => focusWorkflowStep(activeStep.stepId)}>安排下一步 · {activeStep.title}</button>;
  const completedDelivery = workflow?.status === 'complete' ? completedWorkflowDeliverySummary(workflow) : null;
  const completedStatus = completedDelivery && completedDelivery.acceptedSteps === completedDelivery.totalSteps
    ? '已全部终验' : '步骤复核已完成';
  const pendingCount = unconfirmedDeliveries.length;
  const parentLink = workflowParentLink(handoff, workflow);
  const ceoAuthorizationPending = waitingForDispatch && !ceoContinuationIssued && (ceoWorkspaceRequired || ceoBudgetRequired);
  const continuationPanel = workflow?.status === 'active' && adapter.getGoalWorkflowContinuation
    ? <GoalWorkflowContinuationPanel adapter={adapter} handoff={handoff} ceoWorkspaceRequired={ceoWorkspaceRequired}
      ceoBudgetRequired={ceoBudgetRequired} issueAttempts={issueAttempts} onIssueChange={onIssueChange}
      workflow={workflow} agents={agents} decisionCapability={decisionCapability === true} busy={busy}
      onViewHandoff={(action, trigger) => openWorkflowSourceHandoff(action, handoffs, onViewHandoff, trigger,
        () => setError('当前来源任务或原执行记录尚未匹配。请刷新工作台后再核对。'))}
      onUpdated={async () => {
        const updated = await adapter.getGoalWorkflow(handoff.id);
        if (updated) setWorkflow(updated);
        await onRefreshWorkspace?.();
      }} /> : null;
  return <><section ref={workflowRegion} tabIndex={-1} id={`task-diagnostic-workflow-${handoff.id}`} className="team-workflow-details goal-workflow" aria-label="目标工作流"
    onFocus={(event) => {
      if (event.target === event.currentTarget && firstPlanInput.current) onFocusPlanInput?.(firstPlanInput.current, event.currentTarget);
    }}>
    <h4>{ceoAuthorizationPending ? (ceoWorkspaceRequired ? '待工作区授权' : '待追加执行授权') : '分工与验收'}</h4>
    {ceoAuthorizationPending && continuationPanel}
    {stepFocusMessage && <p role="status">{stepFocusMessage}</p>}
    {deliveryFocusMessage && <p role="status">{deliveryFocusMessage}</p>}
    {planStatus?.phase === 'complete' && waitingForDispatch && <p role="status">{planStatus.message}</p>}
    {workflow && planDraft && <details className="workflow-suggestion">
      <summary>查看保留的计划草稿</summary>
      <p>当前任务已有不同的计划。原草稿仍可在本次打开工作台期间查看。</p>
      <label>原计划草稿<textarea readOnly rows={8} value={steps.map((step, index) => {
        const scenarios = Object.entries(step.scenarioDrafts).map(([criterion, scenario]) =>
          [criterion, scenario.input, scenario.action, scenario.expected].filter(Boolean).join('\n'));
        return [`步骤 ${index + 1} · ${step.title || '未命名'}`, executionKindLabel(step.executionKind), step.acceptance, step.requiredFilesText, ...scenarios].filter(Boolean).join('\n');
      }).join('\n\n')} /></label>
      {discardPlan}
    </details>}
    {loading ? <p role="status">正在读取工作流…</p> : readError ? <div>
      <p role="alert">{currentRead.timedOut ? '读取工作流超时。可重试当前任务。' : `工作流读取失败：${readError}`}</p>
      <button ref={retryReadControl} className="button" type="button" disabled={busy} onClick={retryWorkflow}>重新读取工作流</button>
    </div> : !workflow ? <>
      <p>{suggestedTitle && !planDraft ? '第一步已沿用交办目标。确认标题并填写验收标准，保存后可选人派发。'
        : '写下每一步要交付的内容和验收标准。保存计划后，再选择执行人并确认派发。'}</p>
      {planDraft && <p className="note">草稿会在本次打开工作台期间保留，可以切换任务后回来继续。</p>}
      {suggestionUnavailable && <p role="status">模板建议暂不可用，可以手动填写计划。</p>}
      {suggestion?.kind && <div className="workflow-suggestion"><p>已有{suggestion.kind === 'video' ? '视频制作' : '软件实现'}模板建议；载入后仍是未保存草稿。</p>{suggestion.agentIds?.length > 0 && <small>匹配的项目 Agent：{suggestion.agentIds.map((id) => agents.find((agent) => agent.id === id)?.name ?? id).join('、')}</small>}<button className="button" type="button" disabled={busy || planLocked || hasStepInput} onClick={() => setSteps(suggestion.steps.map(goalWorkflowStepDraft))}>载入模板建议</button>{hasStepInput && <small>当前已输入内容保留；清空后才可载入模板。</small>}</div>}
      {steps.map((step, index) => <fieldset className="workflow-plan-step" key={index} disabled={planLocked}>
        <legend>步骤 {index + 1}</legend>
        {(() => {
          const issues = { ...stepIssues[index] };
          if (planValidationTask !== handoff.id) {
            issues.title = null;
            issues.acceptance = null;
          }
          const fieldId = (field) => `${planId}-step-${index}-${field}`;
          const remaining = GOAL_WORKFLOW_CHILD_GOAL_LIMIT - goalWorkflowStepGoalLength(step);
          const fileCount = goalWorkflowDraftRequiredFiles(step).length;
          const optionalLabels = [
            fileCount > 0 && `${fileCount} 个必交文件`,
            step.executionKind && step.executionKind !== 'local_text' && executionKindLabel(step.executionKind),
            step.scenariosEnabled && '逐项验收场景',
          ].filter(Boolean);
          const titleDescription = [step.title.length >= 160 && fieldId('title-help'), issues.title && fieldId('title-error')].filter(Boolean).join(' ');
          return <>
        <label>任务标题<input ref={index === 0 ? firstPlanInput : null} data-workflow-plan-title id={fieldId('title')} disabled={busy} maxLength={200} value={step.title}
          aria-required="true" aria-invalid={Boolean(issues.title)} aria-describedby={titleDescription || undefined}
          onChange={(event) => setSteps((old) => old.map((item, i) => i === index ? { ...item, title: event.target.value } : item))}
          placeholder="例如：核对发布说明并交付两份文件" /></label>
        {step.title.length >= 160 && <small id={fieldId('title-help')}>{step.title.length}/200 字。</small>}
        {issues.title && <p id={fieldId('title-error')} className="notice-error">{issues.title}</p>}
        <label><span id={fieldId('acceptance-label')}>验收标准</span><textarea id={fieldId('acceptance')} disabled={busy} maxLength={1000} rows={2} value={step.acceptance}
          aria-labelledby={fieldId('acceptance-label')}
          aria-required="true" aria-invalid={Boolean(issues.acceptance || issues.acceptanceCount || issues.childGoalLength)}
          aria-describedby={issues.acceptance || issues.acceptanceCount || issues.childGoalLength
            ? `${fieldId('acceptance-help')} ${fieldId('acceptance-error')}` : fieldId('acceptance-help')}
          onChange={(event) => setSteps((old) => old.map((item, i) => i === index ? updateGoalWorkflowDraftAcceptance(item, event.target.value) : item))}
          placeholder={'例如：发布版本号与发布日期一致\n下载链接可打开'} /></label>
        <small id={fieldId('acceptance-help')}>每行一项，最多 20 项。
          {remaining >= 0 && remaining <= 100 && `标题与验收标准合计还可填写 ${remaining} 字。`}</small>
        {(issues.acceptance || issues.acceptanceCount || issues.childGoalLength) && <p id={fieldId('acceptance-error')} className="notice-error">
          {[issues.acceptance, issues.acceptanceCount, issues.childGoalLength].filter(Boolean).join(' ')}</p>}
        <details className="workflow-plan-options">
          <summary>文件、执行与验收细则{optionalLabels.length > 0 && <> · <small>{optionalLabels.join(' · ')}</small></>}</summary>
          <div className="workflow-plan-option-fields">
            <label>执行类型<select disabled={busy} value={step.executionKind ?? 'local_text'} onChange={(event) => setSteps((old) => old.map((item, i) => i === index ? { ...item, executionKind: event.target.value } : item))}>{['local_text', 'archive_read', 'file_write', 'external_send', 'publish', 'terminal', 'spend', 'change_permissions', 'change_direction'].map((kind) => <option key={kind} value={kind}>{executionKindLabel(kind)}</option>)}</select></label>
            <label><span id={fieldId('files-label')}>必交文件（可选）</span><textarea id={fieldId('files')} disabled={busy} maxLength={4819} rows={2} value={step.requiredFilesText}
              aria-labelledby={fieldId('files-label')}
              aria-invalid={Boolean(issues.requiredFiles)} aria-describedby={issues.requiredFiles
                ? `${fieldId('files-help')} ${fieldId('files-error')}` : fieldId('files-help')}
              onChange={(event) => setSteps((old) => old.map((item, i) => i === index ? { ...item, requiredFilesText: event.target.value } : item))}
              placeholder="例如 release/README.md" /></label>
            <small id={fieldId('files-help')}>{fileCount}/20 个路径。每行填写一个相对路径，单个路径最多 240 字。</small>
            {issues.requiredFiles && <p id={fieldId('files-error')} className="notice-error">{issues.requiredFiles}</p>}
            <details className="workflow-plan-file-help"><summary>必交文件的派发要求</summary>
              <p>保存计划会记录文件路径。手工派发有必交文件的步骤时，需另行授权文件工具。为执行者新建「工作区内修改」会话，为独立复核者新建同工作区的「仅可查看」会话。</p>
            </details>
            <WorkflowScenarioDraft step={step} disabled={busy} errorId={issues.scenarios ? fieldId('scenarios-error') : undefined}
              onChange={(changes) => setSteps((old) => old.map((item, i) => i === index ? { ...item, ...changes } : item))} />
            {issues.scenarios && <p id={fieldId('scenarios-error')} className="notice-error">{issues.scenarios}</p>}
            {suggestion?.roleGuides?.length > 0 && <details><summary>选择岗位验收要点</summary>
              {suggestion.roleGuides.map((guide) => {
                const canAdd = goalWorkflowDraftWithRoleGuide(step, guide) !== step;
                return <details key={guide.roleKey ?? guide.roleLabel}><summary>{guide.roleLabel} · 版本 {guide.version}</summary>
                  <p>接收 {guide.input}</p><p>交付 {guide.deliverable}</p><p>审核 {guide.review}</p>
                  <p>交用户决定 {guide.escalation}</p><small>参考 {guide.source}</small>
                  <button className="button" type="button" disabled={busy || !canAdd}
                    onClick={() => setSteps((old) => old.map((item, i) => i === index ? goalWorkflowDraftWithRoleGuide(item, guide) : item))}>添加到本步骤验收</button>
                </details>;
              })}
            </details>}
          </div>
        </details>
          </>;
        })()}
        {steps.length > 1 && <button className="button" type="button" aria-label={`移除此步骤 · 步骤 ${index + 1}`} disabled={busy} onClick={() => {
          planStepFocus.current = { scope, index: Math.min(index, steps.length - 2) };
          setSteps((old) => old.filter((_, i) => i !== index));
        }}>移除此步骤</button>}
      </fieldset>)}
      {planStatus?.phase === 'saving' && <p role="status">正在保存计划…</p>}
      {planStatus?.phase === 'checking' && <p role="status">正在核对当前计划…</p>}
      {['unconfirmed', 'invalid'].includes(planStatus?.phase) && <p className="notice-error" role="alert">{planStatus.message}</p>}
      {planDraft?.needsReadback && !planStatus && <p role="status">上次保存结果尚未核对。请先读取当前任务的计划。</p>}
      {planStatus?.phase === 'empty' && <p role="status">{planStatus.message}</p>}
      <div className="workflow-plan-actions button-row">
        <button className="button" type="button" disabled={busy || planLocked || steps.length >= GOAL_WORKFLOW_MAX_STEPS}
          onClick={() => {
            planStepFocus.current = { scope, index: steps.length };
            setSteps((old) => [...old, emptyGoalWorkflowStepDraft()]);
          }}>添加步骤</button>
        <button ref={savePlanControl} className={planLocked ? 'button' : 'button button-primary'} type="button" disabled={busy || planLocked} onClick={savePlan}>保存工作流计划</button>
        {planDraft?.needsReadback && <button ref={checkPlanControl} className="button button-primary" type="button" disabled={busy || ['saving', 'checking'].includes(planStatus?.phase)}
          onClick={event => void runPlanOperation(event.currentTarget, 'checking')}>核对当前计划</button>}
        {discardPlan}
      </div>
      {steps.length >= GOAL_WORKFLOW_MAX_STEPS && <small>已达到 {GOAL_WORKFLOW_MAX_STEPS} 步上限。</small>}
    </> : workflow.status === 'child' || workflow.parentHandoffId ? <div className="execution-isolation-note">
      <p>{workflow.taskRelation?.stepTitle ? `工作流子任务 · ${workflow.taskRelation.stepTitle}` : '工作流子任务 · 所属步骤待核对'}</p>
      <p>在主任务查看完整分工、交付进度和验收。</p>
      {parentLink && typeof onViewHandoff === 'function' && <button className="button" type="button" disabled={busy}
        onClick={event => onViewHandoff(parentLink.task, { ...parentLink.options, trigger: event.currentTarget })}>返回主任务</button>}
    </div> : <>
      <div className="workflow-status-summary">
        {!ceoAuthorizationPending && <p aria-live="polite" data-workflow-action-focus={workflow.status === 'archived' ? 'archive' : undefined} tabIndex={workflow.status === 'archived' ? -1 : undefined}>
          状态：{archiveUnconfirmed ? '归档结果待核对' : workflow.status === 'complete' ? completedStatus
            : waitingForDispatch ? '待派发' : statusText(workflow.status)}
          {!archiveUnconfirmed && pendingCount > 0 && ` · ${pendingCount} 个步骤待终验`}
          {workflow.archivedAt ? ` · ${formatDate(workflow.archivedAt)}` : ''}
        </p>}
        {canAcceptDelivery && pendingCount === 1 && <button className="button" type="button" disabled={busy}
          onClick={() => openDeliveryAcceptance(unconfirmedDeliveries[0].stepId)}>前往验收</button>}
        {canAcceptDelivery && pendingCount > 1 && <details ref={pendingAcceptancePicker}>
          <summary>选择要验收的步骤</summary>
          <ul>{unconfirmedDeliveries.map(({ stepId, stepTitle }) => <li key={stepId}>
            <button className="button" type="button" disabled={busy}
              onClick={() => openDeliveryAcceptance(stepId)}>{stepTitle}</button>
          </li>)}</ul>
        </details>}
      </div>
      {workflow.status === 'active' && handoff.execution?.status === 'completed' && <p className="execution-isolation-note">CEO 已完成本次协调。目标仍在进行，请按下方步骤跟进交付和验收。</p>}
      <ol className="workflow-steps" role="list">{workflow.steps.map((step, index) => {
        const child = handoffs.find((item) => item.id === step.childHandoffId);
        const result = child ? completedResultForHandoff(child) : null;
        const canSubmitRecoveredFiles = child?.execution?.status === 'failed' && step.attempt > 1 && step.requiredFiles?.length > 0
          && ['native-text-model-request-not-authorized', 'native-text-model-request-budget-exhausted'].includes(child.execution.diagnostic?.internalNativeError);
        const ownerSaveKey = JSON.stringify([handoff.id, step.id, 'owner-save']);
        const ownerSave = assignments.get(ownerSaveKey);
        const pendingOwnerSave = Boolean(ownerSave?.pending);
        const ownerSaveBlocked = busy || pendingOwnerSave;
        const resultDraftKey = JSON.stringify([step.id, step.attempt, 'result']);
        const draft = drafts[resultDraftKey] ?? (ownerSave?.draftKey === resultDraftKey ? ownerSave.draft : null) ?? {};
        const resultDigest = step.attempts?.at(-1)?.resultDigest;
        const dispatchKey = assignmentDraftKey(handoff.id, step.id, step.attempt, 'dispatch');
        const reviewerKey = assignmentDraftKey(handoff.id, step.id, step.attempt, 'review', resultDigest);
        const dispatchDraft = assignments.get(dispatchKey);
        const reviewerDraft = assignments.get(reviewerKey);
        const pendingDispatch = dispatchDraft?.pending;
        const pendingReview = reviewerDraft?.pending;
        const assignment = step.reviewAssignment;
        const repeatedReview = Number.isSafeInteger(assignment?.reviewRound) && assignment.reviewRound > 1;
        const canOpenRepeatedReview = repeatedReview && assignment.attempt === step.attempt
          && step.attempts?.at(-1)?.attempt === step.attempt && /^[a-f0-9]{64}$/.test(resultDigest ?? '')
          && assignment.resultDigest === resultDigest && assignment.status !== 'missing'
          && typeof assignment.handoffId === 'string' && assignment.handoffId
          && typeof assignment.reviewerAgentId === 'string' && assignment.reviewerAgentId;
        const reviewTask = assignment && handoffs.find((item) => item.id === assignment.handoffId
          && item.agentId === assignment.reviewerAgentId && item.cardId === handoff.cardId);
        const collection = step.collectionAssignment;
        const collectionTask = collection && handoffs.find((item) => item.id === collection.handoffId && item.cardId === handoff.cardId
          && (!collection.coordinatorAgentId || item.agentId === collection.coordinatorAgentId));
        const collectionDraft = assignments.get(assignmentDraftKey(handoff.id, step.id, step.attempt, 'collection'));
        const assignmentProgress = actionActivity?.scope === scope && actionActivity.stepId === step.id
          && !actionActivity.finished ? actionActivity : null;
        const collectionProgress = assignmentProgress?.kind === 'collection' ? assignmentProgress : null;
        const ownerSaveProgress = assignmentProgress?.kind === 'owner-save' ? assignmentProgress : null;
        const canCheckOwnerSave = pendingOwnerSave && !ownerSaveProgress;
        const ownerSaveError = ownerSaveProgress ? null : ownerSave?.error;
        const acceptancePromptApplies = !ownerSave?.acceptanceAttempt || unconfirmedDeliveries.some(item =>
          item.stepId === step.id && item.attempt === ownerSave.acceptanceAttempt);
        const ownerSaveStatus = ownerSaveProgress?.label ?? (pendingOwnerSave
          ? '保存结果尚未确认。草稿已保留，请先核对当前步骤。' : acceptancePromptApplies ? ownerSave?.feedback : null);
        const currentReview = currentWorkflowReview(step);
        const inspectAttemptFile = typeof adapter.inspectGoalWorkflowDeliveryFile === 'function'
          ? observation => adapter.inspectGoalWorkflowDeliveryFile({ handoffId: handoff.id, stepId: step.id, ...observation }) : undefined;
        const deliveryDraftKey = JSON.stringify([handoff.id, step.id, step.attempt, resultDigest]);
        const returnDraftKey = JSON.stringify([handoff.id, step.id, step.attempt, resultDigest, 'return']);
        const deliveryReturnSteps = canAcceptDelivery && adapter.updateGoalWorkflow ? returnableWorkflowDeliverySteps(workflow, step.id) : [];
        const reviewKey = JSON.stringify([step.id, step.attempt, resultDigest]);
        const reviewDraft = drafts[reviewKey] ?? (ownerSave?.draftKey === reviewKey ? ownerSave.draft : null) ?? {};
        const submitResult = (event, input) => reconcileOwnerSave(step, ownerSaveKey, event.currentTarget,
          { input, draft, draftKey: resultDraftKey });
        const submitReview = (event, input) => reconcileOwnerSave(step, ownerSaveKey, event.currentTarget,
          { input, draft: reviewDraft, draftKey: reviewKey });
        const checkFor = (id) => reviewDraft.checks?.[id] ?? currentReview?.checks?.find((check) => check.itemId === id)
          ?? { status: 'pending_verification', evidence: '' };
        const editCheck = (id, field, value) => setDrafts((old) => ({
          ...old, [reviewKey]: { ...old[reviewKey], checks: {
            ...old[reviewKey]?.checks, [id]: { ...checkFor(id), [field]: value },
          } },
        }));
        const currentAssignedControl = child && assignedControls?.find((item) => item.childHandoffId === child.id
          && (item.status === 'authorized' && item.expiresAt > Date.now()
            || ['queued', 'running', 'outcome_unknown'].includes(item.status)));
        const expiredAssignedControl = child && assignedControls?.find((item) => item.childHandoffId === child.id
          && item.status === 'authorized' && item.expiresAt <= Date.now());
        const eligibleReviewers = agents.filter((agent) => agent.status === 'enabled' && agent.id !== step.assigneeId
          && (agent.projectName === null || agent.projectName === handoff.snapshot.card.projectName));
        const dispatchSelection = dispatchDraft?.agentId ?? step.assigneeId;
        const directDispatchAgent = step.status === 'planned' && soleCardOwner
          && (dispatchSelection == null || dispatchSelection === soleCardOwner.id) ? soleCardOwner : null;
        const reviewerSelection = assignment?.reviewerAgentId ?? reviewerDraft?.agentId ?? '';
        const dispatchAgent = directDispatchAgent ?? eligibleAgents.find(agent => agent.id === dispatchSelection);
        const reviewerAgent = eligibleReviewers.find(agent => agent.id === reviewerSelection);
        const filesBeforeDispatch = ['planned', 'rework'].includes(step.status) ? step.requiredFiles ?? [] : [];
        const compactOwnerReview = (step.executionKind ?? 'local_text') === 'local_text'
          && !(step.requiredFiles?.length) && !(step.acceptanceItems ?? []).some((item) => item.scenario);
        const executionProgress = workflowExecutionProgress(step, handoff, child);
        const executionActivity = executionProgress && workflowExecutionActivity(executionProgress.status);
        const childNeedsStart = executionProgress?.status === 'pending';
        const verifiedResult = executionProgress?.status === 'completed' && result;
        const submitOriginal = result && <button className={verifiedResult ? 'button button-primary' : 'button'}
          type="button" data-workflow-action-focus="owner-save" data-workflow-submit-result={verifiedResult ? true : undefined} disabled={ownerSaveBlocked || Boolean(collectionProgress)}
          onClick={event => submitResult(event, { action: 'submit' })}>{verifiedResult ? '提交原成果供复核' : '读取原成果并提交复核'}</button>;
        return <li key={step.id} data-workflow-step={step.id}>
          <header className="workflow-step-heading">
            <h5 tabIndex={-1}><span>步骤 {index + 1} · </span><span>{step.title}</span></h5>
            <div>
              {step.status !== 'accepted' && <span className="status-pill">{executionActivity?.[0] ?? statusText(step.status)}</span>}
              <span>{executionKindLabel(step.executionKind ?? 'local_text')}</span>
              {step.attempt > 0 && step.status !== 'accepted' && <span>第 {step.attempt} 轮</span>}
            </div>
          </header>
          <details className="workflow-step-criteria" open={step.status === 'planned' || undefined}>
            <summary>验收标准{filesBeforeDispatch.length > 0 && ` · ${filesBeforeDispatch.length} 个必交文件`}</summary>
            <p>{step.acceptance}</p>
            {filesBeforeDispatch.length > 0 && <ul className="workflow-planned-files" aria-label="必交文件">
              {filesBeforeDispatch.map(file => <li key={file}><code>{file}</code></li>)}
            </ul>}
            {step.acceptanceItems?.filter((item) => item.roleGuide).map((item) => <WorkflowRoleGuideSnapshot key={item.id} guide={item.roleGuide} />)}
            {step.acceptanceItems?.some((item) => item.scenario) && <details><summary>派发前已保存的验收场景</summary>
              <ol>{step.acceptanceItems.filter((item) => item.scenario).map((item) => <li key={item.id}>
                <b>{item.criterion}</b><WorkflowCheckScenario scenario={item.scenario} />
              </li>)}</ol>
            </details>}
          </details>
          {step.assigneeId && <p>执行人 · {agents.find((agent) => agent.id === step.assigneeId)?.name ?? step.assigneeId}</p>}
          {collection && <WorkflowRelatedTask title="CEO 结果收集任务" numberLabel="收集任务编号" assignment={collection}>
            <button className="button" type="button" disabled={busy} data-workflow-action-focus="collection"
              onClick={event => onViewHandoff(collectionTask ?? { id: collection.handoffId, cardId: handoff.cardId }, {
                preserveSameCardDraft: true, expectedCardId: handoff.cardId, expectedAgentId: collection.coordinatorAgentId, trigger: event.currentTarget,
              })}>{collectionTask ? '查看收集任务' : '读取收集任务详情'}</button>
          </WorkflowRelatedTask>}
          {['planned', 'rework'].includes(step.status) && <section className="workflow-step-actions" aria-label={`手动派发 · 步骤 ${index + 1}`}>
            {(pendingDispatch || eligibleAgents.length > 0) && <div className="button-row">
              {directDispatchAgent ? <span>执行人 · <b>{directDispatchAgent.name}</b></span>
                : <label>执行人<select data-workflow-dispatch-assignee aria-label={`手动派发执行人 · 步骤 ${index + 1}`} disabled={busy || Boolean(pendingDispatch) || !eligibleAgents.length}
                value={dispatchAgent?.id ?? ''} onChange={(event) => writeAssignment(dispatchKey, { agentId: event.target.value })}>
                <option value="">选择执行人</option>{eligibleAgents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select></label>}
              <button className={pendingDispatch ? 'button' : 'button button-primary'} type="button" data-workflow-action-focus="dispatch"
                disabled={busy || Boolean(pendingDispatch) || !dispatchAgent}
                onClick={event => act({ action: 'dispatch', stepId: step.id, attempt: step.attempt, agentId: dispatchAgent.id }, event.currentTarget)}>派发子任务</button>
              {pendingDispatch && <button className="button button-primary" type="button" disabled={busy} data-workflow-action-focus="dispatch"
                onClick={event => act({ ...pendingDispatch, action: 'read-dispatch' }, event.currentTarget)}>核对派发状态</button>}
            </div>}
            {pendingDispatch && !assignmentProgress && <p role="status">上次派发结果尚未核对。请先核对当前步骤。</p>}
            {!pendingDispatch && !eligibleAgents.length && <>
              <p className="note">暂无可用执行人。可启用原卡片负责人，或配置{projectName ? <>归属「{projectName}」的 Agent</> : '未归属项目的 Agent'}。</p>
              {onConfigureStepAgent && <button className="button button-primary" type="button" disabled={busy}
                data-workflow-action-focus="dispatch"
                onClick={() => onConfigureStepAgent(step.id, 'execution')}>前往 Agent 设置</button>}
            </>}
            {!pendingDispatch && eligibleAgents.length > 0 && dispatchSelection && !dispatchAgent && <p className="note">此前选择的执行 Agent 已不可用，请重新选择。</p>}
          </section>}
          {assignmentProgress?.kind === 'dispatch' && <p role="status">{assignmentProgress.label}</p>}
          {step.status === 'dispatched' && <div>
            {executionActivity ? <p className="note">{executionActivity[1]}。</p>
              : !result && <p className="note">打开子任务可看进度。如果任务尚未开始，请先在子任务里查看启动方式。</p>}
            {!verifiedResult && step.childHandoffId && step.assigneeId && <button className={childNeedsStart ? 'button button-primary' : 'button'}
              type="button" disabled={busy} data-workflow-action-focus="dispatch" data-workflow-child-start={childNeedsStart || undefined}
              onClick={event => onViewHandoff({ id: step.childHandoffId, cardId: handoff.cardId },
                { preserveSameCardDraft: true, expectedAgentId: step.assigneeId, trigger: event.currentTarget })}>{childNeedsStart
                ? '查看子任务启动条件' : child?.agentId === step.assigneeId && child.cardId === handoff.cardId
                  ? '查看已派发子任务' : '读取子任务详情'}</button>}
            {verifiedResult && <section className="workflow-step-actions" aria-label={`本轮成果 · 步骤 ${index + 1}`}>
              <div className="button-row">
                <button className="button" type="button" disabled={busy} data-workflow-child-result data-workflow-action-focus="dispatch"
                  onClick={event => onViewHandoff({ id: child.id, cardId: handoff.cardId }, {
                    preserveSameCardDraft: true, expectedCardId: handoff.cardId, expectedAgentId: step.assigneeId, openDeliverables: true,
                    sourceTaskAction: { handoffId: child.id, requestId: child.execution.requestId, sessionId: child.execution.sessionId },
                    trigger: event.currentTarget,
                  })}>查看本轮成果</button>
                {submitOriginal}
              </div>
            </section>}
            {child && adapter.previewAssignedTaskControl && <details className="assigned-task-control-panel">
              <summary>员工在授权范围内启动此子任务</summary>
              <p>需先为父任务和子任务分别签发当前有效的 Native 授权，并为子任务选择新会话或有效的历史共享会话。这里仅授权员工最多入队一次；不启动计划、不增加模型额度，也不把父任务权限转给子任务。</p>
              {!assignedControls ? <>
                <p role="status">{assignedControls === undefined ? '正在核对授权记录…' : '授权记录暂不可核对。'}</p>
                {typeof adapter.listAssignedTaskControls === 'function' && <button className="button" type="button"
                  disabled={busy || assignedControlBusy || assignedControls === undefined} onClick={() => runAssignedControl(null, true)}>重新读取授权记录</button>}
              </> : <>
              {assignedControls.filter((item) => item.childHandoffId === child.id).map((control) => <div key={control.controlId}>
                <p>授权状态：{control.status === 'authorized' && control.expiresAt <= Date.now() ? '已过期' : ({ authorized: '待使用', queued: '已入队', running: '执行中', completed: '已提交结果', outcome_unknown: '结果待人工核实', failed: '失败', cancelled: '已取消', revoked: '已撤回' })[control.status] ?? control.status} · 到期 {formatDate(control.expiresAt)}</p>
                {control.status === 'authorized' && <button className="button" type="button" disabled={busy || assignedControlBusy} onClick={() => revokeAssignedControl(control.controlId)}>撤回未使用授权</button>}
              </div>)}
              {expiredAssignedControl && !currentAssignedControl && <p role="note">授权已过期，请先撤回，再预览并签发新授权。</p>}
              {!currentAssignedControl && !expiredAssignedControl && <>
              <label>授权有效时长（分钟）<input type="number" min="1" max="1440" value={assignedControlDrafts[child.id]?.ttlMinutes ?? 60} disabled={busy || assignedControlBusy} onChange={(event) => setAssignedControlDrafts((old) => ({ ...old, [child.id]: { ttlMinutes: event.target.value === '' ? '' : Number(event.target.value) } }))} /></label>
              <button className="button" type="button" disabled={busy || assignedControlBusy} onClick={() => previewAssignedControl(child)}>预览本次授权</button>
              {assignedControlDrafts[child.id]?.preview && <div>
                <p>将绑定父任务、当前子任务/步骤/轮次，以及双方当前 Native 授权；到期 {formatDate(assignedControlDrafts[child.id].preview.detail.expiresAt)}，最多入队 1 次。</p>
                {assignedControlDrafts[child.id].preview.detail.choice === null && <p>员工只能在当前 Owner 已签发的会话/历史范围内选择；选择未完成前不能入队。</p>}
                <button className="button button-primary" type="button" disabled={busy || assignedControlBusy} onClick={() => issueAssignedControl(child.id)}>签发启动授权（不立即启动）</button>
              </div>}
              </>}
              </>}
            </details>}
            {!collection && (result || collectionDraft?.pending) && <div className="workflow-step-actions">
              {collectionDraft?.pending ? <>
                <button className="button" type="button" data-workflow-action-focus="collection" disabled={busy || Boolean(collectionProgress)}
                  onClick={event => reconcileCollector(step, event.currentTarget, true)}>核对收集任务</button>
                {!collectionProgress && <p role="status">上次创建结果尚未确认，请先核对当前步骤。</p>}
              </> : <>
                <button className={verifiedResult ? 'button' : 'button button-primary'} type="button" data-workflow-action-focus="collection"
                  disabled={busy || handoff.execution?.status !== 'completed' || typeof adapter.createGoalWorkflowCollectionHandoff !== 'function'}
                  onClick={event => reconcileCollector(step, event.currentTarget)}>创建 CEO 结果收集任务</button>
                {collectionDraft?.verifiedMissing && <p role="status">本轮尚未关联收集任务，可以创建。</p>}
              </>}
              {collectionProgress && <p role="status">{collectionProgress.label}</p>}
            </div>}
            {result ? !verifiedResult && submitOriginal : <details key={resultDraftKey} className="workflow-manual-result"
              open={canSubmitRecoveredFiles || ownerSave?.draftKey === resultDraftKey || undefined}>
              <summary>手动提交成果{draft.summary?.trim() && <small> · 有草稿</small>}</summary>
              <label>成果说明<textarea disabled={ownerSaveBlocked} maxLength={4000} rows={3} value={draft.summary ?? ''} onChange={(event) => changeDraft(resultDraftKey, 'summary', event.target.value)} placeholder="填写已收到的成果" /></label>
              {canSubmitRecoveredFiles ? <>
                <p>撤回原授权后，提交返工文件并为执行任务绑定原 Git 工作区。把必交文件和本轮运行报告一并列入绑定范围。提交后仍需独立审核。</p>
                <button className="button" type="button" data-workflow-action-focus="owner-save" disabled={ownerSaveBlocked || !draft.summary?.trim()} onClick={event => submitResult(event, {
                  action: 'submit-recovered-files', attempt: step.attempt, summary: draft.summary.trim(),
                })}>提交已落盘的返工文件</button>
              </> : null}
              <button className="button" type="button" data-workflow-action-focus="owner-save" disabled={ownerSaveBlocked || !draft.summary?.trim()} onClick={event => submitResult(event, {
                action: 'submit', summary: draft.summary.trim(),
              })}>提交结果供复核</button>
            </details>}
          </div>}
          {step.status !== 'planned' && <WorkflowDeliveryDetail key={`${step.attempt}:${resultDigest}:${currentReview?.fileDelivery?.snapshotId ?? ''}:${workspaceBindingVersions[child?.id] ?? 0}:${refreshToken}:${deliveryReadVersions[step.id] ?? 0}`} step={step} review={currentReview}
            source={child} agents={agents} statusText={statusText} busy={busy}
            allowInlineAcceptance={unconfirmedDeliveries.length === 1}
            nextDeliveryAction={nextDeliveryAction}
            onPreviewFile={step.result && resultDigest && child && inspectAttemptFile
              ? (file, logDigest) => inspectAttemptFile({ attempt: step.attempt, resultDigest, file, ...(logDigest ? { logDigest } : {}) })
              : undefined}
            onPreviewHistoricalFile={inspectAttemptFile}
            onAccept={canAcceptDelivery
              ? (input, control) => act({ ...input, action: 'accept-delivery' }, control) : undefined}
            onReturn={deliveryReturnSteps.length ? (input, control) => act({ ...input, action: 'return-delivery' }, control) : undefined}
            deliveryReturnSteps={deliveryReturnSteps}
            returnNote={acceptanceNotes.get(returnDraftKey) ?? ''}
            onReturnNoteChange={note => changeAcceptanceNote(returnDraftKey, note)}
            acceptanceNote={acceptanceNotes.get(deliveryDraftKey) ?? ''}
            onAcceptanceNoteChange={note => changeAcceptanceNote(deliveryDraftKey, note)}
            onRefresh={control => refreshDelivery(step.id, control)}
            onFocusReceipt={onFocusDeliveryReceipt}
            onViewWorkspace={workspaceBindingAvailable
              ? (source, trigger) => onViewHandoff(source, { preserveSameCardDraft: true, openWorkspace: true, trigger }) : undefined}
            onViewDeliverables={(source, trigger) => onViewHandoff(source, { preserveSameCardDraft: true, openDeliverables: 'files', trigger })} />}
          {assignment && <WorkflowRelatedTask title="独立复核任务" numberLabel="复核任务编号" assignment={assignment}
            reviewer={agents.find((agent) => agent.id === assignment.reviewerAgentId)}>
            {canOpenRepeatedReview && <button className="button" type="button" disabled={busy} data-workflow-action-focus="review"
              onClick={event => onViewHandoff({ id: assignment.handoffId, cardId: handoff.cardId }, {
                preserveSameCardDraft: true, expectedCardId: handoff.cardId, expectedAgentId: assignment.reviewerAgentId,
                sourceTaskAction: assignment, trigger: event.currentTarget,
              })}>查看本次复核任务</button>}
            {repeatedReview && !canOpenRepeatedReview && <small>本次复核任务暂不可核对</small>}
            {!repeatedReview && (reviewTask ? <button className="button" type="button" disabled={busy} data-workflow-action-focus="review"
              onClick={event => onViewHandoff(reviewTask, { preserveSameCardDraft: true, expectedAgentId: assignment.reviewerAgentId, trigger: event.currentTarget })}>查看复核任务</button>
              : assignment.reviewRound === 1 && assignment.attempt === step.attempt && assignment.resultDigest === resultDigest && <button className="button" type="button" disabled={busy} data-workflow-action-focus="review"
                onClick={event => act({ action: 'read-review-assignment', stepId: step.id, reviewerAgentId: assignment.reviewerAgentId, attempt: step.attempt, resultDigest }, event.currentTarget)}>读取复核任务详情</button>)}
          </WorkflowRelatedTask>}
          {step.status === 'submitted' && <>
            {!assignment && (pendingReview || eligibleReviewers.length > 0) && <section className="workflow-step-actions" aria-label={`独立复核 · 步骤 ${index + 1}`}>
              <h6>安排独立复核</h6>
              <div className="button-row">
                <label>独立复核人<select data-workflow-reviewer={Boolean(resultDigest) && !ownerSaveBlocked || undefined}
                  aria-label={`独立复核人 · 步骤 ${index + 1}`}
                  disabled={busy || Boolean(pendingReview) || !eligibleReviewers.length}
                  value={reviewerAgent?.id ?? ''} onChange={(event) => writeAssignment(reviewerKey, { agentId: event.target.value })}>
                  <option value="">选择与执行者不同的 Agent</option>{eligibleReviewers.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                </select></label>
                <button className={pendingReview ? 'button' : 'button button-primary'} type="button" data-workflow-action-focus="review"
                  disabled={ownerSaveBlocked || !reviewerAgent || !resultDigest || Boolean(pendingReview)}
                  onClick={event => act({ action: 'assign-review', stepId: step.id, reviewerAgentId: reviewerAgent.id, attempt: step.attempt, resultDigest }, event.currentTarget)}>创建独立复核任务</button>
                {pendingReview && <button className="button button-primary" type="button" disabled={busy} data-workflow-action-focus="review"
                  onClick={event => act({ ...pendingReview, action: 'read-review-assignment' }, event.currentTarget)}>核对复核分配</button>}
              </div>
              {pendingReview && !assignmentProgress && <p role="status">上次复核分配尚未核对。请先核对本轮成果。</p>}
              {!pendingReview && reviewerSelection && !reviewerAgent && <p className="note">此前选择的复核 Agent 已不可用，请重新选择。</p>}
            </section>}
            {assignmentProgress?.kind === 'review' && <p role="status">{assignmentProgress.label}</p>}
            <details key={reviewKey} className="workflow-owner-review" open={compactOwnerReview || undefined}>
              <summary>自行复核</summary>
              <p>对照本轮成果和验收标准，记录复核结论。</p>
              {step.acceptanceItems?.length > 0 ? <fieldset className="workflow-review-checks"><legend>本轮逐项复核 · 第 {step.attempt} 轮</legend>{step.acceptanceItems.map((item) => {
                const check = checkFor(item.id);
                const observed = check.status === 'passed' || check.status === 'rework';
                const mayRecordRun = observed || check.status === 'pending_verification';
                const recordedReproduction = workflowRunReproductionFromDraft(check);
                return <div className="workflow-review-check" key={item.id}>
                  <b>{item.criterion}</b>
                  <WorkflowCheckScenario scenario={item.scenario} />
                  <label>结果<select disabled={ownerSaveBlocked} value={check.status} onChange={(event) => editCheck(item.id, 'status', event.target.value)}>
                    {[['passed', '通过'], ['rework', '返工'], ['pending_verification', '待核验'], ['check_failed', '检查失败']]
                      .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select></label>
                  <label>证据或待核验原因<textarea disabled={ownerSaveBlocked} maxLength={2000} rows={2} value={check.evidence ?? ''}
                    onChange={(event) => editCheck(item.id, 'evidence', event.target.value)} placeholder="检查过程、实际结果及可复查的证据位置" /></label>
                  <details className="workflow-review-run-details" open={!compactOwnerReview
                    || Boolean(check.method || check.runStatus || check.runEvidence || check.runReproduction || check.fileVersion || check.runEnvironment || check.runReference || check.runLogDigest)
                    || undefined}>
                    <summary>运行记录与检查范围</summary>
                    {mayRecordRun && <label>检查方式<select disabled={ownerSaveBlocked} value={check.method ?? ''} onChange={(event) => editCheck(item.id, 'method', event.target.value)}>
                      <option value="">未登记</option><option value="static">静态审阅</option><option value="run">登记实际运行</option>
                    </select></label>}
                    {mayRecordRun && check.method && <label>受查文件版本{check.method === 'run' ? '（必填）' : '（可选）'}
                      <input disabled={ownerSaveBlocked} maxLength={64} value={check.fileVersion ?? ''} onChange={(event) => editCheck(item.id, 'fileVersion', event.target.value)} placeholder="Git 提交号或文件 SHA-256 指纹" />
                    </label>}
                    <label>运行状态<select disabled={ownerSaveBlocked} value={check.runStatus ?? check.runEvidence?.status ?? ''}
                      onChange={(event) => editCheck(item.id, 'runStatus', event.target.value)}>
                      <option value="">未登记</option>
                      {mayRecordRun && check.method === 'run'
                        ? <><option value="passed">通过</option><option value="failed">失败</option></>
                        : <><option value="skipped">跳过</option><option value="not_run">未运行</option></>}
                    </select></label>
                    {mayRecordRun && check.method === 'run' && <>
                      <label>运行环境<input disabled={ownerSaveBlocked} maxLength={240} value={check.runEnvironment ?? check.runEvidence?.environment ?? ''}
                        onChange={(event) => editCheck(item.id, 'runEnvironment', event.target.value)} /></label>
                      <label>运行记录位置<input disabled={ownerSaveBlocked} maxLength={500} value={check.runReference ?? check.runEvidence?.reference ?? ''}
                        onChange={(event) => editCheck(item.id, 'runReference', event.target.value)} placeholder="例如 logs/check.txt，可在绑定工作区预览" /></label>
                      <label>原始运行日志指纹（可选）<input disabled={ownerSaveBlocked} maxLength={64} value={check.runLogDigest ?? check.runEvidence?.logDigest ?? ''}
                        onChange={(event) => editCheck(item.id, 'runLogDigest', event.target.value)} placeholder="日志当时记录的 SHA-256，用于核对后来读取的文件" /></label>
                      <small>供独立复核的工作台运行报告使用报告中的 Git 提交号。运行日志的 SHA-256 填入上方日志指纹栏。</small>
                      <WorkflowRunReproductionDraft value={recordedReproduction} disabled={ownerSaveBlocked}
                        onChange={(value) => editCheck(item.id, 'runReproduction', value)} />
                      {check.status === 'passed' && recordedReproduction && !workflowRunScopeMatches(recordedReproduction)
                        && <small>实际检查范围缺失或有差异时，请记录为待核验。</small>}
                      {(check.runStatus ?? check.runEvidence?.status) === 'failed' && check.status === 'passed'
                        && <small>运行失败时，请将该项结果改为返工。</small>}
                    </>}
                  </details>
                </div>;
              })}</fieldset> : <p>旧工作流未保存逐项标准，继续使用原复核方式。</p>}
              <label>复核说明<textarea disabled={ownerSaveBlocked} maxLength={1000} rows={2} value={reviewDraft.note ?? ''} onChange={(event) => changeDraft(reviewKey, 'note', event.target.value)} /></label>
              {(() => {
                const checkValues = (step.acceptanceItems ?? []).map((item) => {
                  const check = checkFor(item.id);
                  const method = ['passed', 'rework', 'pending_verification'].includes(check.status) ? check.method : null;
                  const fileVersion = method ? check.fileVersion?.trim() : null;
                  const runStatus = check.runStatus ?? check.runEvidence?.status;
                  const logDigest = (check.runLogDigest ?? check.runEvidence?.logDigest)?.trim();
                  const reproduction = workflowRunReproductionFromDraft(check);
                  const runEvidence = method === 'run'
                    ? ['passed', 'failed'].includes(runStatus) && {
                      status: runStatus, environment: (check.runEnvironment ?? check.runEvidence?.environment)?.trim(),
                      reference: (check.runReference ?? check.runEvidence?.reference)?.trim(),
                      ...(logDigest ? { logDigest } : {}),
                      ...(reproduction ? { reproduction } : {}),
                    }
                    : ['skipped', 'not_run'].includes(runStatus) && { status: runStatus };
                  return { itemId: item.id, status: check.status, evidence: check.evidence?.trim(),
                    ...(method ? { method } : {}), ...(fileVersion ? { fileVersion } : {}),
                    ...(runEvidence ? { runEvidence } : {}) };
                });
                const checksReady = checkValues.every((check) => check.evidence
                  && (check.method !== 'run' || (check.runEvidence?.environment && check.runEvidence.reference))
                  && (!check.runEvidence?.logDigest || /^[a-f0-9]{64}$/i.test(check.runEvidence.logDigest))
                  && (!check.runEvidence?.reproduction || workflowRunReproductionValid(check.runEvidence.reproduction))
                  && (check.status !== 'passed' || !check.runEvidence?.reproduction || workflowRunScopeMatches(check.runEvidence.reproduction))
                  && !(check.status === 'passed' && check.runEvidence?.status === 'failed')
                  && (check.method !== 'run' && !check.fileVersion || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(check.fileVersion ?? '')));
                const review = (decision) => ({ action: 'review', decision, note: reviewDraft.note.trim(),
                  ...(checkValues.length ? { attempt: step.attempt, resultDigest, checks: checkValues } : {}) });
                const canRecordPending = checkValues.some((check) => check.status === 'pending_verification') && !checkValues.some((check) => check.status === 'check_failed');
                const canRecordFailure = checkValues.some((check) => check.status === 'check_failed');
                const canRework = checkValues.some((check) => check.status === 'rework') && !checkValues.some((check) => ['pending_verification', 'check_failed'].includes(check.status));
                const canAccept = checkValues.length > 0 && checkValues.every((check) => check.status === 'passed');
                const reviewBlocked = ownerSaveBlocked || !reviewDraft.note?.trim() || !checksReady;
                return <div className="button-row">
                  <button className="button button-primary" type="button" data-workflow-action-focus="owner-save" disabled={reviewBlocked || (step.acceptanceItems?.length && !canAccept)} onClick={event => submitReview(event, review('accept'))}>记录复核通过</button>
                  <button className="button" type="button" data-workflow-action-focus="owner-save" disabled={reviewBlocked || (step.acceptanceItems?.length && !canRework)} onClick={event => submitReview(event, review('rework'))}>记录返工</button>
                  {step.acceptanceItems?.length > 0 && <>
                    <button className="button" type="button" data-workflow-action-focus="owner-save" disabled={reviewBlocked || !canRecordPending} onClick={event => submitReview(event, review('pending_verification'))}>记录待核验</button>
                    <button className="button" type="button" data-workflow-action-focus="owner-save" disabled={reviewBlocked || !canRecordFailure} onClick={event => submitReview(event, review('check_failed'))}>记录检查失败</button>
                  </>}
                </div>;
              })()}
            </details>
            {!assignment && !pendingReview && !eligibleReviewers.length && <details className="workflow-step-actions">
              <summary>安排独立复核</summary>
              <p className="note">先启用或新建一位不同于执行人的 Agent。{projectName ? <>归属可留空或设为「{projectName}」。</> : '归属项目请留空。'}</p>
              {onConfigureStepAgent && <button className="button" type="button" disabled={ownerSaveBlocked}
                onClick={() => onConfigureStepAgent(step.id)}>前往 Agent 设置</button>}
            </details>}
          </>}
          <div className={canCheckOwnerSave ? 'workflow-step-actions' : undefined}>
            <p className="task-save-feedback" role="status" aria-atomic="true">{!ownerSaveError && ownerSaveStatus}</p>
            <p className="task-save-feedback" role="alert">{ownerSaveError}</p>
            {canCheckOwnerSave && <button className="button" type="button" data-workflow-action-focus="owner-save" disabled={busy}
              onClick={event => reconcileOwnerSave(step, ownerSaveKey, event.currentTarget)}>核对保存结果</button>}
          </div>
          {step.attempts?.length > 0 && <WorkflowAttemptHistory key={JSON.stringify([handoff.id, step.id])}
            workflow={workflow} handoffId={handoff.id} step={step} handoffs={handoffs} statusText={statusText}
            inspectAttemptFile={inspectAttemptFile} onViewHandoff={onViewHandoff} />}
        </li>;
      })}</ol>
      {fileReworkSteps.map(step => <RecoveredReviewReworkPanel key={`${handoff.id}:${step.id}`}
        adapter={adapter} handoffId={handoff.id} step={step} initialRead={initialReworkRead} agents={agents} busy={busy}
        onViewHandoff={typeof onViewHandoff === 'function' ? (id, expectedAgentId, trigger) => onViewHandoff({ id, cardId: handoff.cardId },
          { preserveSameCardDraft: true, expectedAgentId, trigger }) : undefined} />)}
      {archiveProgress && <p role="status">{actionActivity.label}</p>}
      {archiveUnconfirmed && <div>
        {!archiveProgress && <p role="alert">{archiveRecovery.readFailed ? '当前归档状态读取失败，请重试。'
          : archiveRecovery.timedOut ? '归档超过 15 秒仍未确认，请先核对归档状态。' : '归档结果待核对，请先读取当前状态。'}</p>}
        <button className="button button-primary" type="button" disabled={busy} data-workflow-action-focus="archive"
          onClick={event => act({ action: 'read-archive' }, event.currentTarget)}>核对归档状态</button>
      </div>}
      {workflow.status === 'complete' && !archiveUnconfirmed && (unconfirmedDeliveries.length > 0 ? <details className="team-workflow-details">
        <summary data-workflow-action-focus="archive">归档工作流</summary>
        <p>归档后，以下步骤将无法补记用户终验。</p>
        <ul>{unconfirmedDeliveries.map(({ stepId, stepTitle }) => <li key={stepId}>{canAcceptDelivery
          ? <button type="button" className="button" aria-label={'查看终验：' + stepTitle} disabled={busy}
            onClick={() => openDeliveryAcceptance(stepId)}>{stepTitle}</button> : stepTitle}</li>)}</ul>
        <button className="button" type="button" disabled={busy} onClick={event => act({ action: 'archive' }, event.currentTarget)}>仍要归档</button>
      </details> : <button className="button" type="button" disabled={busy} data-workflow-action-focus="archive"
        onClick={event => act({ action: 'archive' }, event.currentTarget)}>归档工作流</button>)}
      {!ceoAuthorizationPending && continuationPanel}
    </>}
    {error && workflow && <p role="alert">工作流操作失败：{error}</p>}
  </section>{relatedSections}</>;
}
