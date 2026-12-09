import { createHash, randomUUID } from 'node:crypto';
import { taskIsHidden } from './task-archive.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { normalizeCeoGoalPlan, parseCeoGoalPlan, requestsCeoClarification } from '../shared/ceo-goal-plan.mjs';
import { agentInput } from '../client/schemas.mjs';
import { ceoGoalRequiresDecision, ceoGoalRouting } from './ceo-goal-routing.mjs';
import { createCeoGoalAutomation } from './ceo-goal-automation.mjs';
import { normalizeRequiredFiles } from './workflow-file-delivery.mjs';
import { stableJsonString } from '../shared/stable-json.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canAnswerAgain = new Set(['clarification', 'question', 'invalid', 'failed', 'stale']);

function namedBusinessCards(cards, goal, chosenCardId, clarification) {
  const chosen = cards.find(card => card.id === chosenCardId);
  const leading = goal.trim().replace(/^请\s*/u, '');
  const addressed = leading.match(/^(?:帮我(?:给|为|在)?|帮|给|为|替|在|针对|沿用)\s*(.+)/u);
  const labels = card => [card.title, card.projectName].filter(Boolean);
  const names = [...new Set(cards.flatMap(labels))].sort((a, b) => b.length - a.length);
  const named = new Set();
  let remaining = addressed?.[1] ?? leading;
  while (remaining) {
    const quoted = remaining.match(/^[“「『"]([^”」』"]+)[”」』"]/u);
    const name = quoted ? quoted[1].trim() : names.find(candidate => remaining.startsWith(candidate));
    if (!name || !names.includes(name)) break;
    const end = remaining.slice(quoted?.[0].length ?? name.length).trimStart();
    const next = end.match(/^(?:以及|或者|和|与|及|或|、)\s*(.+)/u);
    if (!addressed && !/^[:：]/u.test(end) || !quoted && !next && end
      && !/^(?:[:：，,]|(?:(?:中|里|内|下)\s*)?(?:写|做|制作|剪|改|修|加|新增|添加|实现|开发|整理|准备|完成|编写|优化|输出|把))/u.test(end)) break;
    named.add(name);
    remaining = next?.[1] ?? '';
  }
  const matches = cards.filter(card => labels(card).some(label => named.has(label)));
  if (chosen && (!matches.length || named.size === 1 && matches.includes(chosen))) return [chosen];
  if (chosen && !matches.includes(chosen)) matches.push(chosen);
  if (matches.length < 2 || !clarification) return matches;
  const choice = matches.filter(card => labels(card).includes(clarification));
  return choice.length === 1 ? choice : matches;
}

export function createCeoGoalPlanning({ store, goalWorkflow, unassignedTargetHandoff, isOwnerAction, automationDependencies = null,
  registerOperatingProject = null, captureOperatingScope = null, operatingMemberAllowed = () => true }) {
  const find = store.db.prepare('SELECT * FROM workbench_ceo_goal_plans WHERE target_id=?');
  const targetRow = store.db.prepare('SELECT revision,card_id FROM workbench_unassigned_targets WHERE id=?');
  const findLegacyStaffing = store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workbench_ceo_plan_staffing'").get()
    ? store.db.prepare('SELECT agent_id AS agentId, project_name AS projectName FROM workbench_ceo_plan_staffing WHERE handoff_id=?') : null;
  const saveStaffing = store.db.prepare(`UPDATE workbench_ceo_goal_plans
    SET scope_json=json_set(scope_json, '$.staffing', json_object('agentId', ?, 'projectName', ?))
    WHERE target_id=? AND handoff_id=? AND receipt_json IS NULL`);
  const requireOwner = () => {
    if (!isOwnerAction()) throw new Error('owner-required');
  };
  const cardOption = ({ id, title, projectName, responsibleAgentId }) => ({ id, title, projectName, responsibleAgentId });
  const memberOption = ({ id, name, projectName, roleLabel }) => ({ id, name, projectName, roleLabel });
  const availableCards = chosenCardId => store.listCards().filter(card => card.id === chosenCardId || card.id !== 'dsh-workbench-default-card-v1-project');

  function read(targetId) {
    const state = readPlan(targetId);
    return automation ? automation.read(targetId, state) : state;
  }

  function readPlan(targetId) {
    if (taskIsHidden(store.db, 'target', targetId)) return { status: 'idle' };
    const row = find.get(targetId);
    if (!row) return { status: 'idle' };
    if (row.receipt_json) {
      const operating = JSON.parse(row.scope_json).operating;
      return { status: 'applied', handoffId: row.handoff_id, receipt: JSON.parse(row.receipt_json), ...(operating && { operating }) };
    }
    const { staffing, ...scope } = JSON.parse(row.scope_json);
    const task = store.getHandoff(row.handoff_id);
    const current = targetRow.get(targetId);
    const status = task?.execution.status;
    const evidence = task?.execution.result?.summary;
    let plan = status === 'completed' ? parseCeoGoalPlan(evidence) : null;
    if (plan && !scope.confirmedRewrite && requestsCeoClarification(task.goal) && plan.kind !== 'clarification') plan = null;
    try { plan?.steps?.forEach(step => normalizeRequiredFiles(step.requiredFiles)); }
    catch { plan = null; }
    const proposal = plan && (plan.kind !== 'existing' || scope.cards.some(card => card.id === plan.cardId))
      && (!scope.operating || !['existing', 'new'].includes(plan.kind) || plan.kind === 'existing' && plan.cardId === scope.operating.cardId)
      && (!plan.ownerId || scope.members.some(member => member.id === plan.ownerId)) ? plan : null;
    const proposedCard = proposal?.kind === 'existing' ? store.getCard(proposal.cardId) : null;
    const cardChanged = proposal?.kind === 'existing' && (!proposedCard || proposedCard.archivedAt
      || digest(scope.cards.find(card => card.id === proposal.cardId)) !== digest(cardOption(proposedCard)));
    const namedBusinessChanged = scope.businessCardIds?.length === 1 && proposal?.kind === 'existing'
      && !sameNamedBusiness(task.goal, scope);
    let staffedOwnerId = null;
    const hire = proposal && (staffing ?? findLegacyStaffing?.get(row.handoff_id));
    const expectedProject = proposal?.kind === 'existing' ? proposedCard?.projectName : proposal?.projectName;
    if (hire && hire.projectName === expectedProject) {
      try {
        const candidate = store.requireEligibleAgent(hire.agentId, expectedProject);
        if (candidate.projectName === expectedProject) staffedOwnerId = candidate.id;
      } catch { /* A retired or transferred hire no longer fills this role. */ }
    }
    return { handoffId: row.handoff_id, scope,
      ...(staffedOwnerId && { staffedOwnerId }),
      status: current?.revision !== row.target_revision || unassignedTargetHandoff.get(targetId) || cardChanged || namedBusinessChanged ? 'stale'
        : status === 'completed' ? proposal?.kind === 'clarification' ? 'clarification'
          : proposal?.kind === 'question' ? 'question' : proposal ? 'ready' : 'invalid'
          : status === 'pending' ? 'prepared' : ['queued', 'starting', 'running'].includes(status) ? 'working'
            : ['interrupted', 'queued_paused'].includes(status) ? 'unconfirmed' : 'failed',
      ...(proposal && { proposal, proposalDigest: digest([row.handoff_id, evidence]) }),
    };
  }

  function sameNamedBusiness(goal, scope) {
    if (scope.operating) return availableCards(scope.operating.cardId).some(card => card.id === scope.operating.cardId);
    const cards = namedBusinessCards(availableCards(scope.chosenCardId), goal, scope.chosenCardId, scope.clarification);
    return cards.length === 1 && cards[0].id === scope.businessCardIds[0];
  }
  function savePlan(target, current, previousHandoffId, scope) {
    const task = store.createHandoff({ requestId: randomUUID(), goal: target.goal, cardId: null,
      agentId: DEFAULT_CEO_AGENT_ID, query: true, queryScope: { version: 1, kind: 'question-only' } },
    null, { ceoPlanScope: scope });
    store.db.prepare(`INSERT INTO workbench_ceo_goal_plans
      (target_id,target_revision,handoff_id,previous_handoff_id,clarification,scope_json) VALUES(?,?,?,?,?,?)
      ON CONFLICT(target_id) DO UPDATE SET target_revision=excluded.target_revision,handoff_id=excluded.handoff_id,
      previous_handoff_id=excluded.previous_handoff_id,clarification=excluded.clarification,scope_json=excluded.scope_json`)
      .run(target.id, current.revision, task.id, previousHandoffId, scope.clarification, JSON.stringify(scope));
    return read(target.id);
  }

  function prepare({ targetId, previousHandoffId = null, clarification = '', confirmedRewriteDigest = null }, automated = false, maxReplannedSteps = null, operatingScope = null) {
    if (!automated) requireOwner();
    if (typeof clarification !== 'string' || clarification.trim().length > 500) throw new Error('ceo-plan-invalid-clarification');
    const answer = clarification.trim();
    return store.transaction(() => {
      const target = store.getUnassignedTarget(targetId);
      const current = targetRow.get(targetId);
      if (!target || !current || unassignedTargetHandoff.get(targetId)) throw new Error('ceo-plan-target-unavailable');
      const previous = find.get(targetId);
      const prior = previous ? read(targetId) : null;
      if (!automated && previousHandoffId && automation?.decisionHeld(targetId, prior)) throw new Error('ceo-plan-execution-boundary');
      if (maxReplannedSteps !== null) {
        if (!automated || prior?.status !== 'ready' || previous.handoff_id !== previousHandoffId
          || !prior.scope?.automated || prior.scope.businessRetry || prior.scope.budgetRetry
          || !Number.isSafeInteger(maxReplannedSteps) || maxReplannedSteps < 1 || maxReplannedSteps >= prior.proposal.steps.length) {
          throw new Error('ceo-plan-retry-unavailable');
        }
        return savePlan(target, current, previousHandoffId, {
          ...prior.scope, budgetRetry: { maxSteps: maxReplannedSteps, plan: prior.proposal },
        });
      }
      if (prior && !previousHandoffId) return prior;
      const repeatedRequest = previous?.previous_handoff_id === previousHandoffId && previous?.clarification === answer
        && (!confirmedRewriteDigest || confirmedRewriteDigest === prior?.scope?.confirmedRewriteDigest);
      if (prior && repeatedRequest) return prior;
      if (previous && (previous.handoff_id !== previousHandoffId || !canAnswerAgain.has(prior.status))) throw new Error('ceo-plan-retry-unavailable');
      const confirming = prior?.status === 'clarification';
      if (confirming && confirmedRewriteDigest !== prior.proposalDigest) throw new Error('ceo-plan-rewrite-confirmation-required');
      const confirmedRewrite = confirming ? prior.proposal.rewrite : prior?.status !== 'stale' ? prior?.scope?.confirmedRewrite : null;
      const activeCards = automated || prior?.scope?.businessCardIds?.length ? availableCards(current.card_id) : store.listCards();
      if (automated && current.card_id && !activeCards.some(card => card.id === current.card_id)) throw new Error('ceo-plan-card-changed');
      const operating = operatingScope ?? prior?.scope?.operating;
      if (operating && current.card_id !== operating.cardId) throw new Error('ceo-plan-card-changed');
      const videoProjectName = operating?.capability === 'video' ? activeCards.find(card => card.id === operating.cardId)?.projectName : null;
      const routing = automated ? ceoGoalRouting(target.goal, videoProjectName) : null;
      const businessCards = operating ? activeCards.filter(card => card.id === operating.cardId)
        : automated || prior?.scope?.businessCardIds?.length ? namedBusinessCards(activeCards, target.goal, current.card_id, answer) : [];
      if (automated && previous && prior?.proposal?.businessConflict && (businessCards.length !== 1
        || businessCards[0].id !== prior.scope.businessCardIds?.[0])) throw new Error('ceo-plan-business-changed');
      if (automated && previous && businessCards.length !== 1) throw new Error('ceo-plan-business-choice-required');
      const cards = (businessCards.length ? businessCards : activeCards).sort((a, b) => Number(b.id === current.card_id) - Number(a.id === current.card_id)
        || Number(target.goal.includes(b.title)) - Number(target.goal.includes(a.title))
        || Number(b.projectName === routing?.projectName) - Number(a.projectName === routing?.projectName)).slice(0, 24).map(cardOption);
      const chosenOwners = new Set(cards.map(card => card.responsibleAgentId).filter(Boolean));
      const projectNames = new Set(businessCards.map(card => card.projectName));
      const members = store.listAgents().filter(agent => agent.id !== DEFAULT_CEO_AGENT_ID && agent.status === 'enabled'
        && (!businessCards.length || !agent.projectName || projectNames.has(agent.projectName))
        && (!operating || operatingMemberAllowed(operating.cardId, agent)))
        .sort((a, b) => Number(chosenOwners.has(b.id)) - Number(chosenOwners.has(a.id)))
        .slice(0, 36).map(memberOption);
      const scope = { cards, members, chosenCardId: current.card_id, clarification: answer,
        ...(operating && { operating }),
        ...(businessCards.length && { businessCardIds: businessCards.map(card => card.id) }),
        ...(automated && previous && { businessRetry: true }),
        ...(automated ? { automated: true, routing, fallbackProjectName: routing?.projectName ?? '通用交办' } : {}),
        ...(confirmedRewrite && { confirmedRewrite, confirmedRewriteDigest: confirming ? prior.proposalDigest : prior.scope.confirmedRewriteDigest }) };
      return savePlan(target, current, previousHandoffId, scope);
    });
  }

  function apply({ targetId, handoffId, proposalDigest, requestId, plan: input }, automated = false, reviewerAgentId = null) {
    if (!automated) requireOwner();
    if (requestId !== undefined && (typeof requestId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))) throw new Error('invalid-request-id');
    const plan = normalizeCeoGoalPlan(input);
    if (!['existing', 'new'].includes(plan.kind) || !plan.ownerId || plan.ownerId === DEFAULT_CEO_AGENT_ID) throw new Error('ceo-plan-owner-required');
    plan.steps.forEach(step => normalizeRequiredFiles(step.requiredFiles));
    const confirmationDigest = digest([handoffId, proposalDigest, requestId ?? null, plan]);
    return store.transaction(() => {
      const row = find.get(targetId);
      if (row?.receipt_json) {
        if (row.confirmation_digest !== confirmationDigest) throw new Error('ceo-plan-already-applied');
        return JSON.parse(row.receipt_json);
      }
      const current = read(targetId);
      if (current.status !== 'ready' || current.handoffId !== handoffId || current.proposalDigest !== proposalDigest) {
        throw new Error('ceo-plan-stale');
      }
      if (automation?.decisionHeld(targetId, current)
        || current.scope.automated && ceoGoalRequiresDecision(store.getUnassignedTarget(targetId).goal)) {
        throw new Error('ceo-plan-execution-boundary');
      }
      const expected = targetRow.get(targetId);
      if (current.scope.operating && (!automated || plan.kind !== 'existing' || plan.cardId !== current.scope.operating.cardId)) {
        throw new Error('ceo-plan-project-automation-required');
      }
      let card;
      if (plan.kind === 'existing') {
        const frozen = current.scope.cards.find(item => item.id === plan.cardId);
        const live = store.getCard(plan.cardId);
        if (!frozen || !live || live.archivedAt || digest(frozen) !== digest(cardOption(live))) throw new Error('ceo-plan-card-changed');
        store.requireEligibleAgent(plan.ownerId, live.projectName);
        if (!automated && live.responsibleAgentId && live.responsibleAgentId !== plan.ownerId) throw new Error('ceo-plan-card-owner-changed');
        card = live.responsibleAgentId ? live : store.saveCard({ ...live, responsibleAgentId: plan.ownerId });
      } else {
        store.requireEligibleAgent(plan.ownerId, plan.projectName);
        card = store.saveCard({ id: randomUUID(), createOnly: true, title: plan.title,
          projectName: plan.projectName, responsibleAgentId: plan.ownerId, description: '' });
        registerOperatingProject?.({ cardId: card.id, preset: 'general' });
      }
      store.updateUnassignedTargetCard({ targetId, cardId: card.id, expectedCardId: expected.card_id });
      const operating = current.scope.operating;
      const observation = operating?.capability === 'douyin' && operating.sourceSnapshotId
        ? operating.evidence.find(item => item.id === operating.sourceSnapshotId && item.works) : null;
      const root = unassignedTargetHandoff.create(targetId, observation
        ? { cardId: card.id, accountIdentity: operating.source, ...observation } : null);
      const steps = automated ? plan.steps.map(step => ({ ...step, assigneeId: plan.ownerId, reviewerAgentId })) : plan.steps;
      const workflow = goalWorkflow.planFromCeo(root.id, steps, { checkOriginalGoal: automated });
      let firstTaskId = null;
      if (!automated) {
        const dispatched = goalWorkflow.update({ handoffId: root.id, action: 'dispatch',
          stepId: workflow.steps[0].id, agentId: plan.ownerId, attempt: 0 });
        firstTaskId = dispatched.steps[0].childHandoffId;
        if (store.getHandoff(firstTaskId)?.execution.status !== 'pending') throw new Error('ceo-plan-dispatch-unconfirmed');
      }
      const receipt = { targetId, cardId: card.id, handoffId: root.id, firstTaskId, ...(requestId && { requestId }) };
      store.db.prepare('UPDATE workbench_ceo_goal_plans SET confirmation_digest=?, receipt_json=? WHERE target_id=?')
        .run(confirmationDigest, JSON.stringify(receipt), targetId);
      return receipt;
    });
  }

  function createCeoStaffingAgent({ targetId, handoffId, proposalDigest, projectName, input }) {
    requireOwner();
    const project = typeof projectName === 'string' ? projectName.trim() : '';
    if (!project || project.length > 120 || input?.projectName !== project
      || typeof input?.requestId !== 'string') throw new Error('ceo-plan-staffing-project-mismatch');
    const roleLabel = read(targetId).automation?.approvalRole;
    let staffingState;
    const save = store.createAgent(agentInput().parse(input), { plannedProject: {
      binding: [targetId, handoffId, proposalDigest, project],
      roleLabel,
      admit(savedProject) {
        if (savedProject !== project) throw new Error('ceo-plan-staffing-project-mismatch');
        const current = read(targetId);
        if (current.status !== 'ready' || current.handoffId !== handoffId || current.proposalDigest !== proposalDigest) {
          throw new Error('ceo-plan-stale');
        }
        const { proposal } = current;
        const card = proposal.kind === 'existing' ? current.scope.cards.find(item => item.id === proposal.cardId) : null;
        const proposalProject = card ? card.projectName : proposal.projectName;
        if (card && proposalProject !== savedProject) throw new Error('ceo-plan-staffing-project-mismatch');
        if (current.scope.automated) {
          if (proposalProject !== savedProject) throw new Error('ceo-plan-staffing-project-mismatch');
          if (!roleLabel || roleLabel !== current.automation?.approvalRole) throw new Error('ceo-plan-staffing-not-ready');
          staffingState = current;
        } else if (!proposal.ownerId && !card?.responsibleAgentId && proposalProject === savedProject) staffingState = current;
      },
      onSaved(agent) {
        if (!staffingState) return;
        if (staffingState.staffedOwnerId) throw new Error('ceo-plan-staffing-already-filled');
        if (saveStaffing.run(agent.id, project, targetId, handoffId).changes !== 1) throw new Error('ceo-plan-stale');
      },
    } });
    return save.then(async saved => {
      const current = readPlan(targetId);
      if (current.scope?.automated && current.staffedOwnerId === saved.id) await automation?.resumeStaffing(targetId);
      return saved;
    });
  }

  function saveProjectCeoTarget({ requestId, goal, cardId, capability, sourceSnapshotId, githubSource } = {}) {
    requireOwner();
    return store.transaction(() => {
      const prior = store.db.prepare('SELECT id FROM workbench_unassigned_targets WHERE request_id=?').get(requestId ?? null);
      const target = store.saveUnassignedTarget({ requestId, goal });
      if (prior) {
        const operating = JSON.parse(find.get(target.id)?.scope_json ?? '{}').operating;
        if (!operating || operating.cardId !== cardId || operating.capability !== capability || target.cardId !== cardId
          || operating.sourceSnapshotId !== sourceSnapshotId || stableJsonString(operating.githubSource) !== stableJsonString(githubSource)) {
          throw new Error('request-id-conflict');
        }
        return target;
      }
      const operating = captureOperatingScope({ cardId, capability, sourceSnapshotId, githubSource });
      const assigned = store.updateUnassignedTargetCard({ targetId: target.id, cardId, expectedCardId: null });
      prepare({ targetId: target.id }, true, null, operating);
      return assigned;
    });
  }

  function bindExistingOperatingScope(targetId, handoffId, cardId, capability) {
    return store.transaction(() => {
      const current = readPlan(targetId);
      if (current.handoffId !== handoffId || current.status !== 'ready' || current.proposal?.kind !== 'existing'
        || current.proposal.cardId !== cardId) throw new Error('ceo-plan-stale');
      if (current.scope.operating || !captureOperatingScope) return current;
      const operating = captureOperatingScope({ cardId, capability });
      store.db.prepare(`UPDATE workbench_ceo_goal_plans SET scope_json=json_set(scope_json,'$.operating',json(?))
        WHERE target_id=? AND handoff_id=? AND receipt_json IS NULL`).run(JSON.stringify(operating), targetId, handoffId);
      return readPlan(targetId);
    });
  }

  const automation = automationDependencies && createCeoGoalAutomation({ store, goalWorkflow, readPlan, prepare, apply, operatingMemberAllowed,
    bindExistingOperatingScope,
    ...automationDependencies });
  if (automation) automationDependencies.attach?.(automation);
  return Object.freeze({
    saveCeoPlanningTarget(input) { requireOwner(); return store.saveUnassignedTarget(input); },
    getCeoGoalPlan({ targetId }) { requireOwner(); return read(targetId); },
    prepareCeoGoalPlan: input => prepare(input),
    createCeoStaffingAgent,
    applyCeoGoalPlan: input => apply(input),
    ...(automation ? {
      async getCeoGoalReadiness() {
        requireOwner();
        const route = await Promise.resolve().then(() => automationDependencies.resolveRoute(DEFAULT_CEO_AGENT_ID)).catch(() => null);
        return { ready: automationDependencies.isReady() === true && Boolean(route?.provider && route?.model),
          modelConfigured: Boolean(route?.provider && route?.model) };
      },
      ...(captureOperatingScope && { saveProjectCeoTarget }),
      approveCeoOperatingCapability(input) { requireOwner(); return automation.approveOperatingCapability(input); },
      beginCeoGoal(input) { requireOwner(); return automation.begin(input); },
      declineCeoGoalDecision(input) { requireOwner(); return automation.declineDecision(input); },
    } : {}),
  });
}
