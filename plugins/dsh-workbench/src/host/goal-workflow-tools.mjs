import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { workflowReviewForAgent } from '../shared/workflow-run-reproduction.mjs';
import { isNativeToolScope } from './native-tool-scope.mjs';

const TOOL_NAME = 'workbench_manage_goal_workflow';

const output = {
  schema: { type: 'object', properties: { result: { type: 'string', required: true } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: value.result }],
};

export function createGoalWorkflowTools({ store, goalWorkflow, goalWorkflowContinuation = null, agentRegistry, defineTool, hasNativeToolScope = isNativeToolScope, resolveAgentContext = null,
  ceoManualOperations = null, topicCandidateHandoff = null,
  agentDiscoveryProposals = null, staffingTemplates = null,
  unassignedTargetHandoff = null, authorizeToolOperation = async () => true, isExecutionWatched = () => false } = {}) {
  if (!store?.getHandoff || !store?.listAgentSessionUsages || typeof goalWorkflow?.updateAsAgent !== 'function'
    || typeof goalWorkflow?.get !== 'function' || typeof goalWorkflow?.suggest !== 'function'
    || typeof agentRegistry?.get !== 'function' || typeof defineTool !== 'function') {
    throw new Error('goal-workflow-tools-dependencies-invalid');
  }
  const records = new WeakMap();

  const currentHandoff = (record) => {
    if (agentRegistry.get(record.sessionId) !== record.agent || record.agent.session?.id !== record.sessionId) {
      throw new Error('goal-workflow-tool-agent-stale');
    }
    const handoff = store.getHandoff(record.handoffId);
    const watched = isExecutionWatched(record.handoffId, record.requestId) === true;
    if (!handoff || (!['starting', 'running'].includes(handoff.execution.status)
      && !(handoff.execution.status === 'interrupted' && watched))
      || handoff.execution.sessionId !== record.sessionId || handoff.execution.requestId !== record.requestId
      || handoff.agentId !== record.employeeId || handoff.snapshot.agent?.id !== record.employeeId) {
      throw new Error('goal-workflow-tool-task-stale');
    }
    const statuses = watched ? ['starting', 'running', 'interrupted'] : ['starting', 'running'];
    const usages = store.listAgentSessionUsages(undefined, { sessionId: record.sessionId, statuses })
      .filter((usage) => usage.sessionId === record.sessionId && statuses.includes(usage.status));
    if (usages.length !== 1 || usages[0].taskId !== handoff.id || usages[0].requestId !== record.requestId
      || usages[0].employeeId !== record.employeeId) throw new Error('goal-workflow-tool-task-ambiguous');
    return handoff;
  };

  function currentUnassignedTarget(handoffId) {
    return unassignedTargetHandoff?.getTargetForAttributionHandoff?.(handoffId) ?? null;
  }

  function currentNativeAttributionScope(handoff) {
    const grant = store.getNativeTextAuthorization(handoff.id);
    if (!grant) return null;
    if (!grant.targetAttributionScope || !grant.targetAttributionScopeDigest) throw new Error('goal-target-attribution-scope-required');
    const current = store.getTargetAttributionScopeForHandoff(handoff.id);
    if (!current || current.digest !== grant.targetAttributionScopeDigest
      || JSON.stringify(current.scope) !== JSON.stringify(grant.targetAttributionScope)) {
      throw new Error('goal-target-attribution-scope-stale');
    }
    return grant.targetAttributionScope;
  }

  function recheckNativeAttributionGrant(handoff, expectedGrant, { checkLiveScope = true } = {}) {
    const current = store.getNativeTextAuthorization(handoff.id);
    if (!current || current.authorizationId !== expectedGrant.authorizationId
      || !['active', 'exhausted'].includes(current.status) || current.expiresAt <= Date.now()
      || current.revokedAt || current.targetAttributionScopeDigest !== expectedGrant.targetAttributionScopeDigest
      || JSON.stringify(current.targetAttributionScope) !== JSON.stringify(expectedGrant.targetAttributionScope)) {
      throw new Error('goal-target-attribution-authorization-stale');
    }
    if (checkLiveScope) {
      const liveScope = store.getTargetAttributionScopeForHandoff(handoff.id);
      if (!liveScope || liveScope.digest !== current.targetAttributionScopeDigest
        || JSON.stringify(liveScope.scope) !== JSON.stringify(current.targetAttributionScope)) {
        throw new Error('goal-target-attribution-scope-stale');
      }
    }
  }

  function requireCeoContext(record, handoff) {
    if (typeof resolveAgentContext !== 'function') throw new Error('goal-target-attribution-runtime-unavailable');
    const context = resolveAgentContext({ action: 'goal-target-attribution', handoff });
    if (!context || context.taskId !== handoff.id || context.handoffId !== handoff.id
      || context.actorId !== DEFAULT_CEO_AGENT_ID || context.role !== 'ceo'
      || context.sessionId !== record.sessionId || context.requestId !== record.requestId) {
      throw new Error('goal-target-attribution-ceo-required');
    }
    return context;
  }

  function attributeTarget(record, handoff, decision) {
    requireCeoContext(record, handoff);
    const nativeGrant = store.getNativeTextAuthorization(handoff.id);
    const nativeScope = nativeGrant ? currentNativeAttributionScope(handoff) : null;
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)
      || (Object.getPrototypeOf(decision) !== Object.prototype && Object.getPrototypeOf(decision) !== null)) throw new Error('goal-target-attribution-invalid');
    const allowed = decision.kind === 'existing_card' ? ['kind', 'cardId']
      : decision.kind === 'create_card' ? ['kind', 'title', 'projectName', 'description']
        : decision.kind === 'question' ? ['kind', 'question'] : [];
    if (!allowed.length || Reflect.ownKeys(decision).length !== allowed.length
      || Reflect.ownKeys(decision).some((key) => !allowed.includes(key))) throw new Error('goal-target-attribution-invalid');
    const update = () => {
      const current = currentUnassignedTarget(handoff.id);
      if (!current?.current || current.target.cardId || current.targetRevision !== current.currentRevision) throw new Error('goal-target-attribution-not-pending');
      if (nativeScope) {
        const liveScope = store.getTargetAttributionScopeForHandoff(handoff.id);
        if (!liveScope || liveScope.digest !== nativeGrant.targetAttributionScopeDigest
          || JSON.stringify(liveScope.scope) !== JSON.stringify(nativeScope)) throw new Error('goal-target-attribution-scope-stale');
      }
      if (decision.kind === 'question') {
        if (typeof decision.question !== 'string' || !decision.question.trim() || decision.question.trim().length > 500) throw new Error('goal-target-question-invalid');
        if (nativeScope) recheckNativeAttributionGrant(handoff, nativeGrant);
        const changed = store.db.prepare(`UPDATE workbench_unassigned_targets SET attribution_question=?,revision=revision+1
          WHERE id=? AND revision=? AND card_id IS NULL`).run(decision.question.trim(), current.target.id, current.targetRevision);
        if (Number(changed.changes) !== 1) throw new Error('goal-target-attribution-conflict');
        return store.getUnassignedTarget(current.target.id);
      }
      let cardId;
      if (decision.kind === 'existing_card') {
        cardId = decision.cardId;
        if (typeof cardId !== 'string') throw new Error('goal-target-card-unavailable');
        if (nativeScope) {
          const approved = nativeScope.candidateCards.find((card) => card.id === cardId);
          const live = store.db.prepare(`SELECT id,title,project_name AS projectName,responsible_agent_id AS responsibleAgentId
            FROM workbench_cards WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL`).get(cardId);
          if (!approved || !live || JSON.stringify(live) !== JSON.stringify(approved)) throw new Error('goal-target-card-outside-authorized-scope');
        } else store.requireActiveCard(cardId);
      } else {
        const title = decision.title;
        const projectName = decision.projectName === null ? null : decision.projectName;
        const description = decision.description;
        if (typeof title !== 'string' || !title.trim() || title.trim().length > 120
          || (projectName !== null && (typeof projectName !== 'string' || !projectName.trim() || projectName.trim().length > 120))
          || typeof description !== 'string' || description.trim().length > 4000) throw new Error('goal-target-card-invalid');
        const exact = store.db.prepare('SELECT id FROM workbench_cards WHERE title=? COLLATE BINARY AND deleted_at IS NULL AND archived_at IS NULL').all(title.trim());
        if (nativeScope) {
          const projectNames = new Set(nativeScope.candidateCards.map((card) => card.projectName).filter(Boolean));
          if (projectName !== null && !projectNames.has(projectName.trim())) throw new Error('goal-target-project-outside-authorized-scope');
          if (exact.length) throw new Error('goal-target-card-title-conflict');
          cardId = randomUUID();
          const at = new Date().toISOString();
          store.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?)`).run(cardId, title.trim(), projectName?.trim() ?? null, DEFAULT_CEO_AGENT_ID, description.trim(), at, at);
          recheckNativeAttributionGrant(handoff, nativeGrant, { checkLiveScope: false });
          const changed = store.db.prepare(`UPDATE workbench_unassigned_targets SET card_id=?,attribution_question=NULL,revision=revision+1
            WHERE id=? AND revision=? AND card_id IS NULL`).run(cardId, current.target.id, current.targetRevision);
          if (Number(changed.changes) !== 1) throw new Error('goal-target-attribution-conflict');
          return store.getUnassignedTarget(current.target.id);
        }
        if (exact.length === 1) cardId = exact[0].id;
        else if (exact.length > 1) throw new Error('goal-target-card-title-ambiguous');
        else {
          cardId = randomUUID();
          const at = new Date().toISOString();
          store.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?)`).run(cardId, title.trim(), projectName?.trim() ?? null, DEFAULT_CEO_AGENT_ID, description.trim(), at, at);
          if (nativeScope) recheckNativeAttributionGrant(handoff, nativeGrant);
          const changed = store.db.prepare(`UPDATE workbench_unassigned_targets SET card_id=?,attribution_question=NULL,revision=revision+1
            WHERE id=? AND revision=? AND card_id IS NULL`).run(cardId, current.target.id, current.targetRevision);
          if (Number(changed.changes) !== 1) throw new Error('goal-target-attribution-conflict');
          return store.getUnassignedTarget(current.target.id);
        }
      }
      if (nativeScope) recheckNativeAttributionGrant(handoff, nativeGrant);
      const changed = store.db.prepare(`UPDATE workbench_unassigned_targets SET card_id=?,attribution_question=NULL,revision=revision+1
        WHERE id=? AND revision=? AND card_id IS NULL`).run(cardId, current.target.id, current.targetRevision);
      if (Number(changed.changes) !== 1) throw new Error('goal-target-attribution-conflict');
      return store.getUnassignedTarget(current.target.id);
    };
    return store.transaction(update);
  }

  const allows = (exec) => {
    const record = exec?.agent && records.get(exec.agent);
    if (!record || !record.active || exec.name !== TOOL_NAME) return false;
    try {
      currentHandoff(record);
      return exec.agent === record.agent && record.tools.get(exec.name, exec.agent) === record.definition;
    } catch { return false; }
  };

  const definitionFor = (record) => defineTool({
    name: TOOL_NAME,
    description: 'Read or update the persistent workflow for the task assigned to you. Discovery context is scoped to this task card; use workbench_task_memory to read only listed, explicitly authorized archive paths. Discovery suggestions pass a manager screen and a separate completed review result; CEO adoption uses an exact existing authorized workflow step, then the registered executor follows its normal Native authorization and start path. If authorization is unavailable, the task remains resumable and does not start. The CEO handles staffing within scope, handoffs and routine rework. Use ask-owner for a required change of business direction, a new permanent role, additional budget, expanded access, or a decision that only the user can make. Include a recommendation and the impact of the choices. Use wait-external when work is blocked on a real-world condition that must be verified by the owner. Both persist a bound decision and stop later stages after this turn. External wait offers only “verified satisfied” or “still waiting”; the Host does not check external systems. Then finish this turn with the required strict JSON result. Decisions do not grant permissions. Only the registered HR Agent in an authorized task may use read-staffing-candidates with literal goal phrases to compare same-project people first and local template metadata. Recheck the returned proposalDigest plus templateId/templateVersion/templateDigest before presenting a selected template. Use submit-staffing-proposal with the same exact references to save a recommendation for Owner review. It only saves advice. These operations never create, grant, dispatch, or install anything. Use the DSH task tools for actual semantic decisions; a completed child result can only be collected by its separately assigned CEO collector task.',
    parameters: {
      operation: { type: 'string', required: true, enum: ['read-staffing-candidates', 'recheck-staffing-candidate', 'submit-staffing-proposal', 'inspect-target', 'attribute-target', 'read-ceo-patrol', 'read-topic-candidate', 'read-discovery-context', 'submit-topic-proposal', 'submit-github-proposal', 'read-discovery-proposal', 'read-discovery-subject', 'submit-discovery-recommendation', 'screen-discovery-subject', 'read-discovery-review-packet', 'capture-discovery-review-result', 'adopt-discovery-subject', 'activate-discovery-adoption', 'create-discovery-rework-task', 'read', 'suggest', 'plan', 'dispatch', 'collect-results', 'assign-review', 'review', 'ask-owner', 'wait-external'] },
      keywords: { type: 'array', items: { type: 'string' }, description: 'Staffing only: 1–5 literal phrases from the current task goal, 2–60 characters each. This is read-only advice, never creation.' },
      templateId: { type: 'string' }, templateVersion: { type: 'integer' }, templateDigest: { type: 'string' }, expectedProposalDigest: { type: 'string' },
      publicTopic: { type: 'string' }, rationale: { type: 'string' }, limitations: { type: 'string' }, adoptionAdvice: { type: 'string' },
      proposalId: { type: 'string' }, candidateId: { type: 'string' },
      subjectId: { type: 'string' },
      parentSubjectId: { type: 'string' },
      handoffId: { type: 'string' },
      offset: { type: 'integer' }, limit: { type: 'integer' },
      attributionDecision: { type: 'object', properties: {
        kind: { type: 'string', required: true, enum: ['existing_card', 'create_card', 'question'] },
        cardId: { type: 'string' }, title: { type: 'string' }, projectName: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        description: { type: 'string' }, question: { type: 'string' },
      }, additionalProperties: false },
      stepId: { type: 'string' },
      steps: { type: 'array', items: { type: 'object', properties: {
        title: { type: 'string', required: true }, acceptance: { type: 'string', required: true }, executionKind: { type: 'string' },
        assigneeId: { type: 'string' }, reviewerAgentId: { type: 'string' },
        requiredFiles: { type: 'array', items: { type: 'string' }, description: 'Explicit required output files, relative to the separately approved DSH workspace. Omit for non-file tasks; this field grants no permissions.' },
        acceptanceScenarios: { type: 'array', description: 'Optional for itemized plans. Provide exactly one complete scenario for each unique trimmed acceptance line. Use fixed or synthetic input and observable expected results. Scenarios do not confer access or certify execution.',
          items: { type: 'object', properties: { criterion: { type: 'string', required: true },
            input: { type: 'string', required: true }, action: { type: 'string', required: true },
            expected: { type: 'string', required: true } }, additionalProperties: false } },
      }, additionalProperties: false } },
      agentId: { type: 'string' }, reviewerAgentId: { type: 'string' }, acceptanceMode: { type: 'string', enum: ['itemized'] },
      adoptionStepId: { type: 'string' },
      decision: { type: 'string', enum: ['accept', 'rework', 'pending_verification', 'check_failed'] },
      note: { type: 'string' },
      attempt: { type: 'integer', description: 'For review, omit; Host derives this from the current bound review task. If supplied, it must match.' },
      resultDigest: { type: 'string', description: 'For review, omit; Host derives this from the current bound review task. If supplied, it must match.' },
      question: { type: 'string' },
      reason: { type: 'string' },
      options: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', required: true }, label: { type: 'string', required: true }, impact: { type: 'string', required: true }, effect: { type: 'string', required: true, enum: ['continue','stay_paused'] } }, additionalProperties: false } },
      recommendedOptionId: { type: 'string' },
      checks: { type: 'array', items: { type: 'object', properties: {
        itemId: { type: 'string', required: true }, status: { type: 'string', required: true, enum: ['passed', 'rework', 'pending_verification', 'check_failed'] }, evidence: { type: 'string', required: true },
        method: { type: 'string', enum: ['static'], description: 'Use for file, diff, or other read-only inspection.' },
        fileVersion: { type: 'string', description: 'Optional observed Git commit or SHA-256 fingerprint for a static check.' },
      }, additionalProperties: false } },
    },
    output,
    async execute(args, exec) {
      if (!allows(exec)) throw new Error('goal-workflow-tool-not-authorized');
      const handoff = currentHandoff(record);
      const operation = args.operation;
      if (await authorizeToolOperation({ toolName: TOOL_NAME, operation, handoffId: handoff.id,
        ...(operation === 'read-discovery-subject' && typeof args.subjectId === 'string' ? { subjectId: args.subjectId } : {}),
        employeeId: record.employeeId, sessionId: record.sessionId, requestId: record.requestId }) !== true) {
        throw new Error('goal-workflow-operation-not-authorized');
      }
      const current = currentHandoff(record);
      if (current.id !== handoff.id) throw new Error('goal-workflow-tool-task-stale');
      const discoveryOperations = new Set(['read-staffing-candidates','recheck-staffing-candidate','submit-staffing-proposal','read-discovery-context','submit-topic-proposal','submit-github-proposal','read-discovery-proposal',
        'read-discovery-subject','submit-discovery-recommendation','screen-discovery-subject','read-discovery-review-packet',
        'capture-discovery-review-result','adopt-discovery-subject','activate-discovery-adoption','create-discovery-rework-task']);
      if (discoveryOperations.has(operation) && (current.goal !== record.goal
        || createHash('sha256').update(JSON.stringify(current.snapshot), 'utf8').digest('hex') !== record.snapshotDigest)) {
        throw new Error('goal-workflow-tool-task-stale');
      }
      const activeHandoff = current;
      if (['read-staffing-candidates','recheck-staffing-candidate','submit-staffing-proposal'].includes(operation)) {
        const allowed = operation === 'read-staffing-candidates' ? ['operation','keywords']
          : ['operation','keywords','templateId','templateVersion','templateDigest','expectedProposalDigest'];
        if (!staffingTemplates || Reflect.ownKeys(args).length !== allowed.length
          || Reflect.ownKeys(args).some(key => !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(args,key),'value')))
          throw new Error('staffing-proposal-input-invalid');
        const result = operation === 'read-staffing-candidates' ? staffingTemplates.query(record,{keywords:args.keywords})
          : staffingTemplates[operation === 'submit-staffing-proposal' ? 'submit' : 'recheck'](record,{keywords:args.keywords,templateId:args.templateId,version:args.templateVersion,
            digest:args.templateDigest,expectedProposalDigest:args.expectedProposalDigest});
        return { result: JSON.stringify(result) };
      }

      if (operation === 'read-ceo-patrol') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'offset', 'limit'].includes(key))
          || typeof ceoManualOperations?.readPatrolForHandoff !== 'function') {
          throw new Error('ceo-manual-patrol-reader-unavailable');
        }
        const context = resolveAgentContext?.({ action: 'goal-workflow-ceo-patrol-read', handoff: activeHandoff });
        if (!context || context.taskId !== handoff.id || context.handoffId !== handoff.id
          || context.actorId !== DEFAULT_CEO_AGENT_ID || context.role !== 'ceo'
          || context.sessionId !== record.sessionId || context.requestId !== record.requestId) {
          throw new Error('ceo-manual-patrol-ceo-required');
        }
        return { result: JSON.stringify(ceoManualOperations.readPatrolForHandoff(activeHandoff.id, { offset: args.offset, limit: args.limit })) };
      }
      if (operation === 'read-topic-candidate') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'offset', 'limit'].includes(key))
          || typeof topicCandidateHandoff?.getCandidateForHandoff !== 'function') {
          throw new Error('topic-candidate-reader-unavailable');
        }
        return { result: JSON.stringify(topicCandidateHandoff.getCandidateForHandoff(handoff.id, { offset: args.offset, limit: args.limit })) };
      }
      if (operation === 'read-discovery-context') {
        if (Reflect.ownKeys(args).length !== 1 || typeof agentDiscoveryProposals?.readContext !== 'function') throw new Error('agent-discovery-context-unavailable');
        return { result: JSON.stringify(agentDiscoveryProposals.readContext(activeHandoff)) };
      }
      if (operation === 'submit-topic-proposal' || operation === 'submit-github-proposal') {
        const required = ['operation', 'publicTopic', 'rationale', 'limitations', 'adoptionAdvice'];
        const allowed = [...required, 'parentSubjectId'];
        if (Reflect.ownKeys(args).length < required.length || Reflect.ownKeys(args).length > allowed.length
          || required.some((key) => !Object.hasOwn(args, key)) || Reflect.ownKeys(args).some((key) => !allowed.includes(key))
          || typeof agentDiscoveryProposals?.submit !== 'function') throw new Error('agent-discovery-proposal-invalid');
        const submitted = agentDiscoveryProposals.submit({ handoff: activeHandoff, kind: operation === 'submit-github-proposal' ? 'github' : 'topic',
          publicTopic: args.publicTopic, rationale: args.rationale, limitations: args.limitations, adoptionAdvice: args.adoptionAdvice,
          parentSubjectId: args.parentSubjectId ?? null });
        return { result: JSON.stringify(submitted) };
      }
      if (operation === 'read-discovery-proposal') {
        if (Reflect.ownKeys(args).length !== 1 || typeof agentDiscoveryProposals?.readForHandoff !== 'function') throw new Error('agent-discovery-read-invalid');
        return { result: JSON.stringify(agentDiscoveryProposals.readForHandoff(activeHandoff)) };
      }
      if (operation === 'read-discovery-subject') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'subjectId'].includes(key))
          || typeof agentDiscoveryProposals?.readSubjectForHandoff !== 'function') throw new Error('agent-discovery-subject-reader-invalid');
        if (activeHandoff.agentId === DEFAULT_CEO_AGENT_ID) {
          const context = resolveAgentContext?.({ action: 'goal-workflow-discovery-adoption', handoff: activeHandoff });
          if (!context || context.taskId !== activeHandoff.id || context.handoffId !== activeHandoff.id
            || context.actorId !== DEFAULT_CEO_AGENT_ID || context.role !== 'ceo'
            || context.sessionId !== record.sessionId || context.requestId !== record.requestId) throw new Error('agent-discovery-ceo-required');
        }
        return { result: JSON.stringify(agentDiscoveryProposals.readSubjectForHandoff(activeHandoff, args.subjectId)) };
      }
      if (operation === 'submit-discovery-recommendation') {
        const allowed = ['operation', 'proposalId', 'candidateId', 'rationale', 'limitations', 'adoptionAdvice'];
        if (Reflect.ownKeys(args).length !== allowed.length || Reflect.ownKeys(args).some((key) => !allowed.includes(key))
          || typeof agentDiscoveryProposals?.submitRecommendation !== 'function') throw new Error('agent-discovery-recommendation-invalid');
        return { result: JSON.stringify(agentDiscoveryProposals.submitRecommendation({ handoff: activeHandoff, proposalId: args.proposalId,
          candidateId: args.candidateId, rationale: args.rationale, limitations: args.limitations, adoptionAdvice: args.adoptionAdvice })) };
      }
      if (operation === 'screen-discovery-subject') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'subjectId', 'reviewerAgentId'].includes(key))
          || typeof agentDiscoveryProposals?.prepareReview !== 'function') throw new Error('agent-discovery-supervisor-review-invalid');
        return { result: JSON.stringify(agentDiscoveryProposals.prepareReview({ handoff: activeHandoff, subjectId: args.subjectId,
          reviewerAgentId: args.reviewerAgentId })) };
      }
      if (operation === 'read-discovery-review-packet') {
        if (Reflect.ownKeys(args).length !== 1 || typeof agentDiscoveryProposals?.readReviewPacket !== 'function') throw new Error('agent-discovery-review-packet-invalid');
        return { result: JSON.stringify(agentDiscoveryProposals.readReviewPacket(activeHandoff)) };
      }
      if (operation === 'capture-discovery-review-result') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'subjectId'].includes(key))
          || typeof agentDiscoveryProposals?.captureReview !== 'function') throw new Error('agent-discovery-review-capture-invalid');
        return { result: JSON.stringify(await agentDiscoveryProposals.captureReview({ handoff: activeHandoff, subjectId: args.subjectId })) };
      }
      if (operation === 'adopt-discovery-subject') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'subjectId', 'adoptionStepId', 'agentId'].includes(key))
          || typeof agentDiscoveryProposals?.adopt !== 'function') throw new Error('agent-discovery-adoption-invalid');
        const context = resolveAgentContext?.({ action: 'goal-workflow-discovery-adoption', handoff: activeHandoff });
        if (!context || context.taskId !== activeHandoff.id || context.handoffId !== activeHandoff.id
          || context.actorId !== DEFAULT_CEO_AGENT_ID || context.role !== 'ceo'
          || context.sessionId !== record.sessionId || context.requestId !== record.requestId) throw new Error('agent-discovery-ceo-required');
        return { result: JSON.stringify(await agentDiscoveryProposals.adopt({ handoff: activeHandoff, subjectId: args.subjectId,
          stepId: args.adoptionStepId, agentId: args.agentId, assertCurrent: () => {
            const latest = currentHandoff(record);
            const currentContext = resolveAgentContext?.({ action: 'goal-workflow-discovery-adoption', handoff: latest });
            if (!currentContext || currentContext.taskId !== latest.id || currentContext.handoffId !== latest.id
              || currentContext.actorId !== DEFAULT_CEO_AGENT_ID || currentContext.role !== 'ceo'
              || currentContext.sessionId !== record.sessionId || currentContext.requestId !== record.requestId) {
              throw new Error('agent-discovery-ceo-required');
            }
          } })) };
      }
      if (operation === 'activate-discovery-adoption') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'subjectId'].includes(key))
          || typeof agentDiscoveryProposals?.activateAdoption !== 'function') throw new Error('agent-discovery-activation-invalid');
        const context = resolveAgentContext?.({ action: 'goal-workflow-discovery-adoption', handoff: activeHandoff });
        if (!context || context.taskId !== activeHandoff.id || context.handoffId !== activeHandoff.id
          || context.actorId !== DEFAULT_CEO_AGENT_ID || context.role !== 'ceo'
          || context.sessionId !== record.sessionId || context.requestId !== record.requestId) throw new Error('agent-discovery-ceo-required');
        return { result: JSON.stringify(await agentDiscoveryProposals.activateAdoption({ handoff: activeHandoff, subjectId: args.subjectId,
          assertCurrent: () => {
            const latest = currentHandoff(record);
            const currentContext = resolveAgentContext?.({ action: 'goal-workflow-discovery-adoption', handoff: latest });
            if (!currentContext || latest.goal !== activeHandoff.goal
              || createHash('sha256').update(JSON.stringify(latest.snapshot), 'utf8').digest('hex') !== createHash('sha256').update(JSON.stringify(activeHandoff.snapshot), 'utf8').digest('hex')
              || currentContext.taskId !== latest.id || currentContext.handoffId !== latest.id || currentContext.actorId !== DEFAULT_CEO_AGENT_ID
              || currentContext.role !== 'ceo' || currentContext.sessionId !== record.sessionId || currentContext.requestId !== record.requestId) {
              throw new Error('agent-discovery-ceo-required');
            }
          } })) };
      }
      if (operation === 'create-discovery-rework-task') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'subjectId'].includes(key))
          || typeof agentDiscoveryProposals?.createReworkTask !== 'function') throw new Error('agent-discovery-rework-task-invalid');
        const context = resolveAgentContext?.({ action: 'goal-workflow-discovery-adoption', handoff: activeHandoff });
        if (!context || context.actorId !== DEFAULT_CEO_AGENT_ID || context.taskId !== activeHandoff.id
          || context.sessionId !== record.sessionId || context.requestId !== record.requestId) throw new Error('agent-discovery-ceo-required');
        return { result: JSON.stringify(agentDiscoveryProposals.createReworkTask({ handoff: activeHandoff, subjectId: args.subjectId,
          assertCurrent: () => {
            const latest = currentHandoff(record);
            if (latest.goal !== activeHandoff.goal || JSON.stringify(latest.snapshot) !== JSON.stringify(activeHandoff.snapshot)
              || latest.execution.sessionId !== record.sessionId || latest.execution.requestId !== record.requestId) {
              throw new Error('agent-discovery-ceo-required');
            }
          } })) };
      }
      if (operation === 'inspect-target') {
        requireCeoContext(record, handoff);
        if (Reflect.ownKeys(args).some((key) => !['operation', 'offset', 'limit'].includes(key))) throw new Error('goal-target-attribution-invalid');
        const current = currentUnassignedTarget(handoff.id);
        if (!current) throw new Error('goal-target-handoff-required');
        if (!current?.current) throw new Error('goal-target-attribution-stale');
        const nativeScope = currentNativeAttributionScope(handoff);
        if (nativeScope) {
          const offset = args.offset ?? 0;
          const limit = args.limit ?? 100;
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > nativeScope.candidateCards.length
            || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('goal-target-attribution-page-invalid');
          const cards = nativeScope.candidateCards.slice(offset, offset + limit);
          const nextOffset = offset + cards.length < nativeScope.candidateCards.length ? offset + cards.length : null;
          return { result: JSON.stringify({ target: nativeScope.target, targetRevision: nativeScope.target.revision,
            cards, totalCandidates: nativeScope.totalCandidateCards, scopedCandidates: nativeScope.candidateCards.length,
            truncated: nativeScope.truncated, offset, limit, nextOffset }) };
        }
        return { result: JSON.stringify({ target: current.target, targetRevision: current.targetRevision, cards: store.listCards().map((card) => ({
          id: card.id, title: card.title, projectName: card.projectName, responsibleAgentId: card.responsibleAgentId,
        })) }) };
      }
      if (operation === 'attribute-target') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'attributionDecision'].includes(key))) throw new Error('goal-target-attribution-invalid');
        if (!args.attributionDecision) throw new Error('goal-target-attribution-invalid');
        return { result: JSON.stringify(attributeTarget(record, handoff, args.attributionDecision)) };
      }
      if (typeof args.handoffId !== 'string') throw new Error('goal-workflow-handoff-required');
      const collection = operation === 'collect-results' ? goalWorkflow.getCollectionAssignment(handoff.id) : null;
      const currentReview = goalWorkflow.getReviewAssignment(handoff.id);
      const discoveryReview = currentReview && store.db.prepare('SELECT subject_id FROM workbench_goal_workflow_discovery_reviews WHERE review_handoff_id=?').get(handoff.id);
      const discoveryParentRead = Boolean(discoveryReview && args.handoffId === currentReview.rootHandoffId);
      const related = args.handoffId === handoff.id ? { parentHandoffId: handoff.id }
        : discoveryReview && args.handoffId === currentReview.rootHandoffId ? goalWorkflow.get(args.handoffId) : goalWorkflow.get(handoff.id);
      const discoveryTableAvailable = Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_agent_discovery_review_subjects'").get());
      const discoverySourceIds = discoveryTableAvailable ? new Set(store.db.prepare(`SELECT DISTINCT source_handoff_id AS sourceHandoffId
        FROM workbench_agent_discovery_review_subjects WHERE manager_handoff_id IN (?,?) OR review_handoff_id IN (?,?)
          OR review_root_handoff_id IN (?,?) OR adoption_handoff_id IN (?,?) OR EXISTS (
            SELECT 1 FROM workbench_goal_workflows w,json_each(w.workflow_json,'$.steps') step
            WHERE w.handoff_id=? AND (json_extract(step.value,'$.childHandoffId')=workbench_agent_discovery_review_subjects.source_handoff_id
              OR EXISTS (SELECT 1 FROM json_each(step.value,'$.attempts') attempt
                WHERE json_extract(attempt.value,'$.childHandoffId')=workbench_agent_discovery_review_subjects.source_handoff_id))
          )`).all(handoff.id, args.handoffId, handoff.id, args.handoffId, handoff.id, args.handoffId,
        handoff.id, args.handoffId, args.handoffId).map((row) => row.sourceHandoffId)) : new Set();
      const safeWorkflowResult = (value) => {
        const redact = (item) => {
          if (Array.isArray(item)) return item.map(redact);
          if (!item || typeof item !== 'object') return item;
          if (Array.isArray(item.steps)) return { ...item, steps: item.steps.map((step) => {
            const output = { ...step };
            const ownsAcceptanceContext = item.handoffId === handoff.id || step.childHandoffId === handoff.id
              || currentReview?.current && currentReview.rootHandoffId === item.handoffId && currentReview.stepId === step.id
              || collection?.current && collection.rootHandoffId === item.handoffId && collection.stepId === step.id;
            if (!ownsAcceptanceContext && step.acceptanceItems?.some((criterion) => criterion.scenario || criterion.roleGuide)) {
              output.acceptanceItems = step.acceptanceItems.map(({ scenario, roleGuide, ...criterion }) => criterion);
            }
            if (step.review) output.review = workflowReviewForAgent(step.review);
            // Discovery reviewers must obtain the source from the separately approved review packet.
            if (discoverySourceIds.has(step.childHandoffId)) delete output.result;
            if (Array.isArray(step.attempts)) output.attempts = step.attempts.map((attempt) => {
              const safeAttempt = { ...attempt };
              if (attempt.review) safeAttempt.review = workflowReviewForAgent(attempt.review);
              if (discoverySourceIds.has(attempt.childHandoffId)) delete safeAttempt.result;
              return safeAttempt;
            });
            return output;
          }) };
          return item;
        };
        return redact(value);
      };
      if (operation === 'collect-results'
        ? !collection?.current || collection.rootHandoffId !== args.handoffId || collection.stepId !== args.stepId
        : !related || (args.handoffId !== handoff.id && related.parentHandoffId !== args.handoffId && !discoveryParentRead)) {
        throw new Error('goal-workflow-related-task-required');
      }
      if (operation === 'read') {
        const assignment = currentReview;
        const discoveryReview = assignment && store.db.prepare('SELECT subject_id AS subjectId,packet_digest AS packetDigest FROM workbench_goal_workflow_discovery_reviews WHERE review_handoff_id=?').get(handoff.id);
        if (discoveryReview && args.handoffId === assignment.rootHandoffId) return { result: JSON.stringify({ status: related.status,
          review: { subjectId: discoveryReview.subjectId, stepId: assignment.stepId, attempt: assignment.attempt,
            reviewerAgentId: assignment.reviewerAgentId, packetDigest: discoveryReview.packetDigest, note: '使用 read-discovery-review-packet 查看本次审核资料。' } }) };
        return { result: JSON.stringify(safeWorkflowResult(goalWorkflow.get(args.handoffId))) };
      }
      if (operation === 'suggest') return { result: JSON.stringify(safeWorkflowResult(goalWorkflow.suggest(args.handoffId))) };
      if (operation === 'ask-owner') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'handoffId', 'question', 'options', 'recommendedOptionId'].includes(key))
          || args.handoffId === handoff.id || related.parentHandoffId !== args.handoffId || !goalWorkflowContinuation) {
          throw new Error('goal-workflow-decision-related-task-required');
        }
        const decision = goalWorkflowContinuation.askDecision({ handoffId: handoff.id, sessionId: record.sessionId,
          requestId: record.requestId, question: args.question, options: args.options, recommendedOptionId: args.recommendedOptionId });
        return { result: JSON.stringify({ status: 'pending_user', decisionId: decision.decisionId,
          instruction: 'Finish this turn now with a valid strict JSON result; do not ask the same question again.' }) };
      }
      if (operation === 'wait-external') {
        if (Reflect.ownKeys(args).some((key) => !['operation', 'handoffId', 'reason'].includes(key))
          || args.handoffId === handoff.id || related.parentHandoffId !== args.handoffId || !goalWorkflowContinuation
          || typeof args.reason !== 'string' || !args.reason.trim() || args.reason.trim().length > 300) {
          throw new Error('goal-workflow-external-wait-invalid');
        }
        const decision = goalWorkflowContinuation.askDecision({ handoffId: handoff.id, sessionId: record.sessionId,
          requestId: record.requestId, question: `请核实该外部条件是否满足：${args.reason.trim()}`,
          options: [{ id: 'satisfied', label: '已核实，条件满足', impact: '仅按原计划与原授权继续；Host不自动核验外部系统', effect: 'continue' },
            { id: 'waiting', label: '尚未满足，继续等待', impact: '保持暂停，不触发后续阶段', effect: 'stay_paused' }],
          recommendedOptionId: 'waiting', waitKind: 'external' });
        return { result: JSON.stringify({ status: 'waiting_external', decisionId: decision.decisionId,
          instruction: 'Finish this turn now with a valid strict JSON result. The owner will verify the external condition; do not retry or claim it was checked.' }) };
      }
      const action = operation;
      const input = { ...args, action };
      delete input.operation;
      if (operation === 'review' || operation === 'collect-results') {
        if (args.handoffId === handoff.id) throw new Error('goal-workflow-parent-handoff-required');
        if (operation === 'review') {
          if (!currentReview?.current || currentReview.rootHandoffId !== args.handoffId || currentReview.stepId !== args.stepId) {
            throw new Error('goal-workflow-review-assignment-stale');
          }
          if (args.attempt !== undefined && args.attempt !== currentReview.attempt
            || args.resultDigest !== undefined && args.resultDigest !== currentReview.resultDigest) {
            throw new Error('goal-workflow-review-result-binding-required');
          }
          input.attempt = currentReview.attempt;
          input.resultDigest = currentReview.resultDigest;
        }
        return { result: JSON.stringify(safeWorkflowResult(goalWorkflow.updateAsAgent(input, handoff.id))) };
      }
      if (args.handoffId !== handoff.id) throw new Error('goal-workflow-current-task-required');
      return { result: JSON.stringify(safeWorkflowResult(goalWorkflow.updateAsAgent(input, handoff.id))) };
    },
  });

  const install = (agent, handoffId, requestId) => {
    if (!hasNativeToolScope(agent)) throw new Error('goal-workflow-native-tool-mode-required');
    if (store.getNativeTextAuthorization(handoffId)?.goalWorkflowStage?.finalTextReview) return () => {};
    if (records.has(agent)) throw new Error('goal-workflow-tools-already-installed');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || handoff.execution.requestId !== requestId || handoff.execution.sessionId !== agent.session?.id
      || agentRegistry.get(agent.session.id) !== agent || handoff.agentId !== handoff.snapshot.agent?.id) {
      throw new Error('goal-workflow-tool-task-unavailable');
    }
    const record = { agent, tools: agent.ctx.tools, handoffId, requestId, sessionId: agent.session.id, goal: handoff.goal,
      snapshotDigest: createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex'),
      employeeId: handoff.agentId, active: false, definition: null };
    record.definition = definitionFor(record);
    const disposeTool = record.tools.register(record.definition);
    if (typeof disposeTool !== 'function' || record.tools.get(TOOL_NAME, agent) !== record.definition) {
      disposeTool?.();
      throw new Error('goal-workflow-tool-registration-mismatch');
    }
    record.active = true;
    records.set(agent, record);
    return () => {
      if (!record.active) return;
      record.active = false;
      records.delete(agent);
      disposeTool();
    };
  };

  return Object.freeze({ install, allows, nativeTextAccess: true, recoveredTextReworkAccess: true });
}
