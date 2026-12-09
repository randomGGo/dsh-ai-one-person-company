import { createHash, randomUUID } from 'node:crypto';
import { taskIsHidden } from './task-archive.mjs';
import { ORG_LIMITS } from '../../../../src/shared/org-types.ts';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { canRetryCeoBusiness, ceoGoalRequiresSeparateSteps } from '../shared/ceo-goal-plan.mjs';
import { canAssignCardAgent } from '../shared/saved-goal.mjs';
import { PREVIEW_TASK_WORKFLOW_AGENT_ID } from './preview-company-roles.mjs';
import { canExecuteCeoSpecialty, ceoGoalRequiresDecision, ceoStaffingRole } from './ceo-goal-routing.mjs';
import { minimumRoutineStepRequests } from './goal-workflow-continuation.mjs';

const ROUTINE_MODEL_REQUESTS = 8;
const SCOPE_LIFETIME = 60 * 60_000;

function staffingSkillNames(agent, skills) {
  return skills.filter(skill => agent.skillIds?.includes(skill.id)).map(skill => skill.name);
}

export function createCeoGoalAutomation({
  store, goalWorkflow, readPlan, prepare, apply, resolveRoute, start, isReady, nativeAuthorization, continuation, getWorkspaceSelection,
  canPrepareVideoTask = () => false, getSourceBlocker = () => null,
  inspectOperatingCapability = () => null, provisionOperatingCapability = null, operatingMemberAllowed = () => true,
  bindExistingOperatingScope = null,
}) {
  const find = targetId => store.db.prepare('SELECT * FROM workbench_ceo_goal_automation WHERE target_id=?').get(targetId);
  const previousPlan = store.db.prepare('SELECT previous_handoff_id FROM workbench_ceo_goal_plans WHERE target_id=?');
  const workflowReviews = store.db.prepare(`SELECT review_handoff_id,step_id,attempt,review_round
    FROM workbench_goal_workflow_reviews WHERE root_handoff_id=? ORDER BY attempt,review_round`);
  const workflowCollections = store.db.prepare(`SELECT task_handoff_id,step_id,attempt
    FROM workbench_goal_workflow_collections WHERE root_handoff_id=? ORDER BY attempt`);
  const findByHandoff = handoffId => store.db.prepare('SELECT target_id FROM workbench_ceo_goal_automation WHERE plan_handoff_id=? OR staff_handoff_id=?')
    .get(handoffId, handoffId);
  const markPaused = (reason, targetId) => store.db.prepare('UPDATE workbench_ceo_goal_automation SET pause_reason=? WHERE target_id=?')
    .run(reason, targetId);
  const advancing = new Map();
  const beginning = new Map();

  function progress(id) {
    const task = id && store.getHandoff(id);
    if (!task) return null;
    const execution = task.execution;
    const sessionCreated = execution.sessionId && store.getAgentSessionState({ employeeId: task.agentId, taskId: task.id })
      ?.some(binding => binding.isCurrent && binding.sessionId === execution.sessionId);
    return { handoffId: task.id, phase: execution.status, agentName: task.snapshot.agent?.name ?? null,
      ...(execution.status === 'failed' && execution.diagnostic?.code === 'RESULT_TEXT_MISSING' ? { resultMissing: true } : {}),
      ...(sessionCreated ? { sessionId: execution.sessionId } : {}) };
  }

  function tokenUsage(row, state, workflow) {
    const stages = new Map();
    const add = (id, label) => { if (id && !stages.has(id)) stages.set(id, label); };
    add(previousPlan.get(row.target_id)?.previous_handoff_id, 'CEO 前次拟案');
    add(row.plan_handoff_id, 'CEO 拟案');
    add(row.staff_handoff_id, '人事查岗');
    add(state.receipt?.handoffId, '交办任务');
    if (workflow) {
      const reviews = workflowReviews.all(workflow.handoffId);
      const collections = workflowCollections.all(workflow.handoffId);
      for (const step of workflow.steps) {
        for (const attempt of step.attempts) {
          const round = `${step.title} · 第 ${attempt.attempt} 轮`;
          add(attempt.childHandoffId, `${round}执行`);
          for (const review of reviews) {
            if (review.step_id === step.id && review.attempt === attempt.attempt) {
              add(review.review_handoff_id, `${round}复核${review.review_round > 1 ? ` · 第 ${review.review_round} 次` : ''}`);
            }
          }
          for (const collection of collections) {
            if (collection.step_id === step.id && collection.attempt === attempt.attempt) add(collection.task_handoff_id, `${round}收集`);
          }
        }
      }
    }
    add(state.receipt?.firstTaskId, '首步任务');
    const { total, byTask } = store.getNativeTaskTokenUsage([...stages.keys()]);
    return { ...total, stages: [...stages].flatMap(([handoffId, label]) => {
      const usage = byTask.get(handoffId);
      return usage.requests ? [{ handoffId, label, ...usage }] : [];
    }) };
  }

  function operatingCapability(operating) {
    if (!operating) return null;
    return inspectOperatingCapability({ cardId: operating.cardId, capability: operating.capability });
  }

  function read(targetId, state = readPlan(targetId)) {
    const row = find(targetId);
    if (!row || state.handoffId && state.handoffId !== row.plan_handoff_id) return state;
    const planTask = store.getHandoff(row.plan_handoff_id);
    const staffingProgress = progress(row.staff_handoff_id);
    let automationState = row.pause_reason
      ? { status: row.pause_reason === 'owner-declined' ? 'declined' : 'blocked', reason: row.pause_reason }
      : { status: staffingProgress && state.status === 'ready' ? 'staffing' : 'planning' };
    if (!row.pause_reason && ['failed', 'invalid', 'stale', 'unconfirmed'].includes(state.status)) {
      automationState = { status: 'blocked', reason: 'ceo-plan-' + state.status };
    }
    if (!row.pause_reason && state.status === 'question') {
      automationState = { status: state.proposal.decision ? 'needs-approval' : 'needs-clarification' };
    }
    if (!row.pause_reason && state.status === 'clarification') automationState = { status: 'needs-clarification' };
    if (['staffing-no-match', 'staffing-unavailable', 'staffing-scope-changed'].includes(row.pause_reason)) {
      automationState.status = 'needs-staffing';
      const staffingTask = staffingProgress && store.getHandoff(staffingProgress.handoffId);
      const advice = staffingProgress?.phase === 'completed' && parseStaffingResult(staffingTask?.execution.result?.summary);
      if (advice?.reason) automationState.advice = advice.reason;
      if (row.pause_reason === 'staffing-no-match') {
        const role = staffingTask?.snapshot.ceoStaffingScope?.role;
        if (row.expires_at <= Date.now()) automationState.reason = 'staffing-expired';
        else if (advice?.agentId === null && role) {
          automationState.approvalRole = role.slice(0, ORG_LIMITS.maxRoleLabelLength);
        } else automationState.reason = 'staffing-unavailable';
      }
    }
    if (row.pause_reason === 'execution-boundary' || row.pause_reason === 'execution-budget'
      || row.pause_reason === 'model-scope-changed' || row.pause_reason === 'independent-reviewer-required'
      || ['video-materials-required', 'github-source-required', 'douyin-source-required', 'operating-capability-required', 'operating-source-changed'].includes(row.pause_reason)) {
      automationState.status = 'needs-approval';
    }
    const operating = state.scope?.operating ?? state.operating ?? null;
    if (row.pause_reason === 'operating-capability-required' && state.status === 'ready') {
      const staffingTask = staffingProgress?.phase === 'completed' && store.getHandoff(staffingProgress.handoffId);
      const advice = staffingTask && parseStaffingResult(staffingTask.execution.result?.summary);
      try { automationState.capability = operatingCapability(operating); } catch { /* The associated card is no longer available. */ }
      if (advice?.reason) automationState.advice = advice.reason;
    }
    const workflow = state.status === 'applied' ? goalWorkflow.get(state.receipt.handoffId) : null;
    if (state.status === 'applied') {
      const firstTaskId = state.receipt.firstTaskId ?? workflow?.steps?.[0]?.childHandoffId ?? null;
      const active = workflow?.steps?.find(step => step.status !== 'accepted') ?? workflow?.steps?.at(-1);
      const reviewId = active?.reviewAssignment?.handoffId;
      const stageProgress = progress(reviewId ?? active?.childHandoffId ?? firstTaskId);
      const executionProgress = stageProgress && { ...stageProgress, role: reviewId ? 'reviewer' : 'executor' };
      const grant = continuation.get(state.receipt.handoffId);
      if (grant && row.pause_reason !== 'progress-unconfirmed') {
        const stageBlocked = grant.reason === 'stage-failed' || grant.reason?.startsWith('independent-review');
        // These public limits describe an active grant. The scheduler pauses it if another stage needs approval.
        const running = ['active', 'budget-exhausted', 'dispatch-limit-reached'].includes(grant.status);
        automationState = { status: grant.status === 'complete' ? 'awaiting-acceptance'
          : running ? 'in-progress' : stageBlocked ? 'blocked' : 'needs-approval',
          reason: grant.reason ?? null };
      } else if (!row.pause_reason) {
        automationState = advancing.has(targetId) ? { status: 'in-progress' } : { status: 'blocked', reason: 'progress-unconfirmed' };
      } else if (row.pause_reason === 'needs-file-workspace') {
        automationState = { status: 'needs-workspace', reason: row.pause_reason };
      }
      const card = store.getCard(state.receipt.cardId);
      state = { ...state, receipt: { ...state.receipt, firstTaskId }, executionProgress,
        businessName: card?.projectName ?? card?.title ?? null };
    }
    let tokens = null;
    try { tokens = tokenUsage(row, state, workflow); } catch { /* Observational data must not block progress. */ }
    return { ...state, automation: automationState, progress: progress(row.plan_handoff_id), tokens,
      staffingProgress, ...(operating && { operating }), routing: planTask?.snapshot.ceoPlanScope?.routing ?? null };
  }

  function decisionHeld(targetId, state) {
    const row = find(targetId);
    if (!row) return false;
    if (['execution-boundary', 'owner-declined'].includes(row.pause_reason)) return true;
    const current = state ?? readPlan(targetId);
    return current.handoffId === row.plan_handoff_id && current.status === 'question' && Boolean(current.proposal.decision);
  }

  function declineDecision({ targetId, handoffId, proposalDigest }) {
    return store.transaction(() => {
      const state = readPlan(targetId);
      const row = find(targetId);
      if (!proposalDigest || !row || state.handoffId !== handoffId || row.plan_handoff_id !== handoffId
        || state.proposalDigest !== proposalDigest || !['ready', 'question', 'clarification', 'stale'].includes(state.status)) {
        throw new Error('ceo-plan-stale');
      }
      if (!decisionHeld(targetId, state)) throw new Error('ceo-plan-decision-unavailable');
      if (row.pause_reason !== 'owner-declined') markPaused('owner-declined', targetId);
      return read(targetId, state);
    });
  }

  function matchesRoute(row, route) {
    return row.provider === route.provider && row.model === route.model;
  }

  async function startTextStage(targetId, row, handoffId) {
    const task = store.getHandoff(handoffId);
    if (task?.execution.status !== 'pending') return;
    const operating = readPlan(targetId).scope?.operating;
    const sourceBlocked = () => operating?.githubSource && getSourceBlocker({
      cardId: operating.cardId, goal: store.getUnassignedTarget(targetId)?.goal, operating,
    });
    let reason = sourceBlocked();
    if (reason) { markPaused(reason, targetId); return; }
    const preview = await nativeAuthorization.preview({ handoffId });
    const live = find(targetId);
    if (live?.plan_handoff_id !== row.plan_handoff_id || live.pause_reason || live.expires_at <= Date.now()
      || !matchesRoute(live, preview)) {
      throw new Error('model-scope-changed');
    }
    const expiresAt = Math.min(live.expires_at, Date.now() + 600_000);
    const previous = nativeAuthorization.get(handoffId);
    if (!previous) {
      await nativeAuthorization.issue({ handoffId, expectedPreviewDigest: preview.previewDigestWithoutArchive,
        expiresAt, maxModelRequests: 1, allowArchiveExcerpts: false, allowDshFileTools: false });
    } else if (previous.status !== 'active' || previous.revokedAt || previous.maxModelRequests !== 1
      || previous.allowArchiveExcerpts || previous.allowDshFileTools || !matchesRoute(live, previous)
      || previous.snapshotDigest !== preview.snapshotDigest) {
      throw new Error('model-scope-changed');
    }
    reason = sourceBlocked();
    if (reason) { markPaused(reason, targetId); return; }
    await start(handoffId);
  }

  function parseStaffingResult(summary) {
    if (typeof summary !== 'string') return null;
    try { return JSON.parse(summary); } catch { return null; }
  }

  function makeStaffingTask(row, state, projectName) {
    const agents = new Map(store.listAgents().map(agent => [agent.id, agent]));
    const hr = [...agents.values()].find(agent => agent.roleLabel === '人力资源' && agent.projectName === null && agent.status === 'enabled');
    if (!hr) return null;
    return store.transaction(() => {
      const existing = find(row.target_id)?.staff_handoff_id;
      if (existing) return existing;
      const { skills } = store.getOrganizationCatalog();
      const candidates = state.scope.members.filter(agent => {
        if ([hr.id, DEFAULT_ARCHIVE_AGENT_ID, PREVIEW_TASK_WORKFLOW_AGENT_ID].includes(agent.id)) return false;
        const current = agents.get(agent.id);
        return canAssignCardAgent(current, projectName) && canExecuteCeoSpecialty(current, state.scope.routing)
          && (!state.scope.operating || operatingMemberAllowed(state.scope.operating.cardId, current));
      })
        .map((agent, index) => {
          const skillNames = staffingSkillNames(agents.get(agent.id), skills);
          return { ...agent, ref: 'M' + (index + 1), ...(skillNames.length && { skillNames }) };
        });
      const goal = store.getUnassignedTarget(row.target_id).goal;
      const task = store.createHandoff({ requestId: randomUUID(), goal: '核对交办岗位是否能复用现有成员',
        cardId: null, agentId: hr.id, query: true, queryScope: { version: 1, kind: 'question-only' } }, null, {
        ceoStaffingScope: { targetId: row.target_id, planHandoffId: row.plan_handoff_id, projectName,
          goal, role: ceoStaffingRole(state.scope.routing, state.proposal.missingRole) ?? '项目执行', candidates,
          ...(state.scope.operating && { capability: operatingCapability(state.scope.operating) }) },
      });
      store.db.prepare('UPDATE workbench_ceo_goal_automation SET staff_handoff_id=? WHERE target_id=?').run(task.id, row.target_id);
      return task.id;
    });
  }

  async function progressWorkflow(row, state, ownerId, projectName, workspaceNeeded) {
    const targetId = row.target_id;
    const newAssignment = !state.receipt;
    const projectIdentity = state.proposal?.kind === 'existing' ? state.proposal.cardId : state.receipt?.cardId;
    const operating = state.scope?.operating ?? state.operating;
    const workspace = workspaceNeeded ? getWorkspaceSelection(projectIdentity) : null;
    const fileTools = workspace?.selection ?? null;
    const reviewer = store.listAgents().find(agent => (agent.id === PREVIEW_TASK_WORKFLOW_AGENT_ID || agent.roleLabel === '任务拆分与验收')
      && agent.id !== ownerId && canAssignCardAgent(agent, projectName)
      && (!operating || operatingMemberAllowed(projectIdentity, agent)));
    const plan = newAssignment ? state.proposal : goalWorkflow.get(state.receipt.handoffId);
    const steps = plan?.steps ?? [];
    const planScope = state.scope ?? store.getHandoff(row.plan_handoff_id)?.snapshot.ceoPlanScope;
    const maxModelRequests = ROUTINE_MODEL_REQUESTS - (planScope?.businessRetry || planScope?.budgetRetry ? 1 : 0);
    const sourceBlocked = () => getSourceBlocker({ cardId: projectIdentity, goal: store.getUnassignedTarget(targetId)?.goal,
      operating });
    const sourceBlock = sourceBlocked();
    const reason = sourceBlock ?? (steps.length * minimumRoutineStepRequests(workspaceNeeded) > maxModelRequests ? 'execution-budget'
      : workspaceNeeded && !fileTools ? 'needs-file-workspace'
      : !reviewer ? 'independent-reviewer-required' : null);
    const receipt = newAssignment ? apply({ targetId, handoffId: state.handoffId, proposalDigest: state.proposalDigest,
      plan: { ...state.proposal, ownerId } }, true, reviewer?.id ?? null) : state.receipt;
    if (reason) { markPaused(reason, targetId); return; }
    if (continuation.get(receipt.handoffId)) return;
    const committed = goalWorkflow.get(receipt.handoffId);
    const assigneeAgentIds = Object.fromEntries(committed.steps.map(step => [step.id, ownerId]));
    const reviewerAgentIds = Object.fromEntries(committed.steps.map(step => [step.id, reviewer.id]));
    const input = { handoffId: receipt.handoffId, assigneeAgentIds, reviewerAgentIds, fileTools,
      rememberedWorkspaceScopeId: workspace?.scopeId ?? null };
    const preview = await continuation.preview(receipt.handoffId, input);
    if (Object.values(preview.participants).some(participant => !matchesRoute(row, participant))) {
      markPaused('model-scope-changed', targetId);
      return;
    }
    if (row.expires_at <= Date.now() || find(targetId)?.pause_reason) return;
    const currentScopeBlocker = () => sourceBlocked()
      ?? (workspace && getWorkspaceSelection(projectIdentity)?.scopeId !== workspace.scopeId ? 'needs-file-workspace' : null);
    const currentBlock = currentScopeBlocker();
    if (currentBlock) { markPaused(currentBlock, targetId); return; }
    const verifyIssueScope = () => !currentScopeBlocker();
    await continuation.issue({ ...input, expectedPreviewDigest: preview.previewDigest,
      expiresAt: Math.min(row.expires_at, workspace?.expiresAt ?? row.expires_at),
      maxDispatches: preview.maxDispatches, maxModelRequests, verifyIssueScope });
  }

  function stageVideoTask(row, state, ownerId, projectName) {
    if (!canPrepareVideoTask() && !state.scope?.operating && !state.operating && !state.receipt) { markPaused('video-output-unavailable', row.target_id); return; }
    if (!state.receipt) {
      const reviewer = store.listAgents().find(agent => agent.roleLabel === '内容审核'
        && agent.id !== ownerId && canAssignCardAgent(agent, projectName)
        && (!state.scope?.operating || operatingMemberAllowed(state.scope.operating.cardId, agent)));
      apply({ targetId: row.target_id, handoffId: state.handoffId, proposalDigest: state.proposalDigest,
        plan: { ...state.proposal, ownerId } }, true, reviewer?.id ?? null);
    }
    markPaused(canPrepareVideoTask() ? 'video-materials-required' : 'video-output-unavailable', row.target_id);
  }

  async function drive(targetId) {
    const row = find(targetId);
    if (!row || row.pause_reason || taskIsHidden(store.db, 'target', targetId)) return;
    if (row.expires_at <= Date.now()) { markPaused('model-scope-changed', targetId); return; }
    let state = readPlan(targetId);
    if (state.status === 'prepared') {
      await startTextStage(targetId, row, row.plan_handoff_id);
      return;
    }
    if (state.status === 'applied') {
      if (continuation.get(state.receipt.handoffId)) return;
      const committed = goalWorkflow.get(state.receipt.handoffId);
      const ownerId = committed?.steps?.[0]?.assigneeId;
      if (!ownerId) return;
      const goal = store.getUnassignedTarget(targetId).goal;
      const routing = store.getHandoff(row.plan_handoff_id)?.snapshot.ceoPlanScope?.routing;
      const workspaceNeeded = Boolean(routing?.needsWorkspace || committed.steps.some(step => step.executionKind === 'file_write'));
      if (ceoGoalRequiresDecision(goal)) { markPaused('execution-boundary', targetId); return; }
      if (routing?.requiresVideoOutput) {
        stageVideoTask(row, state, ownerId, store.getCard(state.receipt.cardId)?.projectName);
        return;
      }
      await progressWorkflow(row, state, ownerId, store.getCard(state.receipt.cardId)?.projectName, workspaceNeeded);
      return;
    }
    if (state.handoffId !== row.plan_handoff_id) return;
    const goal = store.getUnassignedTarget(targetId).goal;
    if (['ready', 'question', 'clarification'].includes(state.status)
      && (ceoGoalRequiresDecision(goal) || state.status === 'question' && state.proposal.decision)) {
      markPaused('execution-boundary', targetId);
      return;
    }
    if (state.proposal?.businessConflict && canRetryCeoBusiness(state)) {
      const retried = replacePlan(targetId, row.plan_handoff_id, '');
      await startTextStage(targetId, find(targetId), retried.handoffId);
      return;
    }
    if (state.status !== 'ready') return;
    if (!state.scope.operating && state.proposal.kind === 'existing' && bindExistingOperatingScope) {
      const capability = state.scope.routing?.requiresVideoOutput ? 'video'
        : /读取|查看|核对|观察|统计|取数|复盘|比较|分析|汇总/.test(goal)
          ? /GitHub/i.test(goal) ? 'github' : /抖音/.test(goal) ? 'douyin' : null : null;
      if (capability) state = bindExistingOperatingScope(targetId, state.handoffId, state.proposal.cardId, capability);
    }
    const { proposal, scope } = state;
    const existing = proposal.kind === 'existing' ? store.getCard(proposal.cardId) : null;
    const projectName = existing?.projectName ?? proposal.projectName ?? null;
    const workspaceNeeded = Boolean(scope.routing?.needsWorkspace || proposal.steps.some(step => step.executionKind === 'file_write'));
    const capability = operatingCapability(scope.operating);
    const readyTeamEditor = capability?.ready && capability.kind === 'team' ? capability.editorId : null;
    let ownerId = state.staffedOwnerId ?? readyTeamEditor ?? proposal.ownerId;
    const proposedOwner = ownerId && store.getEnabledAgentProfile(ownerId);
    if (capability && !capability.ready || !state.staffedOwnerId && !readyTeamEditor && (proposal.missingRole
      || !canAssignCardAgent(proposedOwner, projectName) || !canExecuteCeoSpecialty(proposedOwner, scope.routing)
      || scope.operating && !operatingMemberAllowed(scope.operating.cardId, proposedOwner))) {
      const staffId = makeStaffingTask(row, state, projectName);
      if (!staffId) { markPaused('staffing-unavailable', targetId); return; }
      const staffTask = store.getHandoff(staffId);
      if (staffTask.execution.status === 'pending') { await startTextStage(targetId, row, staffId); return; }
      if (['queued', 'starting', 'running'].includes(staffTask.execution.status)) return;
      const advice = staffTask.execution.status === 'completed' && parseStaffingResult(staffTask.execution.result?.summary);
      if (capability && !capability.ready && advice) { markPaused('operating-capability-required', targetId); return; }
      if (!scope.operating && scope.routing?.requiresVideoOutput && !canPrepareVideoTask()) { markPaused('video-output-unavailable', targetId); return; }
      const candidate = staffTask.snapshot.ceoStaffingScope.candidates.find(agent => agent.id === advice?.agentId);
      const current = candidate && store.getEnabledAgentProfile(candidate.id);
      if (!candidate || !canAssignCardAgent(current, projectName) || candidate.roleLabel !== current.roleLabel
        || candidate.projectName !== current.projectName || !canExecuteCeoSpecialty(current, scope.routing)
        || scope.operating && !operatingMemberAllowed(scope.operating.cardId, current)) {
        markPaused(advice?.agentId === null ? 'staffing-no-match' : 'staffing-unavailable', targetId);
        return;
      }
      if (candidate.skillNames?.length) {
        const liveSkills = staffingSkillNames(current, store.getOrganizationCatalog().skills);
        if (candidate.skillNames.some(name => !liveSkills.includes(name))) {
          markPaused('staffing-scope-changed', targetId);
          return;
        }
      }
      ownerId = current.id;
    }
    if (scope.routing?.requiresVideoOutput) { stageVideoTask(row, state, ownerId, projectName); return; }
    const perStep = minimumRoutineStepRequests(workspaceNeeded);
    if (!row.staff_handoff_id && !state.staffedOwnerId && !scope.businessRetry && !scope.budgetRetry && !ceoGoalRequiresSeparateSteps(goal)
      && proposal.steps.length * perStep > ROUTINE_MODEL_REQUESTS) {
      const maxReplannedSteps = Math.floor((ROUTINE_MODEL_REQUESTS - 1) / perStep);
      const retried = replacePlan(targetId, row.plan_handoff_id, scope.clarification, maxReplannedSteps);
      await startTextStage(targetId, find(targetId), retried.handoffId);
      return;
    }
    await progressWorkflow(row, state, ownerId, projectName, workspaceNeeded);
  }

  function advance(targetId) {
    if (advancing.has(targetId)) return advancing.get(targetId);
    const operation = drive(targetId).catch(error => {
      const reason = error?.message;
      markPaused(['model-scope-changed', 'needs-file-workspace', 'ceo-plan-business-changed'].includes(reason) ? reason : 'progress-unconfirmed', targetId);
    }).finally(() => { advancing.delete(targetId); });
    advancing.set(targetId, operation);
    return operation;
  }

  function replacePlan(targetId, previousHandoffId, clarification, maxReplannedSteps = null) {
    return store.transaction(() => {
      const prepared = prepare({ targetId, previousHandoffId, clarification }, true, maxReplannedSteps);
      const changed = store.db.prepare(`UPDATE workbench_ceo_goal_automation SET plan_handoff_id=?, staff_handoff_id=NULL, pause_reason=NULL
        WHERE target_id=? AND plan_handoff_id=?`).run(prepared.handoffId, targetId, previousHandoffId);
      if (changed.changes !== 1) throw new Error('ceo-plan-stale');
      return prepared;
    });
  }

  async function retryBusiness(targetId, previousHandoffId, clarification) {
    const row = find(targetId);
    if (!row) throw new Error('ceo-plan-retry-unavailable');
    if (row.plan_handoff_id !== previousHandoffId) return read(targetId);
    const state = readPlan(targetId);
    if (decisionHeld(targetId, state)) throw new Error('ceo-plan-execution-boundary');
    if (row.expires_at <= Date.now() || !canRetryCeoBusiness(state) || (state.scope?.businessCardIds?.length ?? 0) < 2) {
      throw new Error('ceo-plan-retry-unavailable');
    }
    replacePlan(targetId, previousHandoffId, clarification);
    await advance(targetId);
    return read(targetId);
  }
  async function beginOnce(targetId) {
    const existing = find(targetId);
    if (existing) {
      const current = readPlan(targetId);
      const operating = current.scope?.operating ?? current.operating;
      const grant = current.receipt && continuation.get(current.receipt.handoffId);
      const workflowSourcePaused = grant?.status === 'paused' && operating?.githubSource
        && ['github-source-required', 'operating-source-changed'].includes(grant.reason);
      const sourcePaused = ['github-source-required', 'douyin-source-required'].includes(existing.pause_reason)
        || existing.pause_reason === 'operating-source-changed' && operating?.githubSource;
      const cardId = current.receipt?.cardId ?? (operating?.githubSource ? operating.cardId : null);
      const sourceReady = (sourcePaused || workflowSourcePaused) && cardId
        && !getSourceBlocker({ cardId, goal: store.getUnassignedTarget(targetId)?.goal, operating });
      if (workflowSourcePaused && sourceReady) {
        await continuation.resume(current.receipt.handoffId);
        return read(targetId);
      }
      if ((sourceReady || existing.pause_reason === 'video-output-unavailable' && canPrepareVideoTask()) && existing.expires_at > Date.now()) {
        store.db.prepare('UPDATE workbench_ceo_goal_automation SET pause_reason=NULL WHERE target_id=? AND pause_reason=?')
          .run(targetId, existing.pause_reason);
      }
      await advance(targetId);
      return read(targetId);
    }
    const initial = readPlan(targetId);
    const projectPrepared = initial.status === 'prepared' && initial.scope?.operating;
    if (initial.status !== 'idle' && !projectPrepared) return read(targetId);
    if (!isReady()) throw new Error('native-not-ready');
    const route = await resolveRoute(DEFAULT_CEO_AGENT_ID);
    if (!route?.provider || !route.model) throw new Error('native-not-ready');
    store.transaction(() => {
      const current = readPlan(targetId);
      if (find(targetId) || (projectPrepared ? current.status !== 'prepared' || current.handoffId !== initial.handoffId : current.status !== 'idle')) return;
      const state = projectPrepared ? current : prepare({ targetId }, true);
      if (state.status !== 'prepared') throw new Error('ceo-plan-start-unavailable');
      store.db.prepare(`INSERT INTO workbench_ceo_goal_automation
        (target_id, plan_handoff_id, provider, model, expires_at) VALUES(?,?,?,?,?)`)
        .run(targetId, state.handoffId, route.provider, route.model, Date.now() + SCOPE_LIFETIME);
    });
    await advance(targetId);
    return read(targetId);
  }

  async function begin({ targetId, previousHandoffId, clarification } = {}) {
    if (typeof targetId !== 'string' || !targetId || targetId.length > 80) throw new Error('invalid-ceo-target-id');
    if (taskIsHidden(store.db, 'target', targetId)) throw new Error('task-lifecycle-hidden');
    if (beginning.has(targetId)) return beginning.get(targetId);
    const pending = (previousHandoffId ? retryBusiness(targetId, previousHandoffId, clarification) : beginOnce(targetId))
      .finally(() => { beginning.delete(targetId); });
    beginning.set(targetId, pending);
    return pending;
  }

  async function onTerminal(handoffId) {
    const targetId = findByHandoff(handoffId)?.target_id;
    if (!targetId) return;
    await advancing.get(targetId);
    await advance(targetId);
  }

  function isCurrentStaffing(handoffId) {
    const targetId = findByHandoff(handoffId)?.target_id;
    const row = targetId && find(targetId);
    return Boolean(row?.staff_handoff_id === handoffId && !row.pause_reason && row.expires_at > Date.now()
      && readPlan(targetId).handoffId === row.plan_handoff_id && readPlan(targetId).status === 'ready');
  }

  async function resumeStaffing(targetId) {
    const row = find(targetId);
    if (row?.pause_reason === 'staffing-no-match' && row.expires_at > Date.now()) {
      markPaused(null, targetId);
      await advance(targetId);
    }
  }

  async function approveOperatingCapability({ targetId, handoffId, proposalDigest, cardId, capability } = {}) {
    const row = find(targetId ?? null);
    const state = readPlan(targetId ?? null);
    const operating = state.scope?.operating ?? state.operating;
    const expected = row && operating && row.plan_handoff_id === handoffId && operating.cardId === cardId && operating.capability === capability;
    if (!expected || typeof proposalDigest !== 'string' || !proposalDigest || !provisionOperatingCapability) {
      throw new Error('ceo-plan-capability-changed');
    }
    const task = store.getHandoff(handoffId);
    if (createHash('sha256').update(JSON.stringify([handoffId, task.execution.result?.summary])).digest('hex') !== proposalDigest) {
      throw new Error('ceo-plan-capability-changed');
    }
    if (row.pause_reason !== 'operating-capability-required') {
      if (operatingCapability(operating)?.ready) return read(targetId);
      throw new Error('ceo-plan-capability-changed');
    }
    if (state.status !== 'ready' || row.expires_at <= Date.now() || decisionHeld(targetId, state)) throw new Error('ceo-plan-capability-changed');
    await provisionOperatingCapability({ cardId, capability });
    if (!operatingCapability(operating)?.ready) throw new Error('ceo-plan-capability-unconfirmed');
    store.db.prepare(`UPDATE workbench_ceo_goal_automation SET pause_reason=NULL
      WHERE target_id=? AND plan_handoff_id=? AND pause_reason='operating-capability-required'`).run(targetId, handoffId);
    await advance(targetId);
    return read(targetId);
  }

  return { begin, read, decisionHeld, declineDecision, onTerminal, isCurrentStaffing, resumeStaffing, approveOperatingCapability };
}
