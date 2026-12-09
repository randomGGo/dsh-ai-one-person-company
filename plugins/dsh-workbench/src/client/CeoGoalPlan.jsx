import React, { useEffect, useId, useRef, useState } from 'react';
import { canRetryCeoBusiness, CEO_DECISION_LABELS, ceoBusinessChoiceNames, normalizeCeoGoalPlan } from '../shared/ceo-goal-plan.mjs';
import { businessWorkflowTemplateForGoal } from '../shared/business-workflow-templates.mjs';
import { canAssignCardAgent } from '../shared/saved-goal.mjs';
import { DEFAULT_CEO_AGENT_ID, DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../shared/default-organization.mjs';
import { GOAL_WORKFLOW_MAX_STEPS } from '../shared/goal-workflow-acceptance.mjs';
import { PROJECT_CAPABILITIES } from '../shared/operations-workspace.mjs';
import { formatTokenUsage } from '../shared/task-telemetry.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { nativeTextAuthorizationStatus } from './actions.mjs';

export function CeoGoalPlan({ adapter, target, agents, busy, canRequest, savedDraft, onDraftChange, onStaffing, onStaffingApproved, onApplied, onDecisionDeclined, onOpenProjectSource, openWorkspaceOnNeeded = false, children }) {
  const { id: targetId } = target;
  const automaticScopeId = useId();
  const [planState, setPlanState] = useState(target.ceoGoalProgress ?? null);
  const [scopePreview, setScopePreview] = useState(null);
  const [clarification, setClarification] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [progressReadFailed, setProgressReadFailed] = useState(false);
  const [checkingProgress, setCheckingProgress] = useState(false);
  const [progressCheck, setProgressCheck] = useState(null);
  const lock = useRef(false);
  const applyAttempt = useRef(null);
  const mounted = useRef(false);
  const previewHeading = useRef(null);
  const planHeading = useRef(null);
  const workspaceOpenAttempted = useRef(false);

  const latestPlan = useRef(planState);
  const planRequest = useRef(0);
  const phase = planState?.automation?.status;
  const shouldPoll = planState?.status === 'working' || ['staffing', 'in-progress'].includes(phase)
    || phase === 'planning' && ['prepared', 'ready'].includes(planState?.status);

  function publishPlan(value) {
    planRequest.current += 1;
    latestPlan.current = value;
    setPlanState(value);
    setProgressReadFailed(false);
  }

  async function check(controller) {
    const request = ++planRequest.current;
    try {
      const value = await readWithDeadline(() => adapter.getCeoGoalPlan({ targetId }), controller);
      if (mounted.current && request === planRequest.current) publishPlan(value);
    } catch (cause) {
      if (mounted.current && request === planRequest.current) throw cause;
    }
    return latestPlan.current;
  }

  useEffect(() => {
    const controller = new AbortController();
    mounted.current = true;
    void check(controller).catch(() => {
      if (latestPlan.current) setProgressReadFailed(true);
      else setError('暂时无法读取 CEO 方案，可重试或手动安排。');
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [adapter, targetId]);

  useEffect(() => {
    if (target.ceoGoalProgress && (!latestPlan.current || latestPlan.current.status === 'idle')) {
      publishPlan(target.ceoGoalProgress);
      setError('');
    }
  }, [target.ceoGoalProgress]);

  useEffect(() => {
    if (!shouldPoll || working) return;
    let cancelled = false;
    let controller;
    let timer = setTimeout(poll, 2500);
    async function poll() {
      controller = new AbortController();
      try { await check(controller); }
      catch { if (!cancelled) setProgressReadFailed(true); }
      if (!cancelled) timer = setTimeout(poll, 2500);
    }
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [adapter, targetId, shouldPoll, working]);
  useEffect(() => { if (scopePreview) previewHeading.current?.focus(); }, [scopePreview]);
  useEffect(() => {
    if (['ready', 'clarification', 'question', 'stale', 'unconfirmed'].includes(planState?.status)) planHeading.current?.focus();
  }, [planState?.status]);

  async function declineDecision() {
    const { handoffId, proposalDigest } = planState;
    const matches = state => state?.handoffId === handoffId && state.proposalDigest === proposalDigest
      && state.automation?.status === 'declined';
    let state;
    try {
      state = await readWithDeadline(() => adapter.declineCeoGoalDecision({ targetId, handoffId, proposalDigest }));
    } catch (cause) {
      state = await check().catch(() => null);
      if (!matches(state)) throw cause;
    }
    if (!mounted.current) return;
    publishPlan(state);
    if (matches(state)) onDecisionDeclined?.();
    planHeading.current?.focus();
  }

  async function operate(action) {
    if (busy || lock.current) return;
    lock.current = true;
    planRequest.current += 1;
    setWorking(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(message(cause)); }
    finally { lock.current = false; setWorking(false); }
  }

  function checkProgress(refreshSession = false) {
    return operate(async () => {
      setCheckingProgress(true);
      setProgressCheck(null);
      try {
        let current = await check();
        if (refreshSession && current.handoffId && current.handoffId === planState.handoffId
          && ['prepared', 'working', 'unconfirmed'].includes(current.status) && typeof adapter.refreshHandoff === 'function') {
          try { await readWithDeadline(() => adapter.refreshHandoff(current.handoffId)); }
          catch { /* Read the saved plan even if the session refresh fails. */ }
          current = await check();
        }
        setProgressCheck({ at: new Date(), status: current.status });
      } catch {
        setProgressReadFailed(true);
      } finally {
        setCheckingProgress(false);
      }
    });
  }

  useEffect(() => {
    const receipt = planState?.receipt;
    const awaitingScope = phase === 'needs-workspace' && planState?.automation?.reason === 'needs-file-workspace'
      || phase === 'needs-approval' && planState?.automation?.reason === 'execution-budget';
    if (!openWorkspaceOnNeeded || busy || working || workspaceOpenAttempted.current
      || planState?.status !== 'applied' || !awaitingScope
      || receipt?.targetId !== targetId || !receipt.handoffId || !receipt.cardId || receipt.firstTaskId) return;
    workspaceOpenAttempted.current = true;
    void operate(() => onApplied(receipt, planHeading.current, true));
  }, [openWorkspaceOnNeeded, busy, working, planState, phase, targetId, onApplied]);

  async function beginAutomaticArrangement() {
    try {
      publishPlan(await readWithDeadline(() => adapter.beginCeoGoal({ targetId })));
    } catch (cause) {
      const current = await check().catch(() => null);
      if (!current || current.status === 'idle') throw cause;
    }
  }

  async function prepare(retry = false, confirmedRewriteDigest = null) {
    setScopePreview(null);
    const state = await readWithDeadline(() => adapter.prepareCeoGoalPlan({ targetId,
      ...(retry && { previousHandoffId: planState.handoffId, clarification: confirmedRewriteDigest ? '' : clarification.trim(),
        ...(confirmedRewriteDigest && { confirmedRewriteDigest }) }) }));
    publishPlan(state);
    if (state.status !== 'prepared') return;
    const preview = await readWithDeadline(() => adapter.getNativeTextAuthorizationPreview({ handoffId: state.handoffId }));
    setScopePreview(preview);
  }

  async function requestPlan() {
    const handoffId = planState.handoffId;
    const current = await check();
    if (current.handoffId !== handoffId || current.status !== 'prepared') {
      setScopePreview(null);
      return;
    }
    const previous = await readWithDeadline(() => adapter.getNativeTextAuthorization(handoffId));
    if (nativeTextAuthorizationStatus(previous) !== 'active') {
      await readWithDeadline(() => adapter.issueNativeTextAuthorization({ handoffId,
        expectedPreviewDigest: scopePreview.previewDigestWithoutArchive, expiresAt: Date.now() + 600_000,
        maxModelRequests: 1, allowArchiveExcerpts: false, allowDshFileTools: false }));
    } else if (previous.provider !== scopePreview.provider || previous.model !== scopePreview.model
      || previous.maxModelRequests !== 1 || previous.allowArchiveExcerpts || previous.allowDshFileTools
      || previous.snapshotDigest !== scopePreview.snapshotDigest) {
      throw new Error('ceo-plan-authorization-changed');
    }
    setScopePreview(null);
    try { await readWithDeadline(() => adapter.executeHandoff(handoffId)); }
    catch (cause) {
      const result = await check();
      if (['prepared', 'stale'].includes(result.status)) throw cause;
      return;
    }
    await check();
  }

  const ready = planState?.status === 'ready' && !['planning', 'staffing'].includes(planState.automation?.status);
  const proposed = ready ? planState.proposal : null;
  const executionBoundary = planState?.automation?.reason === 'execution-boundary';
  const declined = phase === 'declined';
  const videoUnavailable = planState?.automation?.reason === 'video-output-unavailable';
  const capabilityApproval = planState?.automation?.reason === 'operating-capability-required' ? planState.automation.capability : null;
  const operating = planState?.operating ?? planState?.scope?.operating;
  const projectPrepared = planState?.status === 'prepared' && operating && !planState.automation;
  const draft = proposed && !executionBoundary && !declined && savedDraft?.digest === planState.proposalDigest ? savedDraft.plan : proposed;
  const chosen = draft?.kind === 'existing' ? planState.scope.cards.find(card => card.id === draft.cardId) : null;
  const projectName = chosen?.projectName ?? (draft?.kind === 'new' ? draft.projectName?.trim() : null);
  const owners = agents.filter(agent => agent.id !== DEFAULT_CEO_AGENT_ID && canAssignCardAgent(agent, projectName));
  const sameStaffingScope = draft && draft.kind === proposed.kind && (draft.kind === 'existing'
    ? draft.cardId === proposed.cardId : projectName === proposed.projectName);
  const staffedOwnerId = sameStaffingScope ? planState.staffedOwnerId : null;
  const waitingForStaff = planState?.automation?.status === 'needs-staffing';
  const approvalRole = planState?.automation?.approvalRole;
  const staffingProject = proposed?.kind === 'existing'
    ? planState.scope.cards.find(card => card.id === proposed.cardId)?.projectName : proposed?.projectName;
  const staffingReview = approvalRole && staffingProject && proposed?.steps?.length
    ? { targetId, handoffId: planState.handoffId, proposalDigest: planState.proposalDigest, projectName: staffingProject, approvalRole }
    : null;
  const approveStaffingHere = typeof adapter.createAgent === 'function';
  const canApproveStaffing = staffingReview && (approveStaffingHere || typeof onStaffing === 'function');
  const staffingManager = agents.find(agent => agent.id === DEFAULT_PROJECT_MANAGER_AGENT_ID && agent.status === 'enabled');
  const ownerId = waitingForStaff ? staffedOwnerId || draft?.ownerId : chosen?.responsibleAgentId || draft?.ownerId || staffedOwnerId;
  const owner = owners.find(agent => agent.id === ownerId);
  const edit = patch => onDraftChange({ digest: planState.proposalDigest, plan: { ...draft, ...patch } });
  const editStep = (index, patch) => edit({ steps: draft.steps.map((step, ordinal) => ordinal === index ? { ...step, ...patch } : step) });
  const blocked = busy || working;
  let validPlan = null;
  if (draft && owner && (draft.kind === 'new' || chosen)) {
    try { validPlan = normalizeCeoGoalPlan({ ...draft, ownerId, steps: draft.steps.map(step =>
      step.requiredFiles ? { ...step, requiredFiles: step.requiredFiles.map(file => file.trim()).filter(Boolean) } : step) }); }
    catch { /* Keep the current draft editable. */ }
  }
  const button = (label, onClick, disabled = false) =>
    <button type="button" className="button button-primary" disabled={blocked || disabled} onClick={onClick}>{label}</button>;
  const retryable = ['clarification', 'question', 'failed', 'invalid', 'stale'].includes(planState?.status);
  const decision = planState?.status === 'question' ? planState.proposal.decision : null;
  const decisionHeld = executionBoundary || declined || Boolean(planState?.scope?.automated && decision);
  const businessChoices = typeof adapter.beginCeoGoal === 'function' && canRetryCeoBusiness(planState)
    && planState.scope.businessCardIds?.length > 1 ? ceoBusinessChoiceNames(planState.scope.cards) : [];
  const template = businessWorkflowTemplateForGoal(target.goal);
  const approveStaffing = () => operate(async () => {
    const first = proposed.steps[0];
    try {
      const saved = await readWithDeadline(() => adapter.createAgent({
        requestId: `ceo-staffing-direct-${staffingReview.proposalDigest}`, name: approvalRole, projectName: staffingProject,
        managerId: staffingManager?.id ?? null, description: first.title, deliverables: first.acceptance,
        ceoStaffing: staffingReview,
      }));
      if (mounted.current) onStaffingApproved?.(saved);
    } catch (cause) {
      const current = await check().catch(() => null);
      if (current?.receipt?.targetId === targetId || current?.staffedOwnerId && current.staffedOwnerId !== staffedOwnerId) return;
      throw cause;
    }
    await check();
  });
  const apply = (event) => {
    const trigger = event.currentTarget;
    return operate(async () => {
      const key = JSON.stringify([planState.proposalDigest, validPlan]);
      if (applyAttempt.current?.key !== key) applyAttempt.current = { key, requestId: globalThis.crypto.randomUUID() };
      const { requestId } = applyAttempt.current;
      let receipt;
      try {
        receipt = await readWithDeadline(() => adapter.applyCeoGoalPlan({
          targetId, handoffId: planState.handoffId, proposalDigest: planState.proposalDigest, requestId, plan: validPlan,
        }));
      } catch (cause) {
        const result = await check();
        if (result.status !== 'applied' || result.receipt?.requestId !== requestId) throw cause;
        receipt = result.receipt;
      }
      if (receipt?.targetId !== targetId || !(receipt?.firstTaskId || receipt?.handoffId)) throw new Error('ceo-plan-receipt-invalid');
      publishPlan({ status: 'applied', receipt });
      if (mounted.current) await onApplied(receipt, trigger);
    });
  };

  return <><section className="ceo-goal-plan" aria-label="CEO 交办方案">
    <h3 data-ceo-plan-heading tabIndex={-1} ref={planHeading}>CEO 交办方案</h3>
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {capabilityApproval && <section aria-label="原项目能力补齐">
      <h4>补齐原任务所需能力</h4>
      <p>{capabilityApproval.kind === 'team' ? '视频剪辑团队' : PROJECT_CAPABILITIES[capabilityApproval.capability]} · {capabilityApproval.ready ? '已补齐，待核对' : '等待你确认'}</p>
      {planState.automation.advice && <p>{planState.automation.advice}</p>}
      <button className="button button-primary" type="button" disabled={blocked || typeof adapter.approveCeoOperatingCapability !== 'function'}
        onClick={() => operate(async () => publishPlan(await adapter.approveCeoOperatingCapability({ targetId, handoffId: planState.handoffId,
          proposalDigest: planState.proposalDigest, cardId: capabilityApproval.cardId, capability: capabilityApproval.capability })))}>
        {capabilityApproval.ready ? '核对并继续原任务' : capabilityApproval.kind === 'team' ? '补齐视频团队并继续' : '添加所需能力并继续'}
      </button>
    </section>}
    {planState?.automation?.reason === 'operating-source-changed' && operating && !operating.githubSource && <div className="button-row">
      <button className="button" type="button" disabled={blocked} onClick={() => onOpenProjectSource?.(operating.cardId)}>核对原项目来源</button>
    </div>}
    {(['github-source-required', 'douyin-source-required'].includes(planState?.automation?.reason)
      || planState?.automation?.reason === 'operating-source-changed' && operating?.githubSource)
      && (planState.receipt?.cardId || operating?.cardId) && <div className="button-row">
      <button className="button" type="button" disabled={blocked} onClick={() => onOpenProjectSource?.(planState.receipt?.cardId ?? operating.cardId)}>打开项目连接</button>
      <button className="button" type="button" disabled={blocked} onClick={() => operate(async () => {
        const updated = await adapter.beginCeoGoal({ targetId });
        publishPlan(updated);
      })}>核对连接并继续原任务</button>
    </div>}
    {progressReadFailed && <p role="status">暂时无法读取方案进度，已保留上次结果。{shouldPoll && '稍后自动重试。'}</p>}
    {checkingProgress && <p role="status">正在核对方案进度…</p>}
    {progressCheck && <p role="status">已核对方案状态 · {progressStatusText(progressCheck.status)} · {progressCheck.at.toLocaleTimeString()}</p>}
    {planState?.routing && <p role="status">CEO 识别为{planState.routing.kind === 'video' ? '视频制作' : '软件开发'}任务。</p>}
    {planState?.businessName && <p>业务归属 · {planState.businessName}</p>}
    {planState?.tokens && <CeoTokenUsage tokens={planState.tokens} />}
    <CeoAutomationProgress automation={planState?.automation} staffing={planState?.staffingProgress} adapter={adapter} />
    {(['ready', 'question'].includes(planState?.status) && (phase === 'needs-approval' || decision) || decisionHeld) && planState.progress?.sessionId
      && <CeoPlanProgress progress={planState.progress} adapter={adapter} label="CEO 拟案会话" />}
    {decisionHeld && !declined && planState.proposalDigest && typeof adapter.declineCeoGoalDecision === 'function'
      && <button type="button" className="button" disabled={blocked}
        onClick={() => operate(declineDecision)}>不执行此交办</button>}
    {canApproveStaffing && <section aria-label="补岗决定">
      <h4>需你决定 · 是否新增岗位</h4>
      <p>{staffingProject} · {approvalRole}{staffingManager ? ` · 上级 ${staffingManager.name}` : ''}。批准后由新成员接回原任务，文件操作仍需有效的工作区授权。</p>
      {approveStaffingHere && button('批准新增 Agent 并继续', approveStaffing)}
      {typeof onStaffing === 'function' && <button className="button" type="button" disabled={blocked}
        onClick={() => onStaffing({ projectName: staffingProject, missingRole: approvalRole,
          firstStep: proposed.steps[0], plannedProject: staffingReview })}>调整成员设置</button>}
    </section>}
    {!planState && !error && <p role="status">正在读取方案…</p>}
    {!planState && error && button('重新读取方案', () => operate(check))}
    {(planState?.status === 'idle' || projectPrepared) && typeof adapter.beginCeoGoal === 'function' && <>
      <p id={automaticScopeId}>目标已保存。请 CEO 自动安排即允许 CEO、人事、执行及复核使用当前 CEO 模型，合计最多 10 次请求，可能按 DSH 账户计费。文件仅在已有授权的工作区内处理。</p>
      <button type="button" className="button button-primary" aria-describedby={automaticScopeId} disabled={blocked}
        onClick={() => operate(beginAutomaticArrangement)}>请 CEO 自动安排</button>
      {!projectPrepared && <button type="button" className="button" disabled={blocked} onClick={() => operate(() => prepare())}>先核对拟案范围</button>}
    </>}
    {(planState?.status === 'idle' && typeof adapter.beginCeoGoal !== 'function' || planState?.status === 'prepared' && !scopePreview && !projectPrepared
      && !['planning', 'staffing'].includes(planState.automation?.status)) && <>
      <p>先核对拟案范围。CEO 会建议归属、负责人和验收步骤。</p>
      {button('请 CEO 拟方案', () => operate(() => prepare()))}
    </>}
    {planState?.status === 'prepared' && ['planning', 'staffing'].includes(planState.automation?.status) && <>
      <CeoPlanProgress progress={planState.progress} checkedAt={progressCheck?.at} adapter={adapter} label="CEO 拟案进度" />
      {button('核对方案进度', () => checkProgress(true))}
    </>}
    {planState?.status === 'prepared' && scopePreview && <section aria-label="CEO 拟案授权范围">
      <h4 tabIndex={-1} ref={previewHeading}>核对本次拟案范围</h4>
      <p>模型 · {scopePreview.provider}/{scopePreview.model}　请求上限 · 1 次　有效期 · 10 分钟</p>
      <p>发送本目标、澄清内容、候选卡片与成员摘要。档案正文、文件及业务工具关闭。</p>
      {!canRequest && <p role="status">DSH 模型或本次请求校验尚未就绪。你可以保留目标并手动安排。</p>}
      <details><summary>查看发送的数据</summary>
        <p>{target.goal}</p>
        {planState.scope.confirmedRewrite && <section aria-label="已确认的需求改写">
          <p>已确认的目标 · {planState.scope.confirmedRewrite.goal}</p>
          <ul>{[...planState.scope.confirmedRewrite.deliverables, ...planState.scope.confirmedRewrite.acceptance,
            ...planState.scope.confirmedRewrite.constraints].map((item, index) => <li key={index}>{item}</li>)}</ul>
        </section>}
        {planState.scope.clarification && <p>补充 · {planState.scope.clarification}</p>}
        <ul aria-label="候选卡片">{planState.scope.cards.map(card => <li key={card.id}>{card.title} · {card.projectName || '无归属项目'}</li>)}</ul>
        <ul aria-label="候选成员">{planState.scope.members.map(member => <li key={member.id}>{member.name} · {member.roleLabel || '未设置岗位'} · {member.projectName || '全局'}</li>)}</ul>
      </details>
      {button('授权并请 CEO 拟方案', () => operate(requestPlan), !canRequest)}
    </section>}
    {planState?.status === 'working' && <>
      <CeoPlanProgress progress={planState.progress} checkedAt={progressCheck?.at} adapter={adapter} label="CEO 拟案进度" />
      {button('核对方案进度', () => checkProgress(true))}
    </>}
    {planState?.status === 'unconfirmed' && <>
      <p role="status">本次拟案状态待核实。你可以核对原请求或手动安排。</p>
      {button('核对原请求', () => checkProgress(true))}
    </>}
    {retryable && <>
      {planState.status === 'clarification' ? <section aria-label="需求澄清结果">
        <p>{planState.proposal.reason}</p>
        <p>原始目标 · {target.goal}</p>
        <h4>相关术语</h4>
        <dl>{planState.proposal.terms.map(item => <React.Fragment key={item.term}>
          <dt>{item.term}</dt><dd>{item.meaning} · {item.whenToUse}</dd>
        </React.Fragment>)}</dl>
        <h4>成熟做法</h4>
        <ul>{planState.proposal.approaches.map(item => <li key={item.name}><b>{item.name}</b> · {item.description}（取舍：{item.tradeoff}）</li>)}</ul>
        <h4>建议</h4>
        <p>{planState.proposal.recommendation.approach} · {planState.proposal.recommendation.why}</p>
        <h4>可能遗漏</h4><ul>{planState.proposal.omissions.map(item => <li key={item}>{item}</li>)}</ul>
        {planState.proposal.uncertainties.length > 0 && <><h4>仍待核实</h4>
          <ul>{planState.proposal.uncertainties.map(item => <li key={item.question}>{item.question} · {item.basis}</li>)}</ul></>}
        <h4>来源依据</h4>
        {planState.proposal.sources.length > 0 ? <ul>{planState.proposal.sources.map(item =>
          <li key={item.url}>{item.title} · {item.publisher} · {item.url} · 支持：{item.supports}</li>)}</ul>
          : <p>未附可核验来源；仍需确认的事项已列在待核实中。</p>}
        <h4>建议改写</h4>
        <p>{planState.proposal.rewrite.goal}</p>
        <p>交付物：{planState.proposal.rewrite.deliverables.join('；')}</p>
        <p>完成标准：{planState.proposal.rewrite.acceptance.join('；')}</p>
        <p>限制：{planState.proposal.rewrite.constraints.join('；') || '未增加限制'}</p>
      </section> : planState.status === 'question' ? <>
        {decision && <section aria-label={declined ? '原决策建议' : '需董事长决定'}>
          <h4>{declined ? '原决策建议' : '需董事长决定'} · {CEO_DECISION_LABELS[decision.category]}</h4>
          <p>CEO 建议 · {decision.recommendation}</p>
          <p>影响 · {decision.impact}</p>
        </section>}
        <p>{planState.proposal.reason}</p>
        {decisionHeld && <p>{planState.proposal.question}</p>}
        {!decisionHeld && businessChoices.length === 0 && <label>{planState.proposal.question}<textarea maxLength={500} value={clarification} disabled={blocked}
          onChange={event => setClarification(event.target.value)} /></label>}
      </> : <p role="status">{planState.status === 'stale' ? (decisionHeld ? '任务归属已变化，原拟案仅供查看。' : '任务归属已变化，请重新拟案或手动安排。')
        : planState.status === 'invalid' ? 'CEO 未返回可核对的方案。' : '本次拟案未完成。'}</p>}
      {!decisionHeld && (planState.status === 'clarification'
        ? button('确认改写并继续拟案', () => operate(() => prepare(true, planState.proposalDigest)))
        : businessChoices.length > 0 ? <div role="group" aria-label="请选择交办所属业务" className="detail-actions">
          {businessChoices.map(name => <React.Fragment key={name}>{button(`按「${name}」继续`, () => operate(async () => {
            const state = await readWithDeadline(() => adapter.beginCeoGoal({ targetId,
              previousHandoffId: planState.handoffId, clarification: name }));
            publishPlan(state);
          }))}</React.Fragment>)}
        </div>
          : button(decision ? '记录答复并核对拟案范围' : '重新核对拟案范围', () => operate(() => prepare(true)), planState.status === 'question' && !planState.proposal.businessConflict && !clarification.trim()))}
    </>}
    {draft && (decisionHeld || videoUnavailable) && <section aria-label={declined ? '已结束的交办方案' : executionBoundary ? '待决定的交办方案' : '已保留的视频方案'}>
      {decisionHeld && <p>{draft.reason}</p>}
      <p>拟归业务 · {staffingProject}</p>
      <ol>{draft.steps.map((step, index) => <li key={index}>{step.title} · {step.acceptance}</li>)}</ol>
    </section>}
    {draft && !capabilityApproval && !canApproveStaffing && !decisionHeld && !videoUnavailable && <>
      <p>{draft.reason}</p>
      {template && <details>
        <summary>{template.title}流程模板</summary>
        <ol>{template.steps.map(step => <li key={step.title}>{step.title} · {step.recommendedRole}</li>)}</ol>
        {button('用模板替换步骤', () => edit({ steps: template.steps.map(({ title, acceptance }) => ({ title, acceptance, executionKind: 'local_text' })) }))}
      </details>}
      <div className="form-grid">
        <label>业务归属<select value={draft.kind} disabled={blocked} onChange={event => edit({
          kind: event.target.value, cardId: planState.scope.cards[0]?.id ?? '', title: '', projectName: '', ownerId: null,
        })}>
          <option value="existing" disabled={!planState.scope.cards.length}>关联已有卡片</option><option value="new">新建卡片</option>
        </select></label>
        {draft.kind === 'existing' ? <label>业务卡片<select value={draft.cardId || ''} disabled={blocked}
          onChange={event => edit({ cardId: event.target.value, ownerId: null })}>
          <option value="">选择业务卡片</option>{planState.scope.cards.map(card => <option key={card.id} value={card.id}>{card.title}</option>)}
        </select></label> : <>
          <label>新卡片标题<input value={draft.title ?? ''} maxLength={120} disabled={blocked} onChange={event => edit({ title: event.target.value })} /></label>
          <label>项目名称<input value={draft.projectName ?? ''} maxLength={120} disabled={blocked} onChange={event => edit({ projectName: event.target.value })} /></label>
        </>}
        {chosen?.responsibleAgentId ? <p>卡片负责人 · {owner?.name ?? '当前负责人不可用'}（沿用）</p>
          : staffedOwnerId && owner?.id === staffedOwnerId ? <p>CEO 已安排负责人 · {owner.name}</p>
          : <label>负责人<select value={owner?.id || ''} disabled={blocked}
            onChange={event => edit({ ownerId: event.target.value || null })}>
            <option value="">选择负责人</option>{owners.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select></label>}
      </div>
      {draft.steps.map((step, index) => <fieldset key={index}><legend>{index === 0 ? '第一步 · 确认后待启动' : `步骤 ${index + 1}`}</legend>
        <label>任务标题<input value={step.title} maxLength={200} disabled={blocked} onChange={event => editStep(index, { title: event.target.value })} /></label>
        <label>验收标准<textarea value={step.acceptance} maxLength={1000} disabled={blocked} onChange={event => editStep(index, { acceptance: event.target.value })} /></label>
        <details open={step.executionKind === 'file_write' || undefined}><summary>文件与执行要求</summary>
          <label>执行方式<select value={step.executionKind} disabled={blocked} onChange={event => editStep(index, {
            executionKind: event.target.value, ...(event.target.value === 'local_text' && { requiredFiles: [] }),
          })}><option value="local_text">文字交付</option><option value="file_write">文件交付</option></select></label>
          {step.executionKind === 'file_write' && <label>必交文件（每行一个相对路径）<textarea value={(step.requiredFiles ?? []).join('\n')}
            disabled={blocked} onChange={event => editStep(index, { requiredFiles: event.target.value.split('\n') })} /></label>}
        </details>
        {draft.steps.length > 1 && <button className="button" type="button" disabled={blocked}
          aria-label={`移除步骤 ${index + 1}`} onClick={() => edit({ steps: draft.steps.filter((_, ordinal) => ordinal !== index) })}>移除步骤</button>}
      </fieldset>)}
      {draft.steps.length < GOAL_WORKFLOW_MAX_STEPS && <button className="button" type="button" disabled={blocked}
        onClick={() => edit({ steps: [...draft.steps, { title: '', acceptance: '', executionKind: 'local_text' }] })}>添加后续步骤</button>}
      {!owner && <p>缺少可用负责人{draft.missingRole ? ` · 建议岗位 ${draft.missingRole}` : ''}。</p>}
      {!owner && !planState.scope.automated && !chosen?.responsibleAgentId && typeof onStaffing === 'function' && button('查看补岗建议',
        () => onStaffing({ projectName, missingRole: draft.missingRole, firstStep: draft.steps[0],
          plannedProject: draft.kind === 'new' || sameStaffingScope ? { targetId, handoffId: planState.handoffId, proposalDigest: planState.proposalDigest, projectName } : null }))}
      {!owner && chosen?.responsibleAgentId && <p>请在手动安排中处理卡片负责人，或改选业务归属。</p>}
      {owner && <p>{draft.kind === 'new' ? '新建卡片' : '关联卡片'} · {chosen?.title ?? draft.title}　执行人 · {owner.name}。第一步派发后待你授权和启动。</p>}
      {owner && !validPlan && <p>请补齐卡片和步骤。文件交付需要填写必交文件，标题与验收标准需符合长度限制。</p>}
      {owner && button('确认方案并派发第一步', apply, !validPlan)}
    </>}
    {planState?.status === 'applied' && <>
      <p role="status">{planState.receipt.firstTaskId ? '方案已落实到任务。' : '方案已保存，可查看任务和待处理事项。'}</p>
      <CeoPlanProgress progress={planState.executionProgress} adapter={adapter} />
      {planState.progress?.sessionId && <CeoPlanProgress progress={planState.progress} adapter={adapter} label="CEO 拟案会话" />}
      {button('核对方案进度', () => checkProgress())}
      {button(planState.receipt.firstTaskId ? '查看第一步任务' : '查看任务与方案', event => {
        const trigger = event.currentTarget;
        return operate(() => onApplied(planState.receipt, trigger));
      })}
    </>}
    {working && !checkingProgress && <p role="status">正在处理，请稍候…</p>}
  </section>{!decisionHeld && children}</>;
}

function CeoTokenUsage({ tokens }) {
  const coverage = record => `${record.knownRequests}/${record.requests} 次有回执`;
  const amount = record => record.usage
    ? formatTokenUsage(record.usage, true)
    : '用量未提供';
  return <details className="handoff-box" aria-label="本次交办 Token 用量">
    <summary>交办 Token 用量 · {amount(tokens)}{tokens.status === 'partial' && '（部分记录）'}
      {tokens.requests > 0 && ` · ${coverage(tokens)}`}</summary>
    {tokens.stages.length > 0 && <ul>
      {tokens.stages.map(stage => <li key={stage.handoffId}>{stage.label} · {amount(stage)} · {coverage(stage)}</li>)}
    </ul>}
  </details>;
}

export function CeoTaskTokenUsage({ adapter, targetId, handoffId }) {
  const [tokens, setTokens] = useState(null);
  const [readStatus, setReadStatus] = useState('loading');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let retried = false;
    let controller;
    let timer;
    const read = async () => {
      controller = new AbortController();
      try {
        const plan = await readWithDeadline(() => adapter.getCeoGoalPlan({ targetId }), controller);
        if (cancelled) return;
        retried = false;
        const matches = plan.receipt?.handoffId === handoffId;
        setTokens(matches ? plan.tokens : null);
        setReadStatus(matches && plan.tokens ? 'available' : 'unavailable');
        if (matches && plan.automation?.status === 'in-progress') timer = setTimeout(read, 2500);
      } catch {
        if (cancelled) return;
        setReadStatus(retried ? 'unavailable' : 'retrying');
        if (!retried) {
          retried = true;
          timer = setTimeout(read, 2500);
        }
      }
    };
    void read();
    return () => { cancelled = true; controller.abort(); clearTimeout(timer); };
  }, [adapter, targetId, handoffId, retry]);
  return <>
    {tokens && <CeoTokenUsage tokens={tokens} />}
    {readStatus === 'retrying' && <p role="status">暂时无法读取最新的交办 Token 用量，正在自动重试。</p>}
    {readStatus === 'unavailable' && <div className="handoff-box">
      <p role="status">暂时无法读取最新的交办 Token 用量。</p>
      <button className="text-link" type="button" onClick={() => { setReadStatus('loading'); setRetry(value => value + 1); }}>重试读取用量</button>
    </div>}
    {readStatus === 'loading' && !tokens && <p role="status">正在读取交办 Token 用量…</p>}
  </>;
}

function CeoPlanProgress({ progress, checkedAt = null, adapter, label = '任务进度' }) {
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  if (!progress?.phase && !progress?.agentName && !progress?.sessionId) return null;
  const phaseLabels = {
    planning: 'CEO 正在判断业务并拟定分工',
    staffing: '人事正在查找可复用的 Agent',
    'needs-staffing': '现有 Agent 暂不匹配，正在整理补岗建议',
    queued: '已派发，正在排队',
    running: '正在执行',
    starting: '正在启动 DSH 会话',
    pending: '已分派，等待调度',
    completed: '执行已完成，等待复核',
    review: '正在复核',
    awaiting_owner: '等待你验收',
    failed: '执行遇到问题',
    interrupted: '原会话中断，等待核对',
    cancelled: '任务已取消',
    queued_paused: '队列已暂停',
    pending_authorization: '等待本任务所需授权',
  };
  const reviewPhase = progress.role === 'reviewer' ? { running: '正在复核', completed: '复核会话已结束' }[progress.phase] : null;
  const missingResult = progress.resultMissing
    ? (progress.role === 'reviewer' ? '复核回合已结束，未收到复核结论' : 'DSH 回合已结束，未收到任务结果正文')
    : null;
  const staffingPhase = label === '人事查岗进度' && progress.phase === 'completed' ? '查岗已完成' : null;
  const planningPhase = label === 'CEO 拟案会话' && progress.phase === 'completed' ? 'CEO 拟案已完成' : null;
  return <section aria-label={label} className="ceo-plan-progress">
    <p role="status">{missingResult ?? staffingPhase ?? planningPhase ?? reviewPhase ?? phaseLabels[progress.phase] ?? progress.phase}{progress.agentName ? ` · ${progress.agentName}` : ''}</p>
    {checkedAt && <small>已核对进度 · {checkedAt.toLocaleTimeString()}</small>}
    {progress.sessionId && <>
      <button type="button" className="button" disabled={opening || typeof adapter.openHandoffSession !== 'function'} onClick={async () => {
        setOpening(true);
        setOpenError('');
        try { await adapter.openHandoffSession(progress.handoffId); }
        catch { setOpenError('暂时无法打开此任务的 DSH 会话。'); }
        finally { setOpening(false); }
      }}>{opening ? '正在打开会话…' : '打开 DSH 会话'}</button>
      {openError && <small role="alert">{openError}</small>}
    </>}
  </section>;
}

function CeoAutomationProgress({ automation, staffing, adapter }) {
  if (!automation && !staffing) return null;
  const messages = {
    planning: 'CEO 正在判断业务归属并拟定任务。',
    staffing: '人事正在查找可复用的 Agent。',
    'needs-staffing': '人事未找到合适的现有 Agent，需要确认补岗安排。',
    'needs-workspace': '该任务需要指定工作区后才能继续。',
    'needs-approval': '当前步骤超出已有授权，等待你决定。',
    'in-progress': 'CEO 正在安排执行与复核。',
    'awaiting-acceptance': '独立复核已完成，结果待你验收。',
    'needs-clarification': 'CEO 有一项会影响交付的事项需要确认。',
    'native-not-ready': 'DSH 文本模型未就绪，任务目标已保存。',
    'model-scope-changed': '模型线路与已核对范围不同，等待重新核对。',
    'execution-budget': '当前模型请求额度不足以覆盖执行和独立复核。',
    'independent-reviewer-required': '没有可用的独立复核 Agent，等待补充安排。',
    'needs-file-workspace': '该任务需要指定文件工作区后才能继续。',
    'staffing-unavailable': '人事岗位暂不可用，CEO 会保留目标和当前进度。',
    'staffing-scope-changed': '人事查岗后，候选成员的技能配置已变化。原交办已保留。',
    'staffing-no-match': '人事未找到可复用的 Agent，等待补岗决定。',
    'staffing-expired': '补岗建议的有效期已结束，可在原任务手动安排。',
    'execution-boundary': '执行步骤超出当前授权范围，等待你决定。',
    'owner-declined': '你已决定不执行。原方案和会话仍可查看。',
    'ceo-plan-business-changed': '原业务卡片已变化。请核对归属后从原交办继续。',
    'video-output-unavailable': '当前 DSH 未连接可用的视频剪辑或渲染工具。原目标和方案已保留，成片任务尚未启动。',
    'video-materials-required': '从原任务授权素材和输出目录后可开始剪辑。',
    'operating-capability-required': '人事已核对原项目，补齐所需能力后继续同一任务。',
    'operating-source-changed': '项目来源已变化。请核对原交办的仓库或账号后再决定。',
    'github-source-required': '请在原项目检查 GitHub 模块版本、连接与权限，再刷新本任务所需的数据。',
    'douyin-source-required': '请在原项目连接抖音账号并取回本任务需要的数据。',
    'independent-review-did-not-accept': '独立复核尚未通过，请查看原复核会话。',
    'independent-review-result-unknown': '独立复核结果待核实，请查看原复核会话。',
    'stage-failed': '当前步骤未完成，可在原任务中核对已有成果和会话。',
    'progress-unconfirmed': '执行状态暂时无法确认，可核对原任务记录。',
  };
  return <section aria-label="自动安排进度">
    {automation?.status === 'blocked' && <h4>处理受阻</h4>}
    {staffing && <CeoPlanProgress progress={staffing} adapter={adapter} label="人事查岗进度" />}
    {automation && <p role="status">{messages[automation.reason] ?? messages[automation.status] ?? automation.reason ?? automation.status}</p>}
    {automation?.advice && <p>{automation.advice}</p>}
  </section>;
}

function progressStatusText(status) {
  return ({ working: '仍在处理中', ready: '方案已就绪', applied: '方案已保存', unconfirmed: '结果待核实',
    failed: '本次拟案失败', stale: '目标状态已变化', invalid: '方案需要检查', idle: '尚未开始' })[status] ?? '状态已更新';
}

function message(cause) {
  const code = cause?.message ?? '';
  if (code === 'ceo-plan-business-choice-required') return '请填写上面列出的一个项目或卡片名称，原交办仍保留。';
  if (code === 'ceo-plan-execution-boundary') return '本次执行超出当前授权，方案已保留，等待你决定。';
  if (code === 'ceo-plan-card-changed' || code === 'ceo-plan-stale' || code === 'ceo-plan-card-owner-changed') return '方案或卡片已变化，请刷新核对，或手动安排。';
  if (code === 'ceo-plan-authorization-changed') return '已有授权与本次范围不同，请核对此任务的授权记录。';
  if (code === 'native-not-ready') return 'CEO 的 DSH 模型尚未就绪。目标已保存，模型可用后可以继续原交办。';
  if (/route|model|模型|ceo/i.test(code) && /unavailable|unsupported|未就绪|不可用/i.test(code)) return '拟案条件尚未就绪，请核对 CEO 的 DSH 模型，或手动安排。';
  if (cause?.name === 'TimeoutError') return '本次操作还没有确认。可重试核对，原目标仍保留。';
  return code || '操作暂未确认，可刷新核对或手动安排。';
}
