import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { ensureDefaultOrganization } from '../host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { createAgentAssistant } from './agent-assistant.mjs';
import { createTaskScopedAccess } from '../host/task-scoped-access.mjs';
import { HandoffExecutor } from '../host/execution.mjs';
import { PREVIEW_ARCHIVE_SAMPLE_NAME, createPreviewArchiveSummaryHandoff, previewArchiveSummaryState, refreshPreviewArchiveSummary } from './archive-summary-handoff.mjs';
import { PROJECT_PILOT_CARD, PROJECT_PILOT_AGENT_ID, runProjectPilotResult, seedProjectPilotCard } from './project-pilot.mjs';
import { proposeProjectTeam } from '../shared/software-team.mjs';
import { createGoalWorkflowService } from '../host/goal-workflow.mjs';
import { ensurePreviewCompanyRoles } from '../host/preview-company-roles.mjs';
import { createLocalTextExecution } from './local-text-execution.mjs';
import { createArchiveMaintenanceService } from '../host/archive-maintenance.mjs';
import { createDouyinObservationService } from '../host/douyin-observation.mjs';
import { createGitHubProjectObservations } from '../host/github-project-observations.mjs';
import { createOperationsWorkspaceActions, effectiveOperatingCapabilityVersion, rollBackUnverifiedGitHubVersion, validOperatingProjectScope } from '../host/operations-workspace.mjs';
import { createGitHubUpgradeActions } from '../host/github-upgrade.mjs';
import { createReferenceSuggestions } from '../host/reference-suggestions.mjs';
import { createUnassignedTargetHandoffService } from '../host/unassigned-target-handoff.mjs';
import { createWorkflowExecutionAuthorizer } from '../host/workflow-execution-authorization.mjs';
import { createAgentTemplateService } from '../host/agent-template-service.mjs';
import { createTaskAttentionClosureService } from '../host/task-attention-closures.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SEED_ID = 'fixture-v1';

function seedPreviewStore(store, fixture) {
  ensureDefaultOrganization(store);
  store.db.exec('CREATE TABLE IF NOT EXISTS workbench_preview_seed (seed_id TEXT PRIMARY KEY, seeded_at TEXT NOT NULL) STRICT');
  const marker = store.db.prepare('SELECT 1 FROM workbench_preview_seed WHERE seed_id=?').get(SEED_ID);
  if (marker) return;
  store.transaction(() => {
    const agentTimeBase = Date.parse('2026-11-03T11:00:00.000Z');
    for (const [index, agent] of fixture.agents.entries()) {
      const at = new Date(agentTimeBase + index).toISOString();
      store.db.prepare('UPDATE agents SET created_at=?,updated_at=? WHERE id=?').run(at, at, agent.id);
    }
    const cardTimeBase = Date.parse('2026-11-03T11:00:00.000Z');
    for (const [index, card] of fixture.cards.entries()) {
      const at = new Date(cardTimeBase - index).toISOString();
      store.db.prepare('UPDATE workbench_cards SET created_at=?,updated_at=? WHERE id=?').run(at, at, card.id);
    }
    for (const [index, agent] of fixture.agents.entries()) {
      if (store.db.prepare('SELECT 1 FROM agents WHERE id=?').get(agent.id)) continue;
      const at = new Date(Date.parse('2026-11-03T11:00:00.000Z') - index).toISOString();
      store.db.prepare(`INSERT INTO agents (id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at)
        VALUES (?,?,?,?,NULL,?,?,?, ?,?)`).run(agent.id, agent.name, agent.description, agent.projectName, agent.managerId ?? DEFAULT_CEO_AGENT_ID, agent.roleLabel ?? null, agent.status, at, at);
    }
    for (const [index, card] of fixture.cards.entries()) {
      const at = new Date(cardTimeBase - index).toISOString();
      store.db.prepare(`INSERT OR IGNORE INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(card.id, card.title, card.projectName, card.responsibleAgentId, card.description, at, at);
      for (const metric of card.metrics ?? []) {
        store.db.prepare(`INSERT OR IGNORE INTO workbench_metrics (id,card_id,name,value,unit,period,source,source_label,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(metric.id, card.id, metric.name, metric.value, metric.unit, metric.period, metric.source, metric.sourceLabel, metric.updatedAt);
      }
    }
    for (const link of fixture.cardLinks ?? []) {
      const [first, second] = [link.cardId, link.relatedCardId].sort();
      store.db.prepare('INSERT OR IGNORE INTO workbench_card_links (card_id,related_card_id,created_at) VALUES (?,?,?)').run(first, second, new Date().toISOString());
    }
    for (const progress of fixture.projectProgress ?? []) {
      store.db.prepare(`INSERT OR IGNORE INTO workbench_project_progress
        (project_name,check_date,last_progress_date,last_progress_note,business_status,status_reason,updated_at) VALUES (?,?,?,?,?,?,?)`)
        .run(progress.projectName, progress.checkDate, progress.lastProgressDate, progress.lastProgressNote, progress.businessStatus, progress.statusReason, progress.updatedAt);
    }
    for (const handoff of fixture.handoffs ?? []) {
      let executionStatus = handoff.execution?.status ?? 'pending';
      if (['queued', 'queued_paused', 'cancelled'].includes(executionStatus)) executionStatus = 'pending';
      if (!['pending', 'running', 'completed', 'failed', 'interrupted'].includes(executionStatus)) executionStatus = 'pending';
      store.db.prepare(`INSERT OR IGNORE INTO workbench_handoffs
        (id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,execution_status,execution_session_id,execution_error,execution_diagnostic_json,execution_result_json,execution_started_at,execution_completed_at,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(handoff.id, handoff.requestId, JSON.stringify([handoff.goal, handoff.cardId, handoff.agentId]), handoff.goal, handoff.cardId, handoff.agentId,
          JSON.stringify(handoff.snapshot), 'pending_execution_adapter', executionStatus, handoff.execution?.sessionId ?? null, handoff.execution?.error ?? null,
          handoff.execution?.diagnostic ? JSON.stringify(handoff.execution.diagnostic) : null,
          handoff.execution?.result ? JSON.stringify(handoff.execution.result) : null,
          handoff.execution?.startedAt ?? null, handoff.execution?.completedAt ?? null, handoff.createdAt);
      const queueState = handoff.execution?.queue?.state ?? (handoff.execution?.status === 'queued' ? 'queued' : null);
      if (queueState && ['queued', 'queued_paused', 'cancelled'].includes(queueState)) {
        store.db.prepare(`INSERT OR IGNORE INTO workbench_execution_queue (handoff_id,state,requested_at,pause_reason)
          VALUES (?,?,?,?)`).run(handoff.id, queueState, handoff.execution.queue?.requestedAt ?? handoff.createdAt, handoff.execution.queue?.pauseReason ?? null);
      }
    }
    store.db.prepare('INSERT INTO workbench_preview_seed (seed_id,seeded_at) VALUES (?,?)').run(SEED_ID, new Date().toISOString());
  });
}

export async function createPreviewApi({ WorkbenchStore, fixtureFactory, archiveWorkspaceFactory, stateDir = path.join(root, '.work', 'dsh-web-preview-data'), modelAdapter = null, modelConfigError = null, archiveSummaryRunnerFactory, localTextExecutionEnv = process.env, localTextRequestJson, archiveWriterFactory = null, douyinObservationReader = null, projectPilot = false, operationsTrial = false, githubUpgradeFetch = globalThis.fetch }) {
  if (!path.isAbsolute(stateDir)) throw new Error('preview-state-dir-must-be-absolute');
  fs.mkdirSync(stateDir, { recursive: true });
  let isolationHandoffId = null;
  const store = new WorkbenchStore(stateDir, projectPilot ? {
    syntheticExecutionIsolation: ({ handoffId, phase }) => phase === 'claim' && handoffId === isolationHandoffId,
  } : undefined);
  const fixture = fixtureFactory();
  let goalWorkflow = null;
  const authorizeWorkflowExecution = createWorkflowExecutionAuthorizer({ store, getGoalWorkflow: () => goalWorkflow });
  const archiveWorkspace = projectPilot ? null : archiveWorkspaceFactory?.({ store, stateDir }) ?? null;
  const githubUpgradeActions = projectPilot ? {} : createGitHubUpgradeActions({ store, isOwnerAction: () => true, fetchImpl: githubUpgradeFetch });
  const operatingActions = projectPilot ? {} : createOperationsWorkspaceActions({ store, requireOwner() {} });
  const githubProjectActions = projectPilot ? {} : createGitHubProjectObservations({ db: store.db, isOwnerAction: () => true,
    validateScope: target => validOperatingProjectScope(store, target), fetchImpl: githubUpgradeFetch,
    resolveVersion: ({ cardId }) => effectiveOperatingCapabilityVersion(store, cardId, 'github'),
    rollBackVersion: input => rollBackUnverifiedGitHubVersion(store, input) });
  const referenceSuggestions = projectPilot ? null : createReferenceSuggestions({ store, archiveWorkspace, isOwnerAction: () => true });
  const referenceActions = new Map([
    ['listReferenceSuggestions', referenceSuggestions?.list],
    ['createReferenceSuggestion', referenceSuggestions?.create],
    ['recordReferenceSuggestionFeedback', referenceSuggestions?.decide],
    ['listReferenceSuggestionFeedback', referenceSuggestions?.history],
  ]);
  const archiveWriter = !projectPilot && archiveWorkspace && archiveWriterFactory ? archiveWriterFactory({ store, archiveWorkspace, stateDir }) : null;
  const writeGuarded = typeof archiveWriter === 'function' ? archiveWriter : archiveWriter?.writeGuarded ?? null;
  let localTextConfigError = null;
  let localTextExecution = null;
  if (!projectPilot) {
    try { localTextExecution = createLocalTextExecution({ store, env: localTextExecutionEnv, authorizeWorkflowExecution, ...(localTextRequestJson ? { requestJson: localTextRequestJson } : {}) }); }
    catch (error) { localTextConfigError = error instanceof Error ? error.message : String(error); }
  }
  let archiveSummaryRunner = null;
  let previewExecutor = null;
  let runArchiveSummary = null;
  if (archiveSummaryRunnerFactory && !projectPilot) {
    archiveSummaryRunner = archiveSummaryRunnerFactory({ store });
  }
  const scopedRunners = Object.fromEntries([archiveSummaryRunner, localTextExecution?.runner].filter(Boolean).map((runner) => [runner.runnerId, runner]));
  if (Object.keys(scopedRunners).length) previewExecutor = new HandoffExecutor({ store, cwd: stateDir, scopedRunners });
  localTextExecution?.attachExecutor(previewExecutor);
  if (archiveSummaryRunner && previewExecutor) runArchiveSummary = createPreviewArchiveSummaryHandoff({ store, executor: previewExecutor, runner: archiveSummaryRunner });
  const archiveProofAdapter = store.executionScopeProofAdapter ?? null;
  if (localTextExecution?.runner) {
    store.executionScopeProofAdapter = {
      selectPermissionRequestId(input) {
        if (localTextExecution.hasRun(input.handoffId)) return localTextExecution.proofAdapter.selectPermissionRequestId(input);
        if (archiveProofAdapter) return archiveProofAdapter.selectPermissionRequestId(input);
        throw new Error('execution-isolation-unverified');
      },
      proveExecutionScope(evidence) {
        if (localTextExecution.hasRun(evidence.handoffId)) return localTextExecution.proofAdapter.proveExecutionScope(evidence);
        if (archiveProofAdapter) return archiveProofAdapter.proveExecutionScope(evidence);
        throw new Error('execution-isolation-unverified');
      },
    };
  }
  const assistant = createAgentAssistant({ store, modelAdapter: projectPilot ? null : modelAdapter });
  const ownerIssueHandoffs = new Set();
  const taskAccess = createTaskScopedAccess({
    store, archiveWorkspace, ownerPreviewOnly: true,
    authorizeIssue: ({ handoffId }) => ownerIssueHandoffs.has(handoffId),
    authorizeDelegatedRead: ({ handoffId }) => goalWorkflow.get(handoffId)?.status === 'child' && goalWorkflow.isCurrentDispatchedChild(handoffId),
  });
  const sameOriginPreviewInvocation = Symbol('same-origin-preview-invocation');
  goalWorkflow = createGoalWorkflowService(store);
  const unassignedTargetHandoff = !projectPilot ? createUnassignedTargetHandoffService(store) : null;
  const douyinObservation = !projectPilot && douyinObservationReader
    ? createDouyinObservationService({ store, reader: douyinObservationReader }) : null;
  let douyinSchedulerTimer = null;
  let douyinSchedulerClosed = false;
  const douyinSchedulerInFlight = new Map();
  const stopDouyinScheduler = () => {
    if (douyinSchedulerTimer) clearTimeout(douyinSchedulerTimer);
    douyinSchedulerTimer = null;
  };
  const scheduleDouyinSync = () => {
    stopDouyinScheduler();
    if (!douyinObservation || douyinSchedulerClosed || !douyinObservation.listAccounts().some((item) => item.trackingEnabled)) return;
    douyinSchedulerTimer = setTimeout(() => { for (const binding of douyinObservation.listAccounts()) if (binding.trackingEnabled) void runDouyinSync(binding.accountIdentity); }, millisecondsUntilNextShanghaiDay());
    douyinSchedulerTimer.unref?.();
  };
  const runDouyinSync = (accountIdentity) => {
    if (!douyinObservation || douyinSchedulerClosed || !douyinObservation.listAccounts().some((item) => item.accountIdentity === accountIdentity && item.trackingEnabled)) return Promise.resolve(null);
    if (douyinSchedulerInFlight.has(accountIdentity)) return douyinSchedulerInFlight.get(accountIdentity);
    const current = douyinObservation.syncIfDue(accountIdentity).catch(() => null).finally(() => {
      if (douyinSchedulerInFlight.get(accountIdentity) === current) douyinSchedulerInFlight.delete(accountIdentity);
      scheduleDouyinSync();
    });
    douyinSchedulerInFlight.set(accountIdentity, current);
    return current;
  };
  if (douyinObservation) for (const binding of douyinObservation.listAccounts()) if (binding.trackingEnabled) void runDouyinSync(binding.accountIdentity);
  const archiveMaintenance = !projectPilot && archiveWorkspace ? createArchiveMaintenanceService({
    store, archiveWorkspace, writeGuarded,
    readTaskArchive: async ({ handoffId, relativePath }) => {
      const before = await archiveWorkspace.getArchiveLocation();
      ownerIssueHandoffs.add(handoffId);
      let token;
      try {
        token = await taskAccess.issue(handoffId);
        const result = await taskAccess.read(token, { operation: 'archive', relativePath });
        const after = await archiveWorkspace.getArchiveLocation();
        if (before?.bindingId !== after?.bindingId) throw new Error('archive-maintenance-binding-changed');
        return { ...result.document, bindingId: after.bindingId };
      } finally {
        if (token) taskAccess.revoke(token);
        ownerIssueHandoffs.delete(handoffId);
      }
    },
    getAcceptedWorkflow: (handoffId) => {
      const workflow = goalWorkflow.get(handoffId);
      if (!workflow || !['complete', 'archived'].includes(workflow.status)
        || workflow.steps.length === 0 || workflow.steps.some((step) => step.status !== 'accepted')) return null;
      const handoff = store.getHandoff(handoffId);
      if (!handoff) return null;
      const evidence = { handoffId, projectName: handoff.snapshot.card.projectName ?? null, cardId: handoff.cardId,
        steps: workflow.steps.map(({ id, title, acceptance, result, review, attempts }) => ({ id, title, acceptance, result, review, attempts })) };
      return { id: handoffId, status: workflow.status, allStepsAccepted: true,
        resultDigest: createHash('sha256').update(JSON.stringify(evidence), 'utf8').digest('hex'),
        projectName: evidence.projectName, cardId: handoff.cardId };
    },
  }) : null;
  seedPreviewStore(store, await fixture.getWorkspace());
  if (!projectPilot) ensurePreviewCompanyRoles(store);
  if (projectPilot) seedProjectPilotCard(store);
  const fixtureSeed = await fixture.getWorkspace();
  const interruptedFixture = fixtureSeed.handoffs.find((item) => item.id === 'fixture-handoff-running');
  if (interruptedFixture) store.transaction(() => {
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='pending', execution_request_id=NULL, execution_session_id=NULL,
      execution_error=NULL, execution_diagnostic_json=NULL, execution_result_json=NULL, execution_started_at=NULL, execution_completed_at=NULL
      WHERE id=? AND request_id=? AND execution_status IN ('starting','running','interrupted')`).run(interruptedFixture.id, interruptedFixture.requestId);
    store.db.prepare("DELETE FROM workbench_execution_queue WHERE handoff_id=? AND state='claimed'").run(interruptedFixture.id);
  });
  const trialActions = operationsTrial && !projectPilot ? {
    ...createAgentTemplateService({ db: store.db, getSkills: () => store.org.listSkillCatalog(), isOwnerAction: () => true }),
    ...createTaskAttentionClosureService({ store, getWorkflow: handoffId => goalWorkflow?.get(handoffId) }),
    listAgentProfileVersions: agentId => store.listAgentProfileVersions(agentId),
    getAgentProfileVersion: ({ agentId, versionId } = {}) => store.getAgentProfileVersion(agentId, versionId),
  } : {};
  const allowed = new Set(['getWorkspace', 'getCard', 'listCardLinks', 'listMetricHistory', 'saveCard', 'saveMetric', 'deleteCard', 'createAgent', 'updateAgent', 'deleteAgent', 'saveProjectProgress', 'createHandoff', 'getHandoffCreateReceipt', 'saveUnassignedTarget', 'updateUnassignedTargetCard', 'addCardLink', 'removeCardLink', 'createReviewRequest', 'decideReviewRequest', 'createExecutionPermissionRequest']);

  async function call(method, args, invocation = null) {
    if (!Array.isArray(args)) throw new Error('preview-api-arguments-invalid');
    if (Object.hasOwn(trialActions, method)) {
      if (invocation !== sameOriginPreviewInvocation || args.length !== 1) throw new Error('same-origin-preview-required');
      return trialActions[method](args[0]);
    }
    if (Object.hasOwn(operatingActions, method)) {
      const needsInput = !['listOperatingProjects', 'listOperationsAttentionVisibility', 'listOperatingSourceAttention', 'getOperatingPreferences'].includes(method);
      if (invocation !== sameOriginPreviewInvocation || args.length !== Number(needsInput)
        || (needsInput && (!args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])))) throw new Error('same-origin-preview-required');
      return operatingActions[method](...args);
    }
    if (Object.hasOwn(githubProjectActions, method)) {
      if (invocation !== sameOriginPreviewInvocation || args.length !== 1 || !args[0]
        || typeof args[0] !== 'object' || Array.isArray(args[0])) throw new Error('same-origin-preview-required');
      return githubProjectActions[method](args[0]);
    }
    if (Object.hasOwn(githubUpgradeActions, method)) {
      const needsInput = !['listGitHubUpgradeReleases', 'refreshGitHubUpgradeRelease'].includes(method);
      if (invocation !== sameOriginPreviewInvocation || args.length !== Number(needsInput)
        || (needsInput && (!args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])))) throw new Error('same-origin-preview-required');
      return githubUpgradeActions[method](...args);
    }
    if (method === 'getHandoff') {
      if (invocation !== sameOriginPreviewInvocation || args.length !== 1 || typeof args[0] !== 'string') throw new Error('same-origin-preview-required');
      return store.getHandoff(args[0]);
    }
    if (referenceActions.has(method)) {
      if (invocation !== sameOriginPreviewInvocation || !referenceSuggestions || args.length !== 1) throw new Error('same-origin-preview-required');
      return referenceActions.get(method)(args[0]);
    }
    if (method === 'runProjectPilotResult') {
      if (!projectPilot || invocation !== sameOriginPreviewInvocation || args.length !== 1 || !args[0]
        || Object.keys(args[0]).length !== 1 || typeof args[0].handoffId !== 'string') throw new Error('same-origin-project-pilot-required');
      return runProjectPilotResult({ store, handoffId: args[0].handoffId, setIsolationHandoffId: (id) => { isolationHandoffId = id; } });
    }
    if (method === 'runPreviewArchiveSummarySample') {
      if (invocation !== sameOriginPreviewInvocation || !runArchiveSummary) throw new Error('same-origin-preview-required');
      if (args.length !== 1 || !args[0] || Object.keys(args[0]).length !== 1 || typeof args[0].requestId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args[0].requestId)) throw new Error('preview-archive-request-id-invalid');
      return runArchiveSummary(args[0]);
    }
    if (method === 'refreshPreviewArchiveSummary') {
      if (invocation !== sameOriginPreviewInvocation || !previewExecutor || !archiveSummaryRunner) throw new Error('same-origin-preview-required');
      if (args.length !== 1 || !args[0] || Object.keys(args[0]).length !== 1 || typeof args[0].requestId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args[0].requestId)) throw new Error('preview-archive-request-id-invalid');
      return refreshPreviewArchiveSummary({ store, executor: previewExecutor }, args[0]);
    }
    if (method === 'checkTaskReadScope') {
      const input = args[0];
      if (invocation !== sameOriginPreviewInvocation || !input || typeof input.handoffId !== 'string' || !input.request) throw new Error('task-scoped-same-origin-preview-required');
      ownerIssueHandoffs.add(input.handoffId);
      let token;
      try {
        token = await taskAccess.issue(input.handoffId);
        return await taskAccess.read(token, input.request);
      } finally {
        if (token) taskAccess.revoke(token);
        ownerIssueHandoffs.delete(input.handoffId);
      }
    }
    if (method === 'getGoalWorkflow') {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-get');
      return goalWorkflow.get(args[0], { includeAssignedStepTitle: true });
    }
    if (method === 'getGoalWorkflowSuggestion') {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-suggestion-get');
      return goalWorkflow.suggest(args[0]);
    }
    if (method === 'updateGoalWorkflow') {
      if (invocation !== sameOriginPreviewInvocation) throw new Error('same-origin-preview-required');
      if (args.length !== 1) throw new Error('invalid-goal-workflow-update');
      return goalWorkflow.update(args[0]);
    }
    if (method === 'listLocalTextModels') {
      if (invocation !== sameOriginPreviewInvocation || projectPilot || args.length !== 0 || !localTextExecution) throw new Error('same-origin-preview-required');
      return localTextExecution.listLocalTextModels();
    }
    if (method === 'getAgentLocalTextModel') {
      if (invocation !== sameOriginPreviewInvocation || projectPilot || args.length !== 1 || typeof args[0] !== 'string' || !localTextExecution) throw new Error('same-origin-preview-required');
      return localTextExecution.getAgentLocalTextModel(args[0]);
    }
    if (method === 'setAgentLocalTextModel') {
      if (invocation !== sameOriginPreviewInvocation || projectPilot || !localTextExecution || args.length !== 1
        || !args[0] || Array.isArray(args[0]) || Object.keys(args[0]).sort().join(',') !== 'agentId,expectedModelId,modelId'
        || typeof args[0].agentId !== 'string' || (args[0].modelId !== null && typeof args[0].modelId !== 'string')
        || (args[0].expectedModelId !== null && typeof args[0].expectedModelId !== 'string')) throw new Error('same-origin-preview-required');
      return localTextExecution.setAgentLocalTextModel(args[0]);
    }
    if (method === 'getLocalTextExecutionInfo') {
      if (args.length !== 1 || typeof args[0] !== 'string') throw new Error('invalid-local-text-execution-info');
      const handoffId = args[0];
      const model = localTextExecution?.modelInfoForHandoff(handoffId) ?? { available: false, providerId: null, modelId: null };
      const workflowAttempt = goalWorkflow.getCurrentDispatchedAttempt(handoffId);
      const eligible = (localTextExecution?.canStart(handoffId) ?? false) && workflowAttempt?.executionKind === 'local_text';
      const instructions = eligible
        ? localTextExecution.instructionsInfoForHandoff(handoffId)
        : { instructions: '', reviewedInstructionsHash: null };
      return { ...model, ...instructions, started: localTextExecution?.hasRun(handoffId) ?? false,
        authorizationPolicy: 'current-child-owner-approval-v1',
        executionKind: workflowAttempt?.executionKind ?? null,
        held: Boolean(workflowAttempt && workflowAttempt.executionKind !== 'local_text'),
        holdReason: workflowAttempt && workflowAttempt.executionKind !== 'local_text' ? `execution-kind-held:${workflowAttempt.executionKind}` : null,
        eligible,
        ...(localTextConfigError ? { configError: localTextConfigError } : {}) };
    }
    if (method === 'startLocalTextExecution') {
      if (invocation !== sameOriginPreviewInvocation || projectPilot) throw new Error('same-origin-preview-required');
      const input = args[0];
      if (args.length !== 1 || !input || Array.isArray(input)
        || Object.keys(input).some((key) => !['handoffId', 'reviewedText', 'reviewedModelId', 'reviewedInstructionsHash'].includes(key))
        || !['handoffId,reviewedModelId,reviewedText', 'handoffId,reviewedInstructionsHash,reviewedModelId,reviewedText'].includes(Object.keys(input).sort().join(','))
        || typeof input.handoffId !== 'string' || typeof input.reviewedText !== 'string'
        || typeof input.reviewedModelId !== 'string' || (input.reviewedInstructionsHash !== undefined && typeof input.reviewedInstructionsHash !== 'string')) throw new Error('invalid-local-text-execution-start');
      if (!localTextExecution) throw new Error('local-text-execution-unavailable');
      const workflowAttempt = goalWorkflow.getCurrentDispatchedAttempt(input.handoffId);
      if (!workflowAttempt) throw new Error('local-text-child-not-currently-dispatched');
      if (workflowAttempt.executionKind !== 'local_text') throw new Error(`workflow-execution-held:${workflowAttempt.executionKind}`);
      return localTextExecution.start(input.handoffId, {
        reviewedText: input.reviewedText,
        reviewedModelId: input.reviewedModelId,
        ...(input.reviewedInstructionsHash !== undefined ? { reviewedInstructionsHash: input.reviewedInstructionsHash } : {}),
      });
    }
    if (method === 'refreshLocalTextExecution') {
      if (invocation !== sameOriginPreviewInvocation || projectPilot) throw new Error('same-origin-preview-required');
      if (args.length !== 1 || !args[0] || Array.isArray(args[0]) || Object.keys(args[0]).length !== 1 || typeof args[0].handoffId !== 'string') throw new Error('invalid-local-text-execution-refresh');
      if (!localTextExecution) throw new Error('local-text-execution-unavailable');
      return localTextExecution.refresh(args[0].handoffId);
    }
    if (method === 'getDouyinHandoffEvidence') {
      if (invocation !== sameOriginPreviewInvocation || !douyinObservation || args.length !== 1
        || typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 80) throw new Error('same-origin-preview-required');
      return douyinObservation.getLinkedHandoffEvidence(args[0]);
    }
    if (['getProjectDouyin', 'setProjectDouyinEnabled', 'refreshProjectDouyin'].includes(method)) {
      if (invocation !== sameOriginPreviewInvocation || !douyinObservation || args.length !== 1) throw new Error('same-origin-preview-required');
      return douyinObservation[method](args[0]);
    }
    const douyinReadMethods = new Set(['getDouyinObservationState', 'listDouyinObservationSnapshots', 'listDouyinObservationDrafts', 'listDouyinTrialRecords']);
    const douyinActions = {
      openDouyinLogin: () => douyinObservation.openLogin(args[0]),
      probeDouyinAccount: () => douyinObservation.probeAccount(args[0]),
      bindDouyinAccount: () => douyinObservation.bindAccount(args[0]),
      clearDouyinAccountBinding: () => douyinObservation.clearAccountBinding(args[0]),
      enableDouyinTracking: async () => { const result = douyinObservation.enableTracking(args[0]); await runDouyinSync(result.accountIdentity); return result; },
      disableDouyinTracking: () => { const result = douyinObservation.disableTracking(args[0]); scheduleDouyinSync(); return result; },
      setDouyinSelectedWork: () => douyinObservation.setSelectedWork(args[0].selection, args[0].accountIdentity),
      syncDouyinObservation: () => douyinObservation.sync(args[0]),
      syncDouyinObservationIfDue: () => douyinObservation.syncIfDue(args[0]),
      importDouyinObservation: () => douyinObservation.importObservation(args[0]),
      createDouyinVideoHandoffDraft: () => douyinObservation.createVideoHandoffDraft(args[0]),
      createDouyinVideoTrialRecord: () => douyinObservation.createVideoTrialRecord(args[0]),
      updateDouyinVideoHandoffDraft: () => douyinObservation.updateVideoHandoffDraft(args[0]),
      createDouyinDraftHandoff: () => {
        const { draftId, input } = args[0] ?? {};
        if (typeof draftId !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('douyin-handoff-input-invalid');
        const fields = Object.keys(input).sort();
        if (fields.join(',') !== 'agentId,cardId,goal') throw new Error('douyin-handoff-input-invalid');
        const { accountIdentity, expectedEditVersion } = args[0];
        const draft = douyinObservation.getVideoHandoffDraft(draftId, accountIdentity);
        if (expectedEditVersion !== undefined && expectedEditVersion !== draft.editVersion) throw new Error('douyin-video-draft-version-changed');
        if (input.goal !== draft.goal) throw new Error('douyin-handoff-goal-must-match-draft');
        const card = store.getCard(input.cardId);
        if (!card || card.responsibleAgentId !== input.agentId) throw new Error('douyin-handoff-card-owner-required');
        const binding = store.db.prepare('SELECT card_id FROM workbench_preview_douyin_accounts WHERE account_identity=?').get(accountIdentity);
        if (!binding || binding.card_id !== input.cardId) throw new Error('douyin-handoff-account-card-mismatch');
        const linkedId = douyinObservation.getDraftHandoffLink(draftId, accountIdentity);
        if (linkedId) {
          const linked = store.getHandoff(linkedId);
          if (!linked || linked.cardId !== input.cardId || linked.agentId !== input.agentId) throw new Error('douyin-linked-handoff-missing');
          return linked;
        }
        const requestId = requestIdForDouyinDraft(draftId);
        return store.createHandoff({ ...input, requestId }, (handoff) => douyinObservation.linkDraftToHandoff({ draftId, handoffId: handoff.id, accountIdentity, expectedEditVersion }));
      },
    };
    if (douyinReadMethods.has(method) || Object.hasOwn(douyinActions, method)) {
      if (invocation !== sameOriginPreviewInvocation || !douyinObservation) throw new Error('same-origin-preview-required');
      if (douyinReadMethods.has(method)) {
        if (args.length > 1) throw new Error('douyin-observation-input-invalid');
        if (method === 'getDouyinObservationState') return douyinObservation.getState(null, args[0] ?? null);
        if (method === 'listDouyinObservationSnapshots') return douyinObservation.listSnapshots(30, args[0] ?? null);
        if (method === 'listDouyinObservationDrafts') return douyinObservation.listVideoHandoffDrafts(args[0] ?? null);
        return douyinObservation.listVideoTrialRecords(args[0] ?? null);
      }
      if (['disableDouyinTracking', 'syncDouyinObservation', 'syncDouyinObservationIfDue', 'probeDouyinAccount'].includes(method) && args.length !== 1) throw new Error('douyin-observation-input-invalid');
      if (method === 'openDouyinLogin' && args.length > 1) throw new Error('douyin-observation-input-invalid');
      if (args.length > 1) throw new Error('douyin-observation-input-invalid');
      return douyinActions[method]();
    }
    if (method === 'listArchiveMaintenanceProposals') {
      if (invocation !== sameOriginPreviewInvocation || !archiveMaintenance || args.length !== 1 || typeof args[0] !== 'string') throw new Error('same-origin-preview-required');
      return archiveMaintenance.listForSource(args[0]);
    }
    if (method === 'createUnassignedTargetHandoff') {
      if (invocation !== sameOriginPreviewInvocation || !unassignedTargetHandoff || args.length !== 1
        || !args[0] || Array.isArray(args[0]) || Object.keys(args[0]).length !== 1 || typeof args[0].targetId !== 'string') {
        throw new Error('same-origin-unassigned-target-handoff-required');
      }
      return unassignedTargetHandoff.create(args[0].targetId);
    }
    if (method === 'createArchiveMaintenanceProposal' || method === 'getArchiveMaintenanceSummary'
      || method === 'getArchiveMaintenanceOwnerView' || method === 'reconcileArchiveMaintenanceProposal'
      || method === 'applyArchiveMaintenanceProposal' || method === 'recoverArchiveMaintenanceProposal') {
      if (invocation !== sameOriginPreviewInvocation || !archiveMaintenance) throw new Error('same-origin-preview-required');
      if (args.length !== 1 || !args[0] || Array.isArray(args[0])) throw new Error('archive-maintenance-input-invalid');
      if (method === 'createArchiveMaintenanceProposal') return archiveMaintenance.createProposal(args[0]);
      if (method === 'applyArchiveMaintenanceProposal') return archiveMaintenance.applyProposal(args[0]);
      if (method === 'recoverArchiveMaintenanceProposal') return archiveMaintenance.recoverProposal(args[0]);
      if (Object.keys(args[0]).length !== 1 || typeof args[0].id !== 'string') throw new Error('archive-maintenance-input-invalid');
      if (method === 'getArchiveMaintenanceSummary') return archiveMaintenance.getSummary(args[0].id);
      if (method === 'getArchiveMaintenanceOwnerView') return archiveMaintenance.getOwnerView(args[0].id);
      return archiveMaintenance.reconcileProposal(args[0].id);
    }
    if (method === 'createAssistantTask') return assistant.createTask(args[0] ?? {});
    if (method === 'generateAssistantProfile') return assistant.generate(args[0] ?? {});
    if (method === 'getAssistantModelInfo') return { ...assistant.modelInfo(), modelConfigError };
    if (method === 'syncArchiveCards') {
      if (!archiveWorkspace || args.length !== 2 || typeof args[0] !== 'string' || !args[0]
        || typeof args[1] !== 'string' || !/^[a-f0-9]{64}$/.test(args[1])) throw new Error('archive-connection-preview-required');
      return archiveWorkspace.syncArchiveCards(args[0], { expectedDigest: args[1] });
    }
    if (['getArchiveLocation', 'getArchiveOverview', 'createArchiveLocation', 'bindArchiveLocation', 'chooseArchiveDirectory', 'listArchiveEntries', 'searchArchiveEntries', 'previewArchiveEntry', 'readArchiveDocument', 'listCardArchiveLinks', 'saveCardArchiveLink', 'removeCardArchiveLink', 'cardArchivePassages', 'previewArchiveConnection', 'listArchiveCardSources'].includes(method)) {
      if (!archiveWorkspace || typeof archiveWorkspace[method] !== 'function') throw new Error('archive-workspace-unavailable');
      return archiveWorkspace[method](...args);
    }
    if (!allowed.has(method)) throw new Error('preview-api-method-not-allowed');
    if (method === 'getHandoffCreateReceipt') {
      if (invocation !== sameOriginPreviewInvocation || args.length !== 1 || !args[0]
        || Object.keys(args[0]).length !== 1 || typeof args[0].requestId !== 'string') throw new Error('same-origin-preview-required');
      return store.getHandoffCreateReceipt(args[0].requestId);
    }
    if (method === 'getWorkspace') {
      const demo = await fixture.getWorkspace();
      const cards = store.listCards();
      const cardLinks = [...new Map(cards.flatMap((card) => store.listCardLinks(card.id)).map((link) => [`${link.cardId}:${link.relatedCardId}`, link])).values()];
      const agentOrder = new Map(demo.agents.map((agent, index) => [agent.id, index]));
      const agents = store.listAgents().sort((a, b) => (agentOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (agentOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER));
      const fixtureHandoffs = new Map(demo.handoffs.map((item) => [item.id, item]));
      const handoffs = store.listHandoffs().map((item) => {
        const executionSourceId = store.db.prepare('SELECT execution_source_id FROM workbench_handoffs WHERE id=?').get(item.id)?.execution_source_id;
        const sessionKind = executionSourceId === 'preview-local-text-v1' ? 'local-text'
          : executionSourceId === 'preview-archive-summary-local-v1' ? 'archive-summary' : null;
        const withSessionKind = sessionKind ? { ...item, execution: { ...item.execution, sessionKind } } : item;
        const sample = fixtureHandoffs.get(item.id);
        if (!sample || sample.requestId !== item.requestId || !['fixture-handoff-running', 'fixture-handoff-queued'].includes(item.id)) return withSessionKind;
        return { ...withSessionKind, execution: { ...withSessionKind.execution, status: sample.execution.status, error: sample.execution.error, queue: sample.execution.queue } };
      });
      const unassignedTargets = store.listUnassignedTargets().map((item) => ({ ...item, handoffId: unassignedTargetHandoff?.get(item.id)?.id ?? null }));
      const registeredProjects = new Set(store.listRegisteredOperatingProjectCardIds());
      return { cards, agents, teamProposalAgents: store.listTeamProposalAgents(), handoffs, unassignedTargets, projectProgress: store.listProjectProgress(), registeredProjectCardIds: cards.filter(card => registeredProjects.has(card.id)).map(card => card.id), reviewRequests: store.listReviewRequests(), executionPermissionRequests: store.listExecutionPermissionRequests(), cardLinks, goalWorkflowCapability: !projectPilot, localTextExecutionCapability: !projectPilot, unassignedTargetHandoffCapability: Boolean(unassignedTargetHandoff), douyinObservationCapability: Boolean(douyinObservation), referenceSuggestionsCapability: Boolean(referenceSuggestions), archiveMaintenanceCapability: Boolean(archiveMaintenance), archiveWriteCapability: typeof writeGuarded === 'function', previewArchiveSummary: archiveSummaryRunner ? previewArchiveSummaryState(store) : null, previewArchiveSummaryCapability: archiveSummaryRunner ? { sampleName: PREVIEW_ARCHIVE_SAMPLE_NAME } : null, projectPilotCapability: projectPilot ? { cardId: PROJECT_PILOT_CARD.id, agentId: PROJECT_PILOT_AGENT_ID } : null };
    }
    if (method === 'getCard') return store.getCard(args[0]);
    if (method === 'saveCard') {
      const input = args[0];
      const fields = new Set(['id', 'title', 'projectName', 'groupName', 'responsibleAgentId', 'description', 'createOnly', 'expectedBaseline']);
      if (args.length !== 1 || !input || Array.isArray(input) || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
        || Reflect.ownKeys(input).some((key) => typeof key !== 'string' || !fields.has(key))) throw new Error('invalid-card-input');
      return store.saveCard(input);
    }
    if (method === 'saveUnassignedTarget') {
      const savedTarget = await store.saveUnassignedTargetWithAttribution(args[0]);
      const teamFormation = proposeProjectTeam(store, savedTarget.goal, savedTarget.id);
      const target = teamFormation ? store.getUnassignedTarget(savedTarget.id) : savedTarget;
      return teamFormation ? { ...target, teamFormation } : target;
    }
    if (method === 'updateUnassignedTargetCard') {
      const target = store.updateUnassignedTargetCard(args[0]);
      const teamFormation = target.cardId ? proposeProjectTeam(store, target.goal, target.id) : null;
      const updated = teamFormation ? store.getUnassignedTarget(target.id) : target;
      return teamFormation ? { ...updated, teamFormation } : updated;
    }
    if (method === 'listCardLinks') return { links: store.listCardLinks(args[0]) };
    if (method === 'listMetricHistory') return store.listMetricHistory(args[0], args[1]);
    if (method === 'addCardLink') return store.addCardLink(args[0].cardId, args[0].relatedCardId);
    if (method === 'removeCardLink') return store.removeCardLink(args[0].cardId, args[0].relatedCardId);
    if (method === 'deleteAgent') {
      return store.deleteAgent(args[0]);
    }
    return store[method](...args);
  }

  return {
    call: (method, args) => call(method, args),
    callFromSameOriginPreview: (method, args) => call(method, args, sameOriginPreviewInvocation),
    close: async () => {
      douyinSchedulerClosed = true;
      stopDouyinScheduler();
      if (douyinSchedulerInFlight) await douyinSchedulerInFlight;
      await previewExecutor?.dispose();
      await Promise.allSettled([archiveSummaryRunner?.close(), localTextExecution?.close(), douyinObservation?.close()]);
      store.close();
    }, databasePath: store.databasePath,
  };
}

function requestIdForDouyinDraft(draftId) {
  const hex = createHash('sha256').update(`douyin-draft-handoff:${draftId}`, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function millisecondsUntilNextShanghaiDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const local = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const tomorrow = new Date(Date.parse(`${local.year}-${local.month}-${local.day}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  return Math.max(1000, Date.parse(`${tomorrow}T00:00:00+08:00`) - now.getTime() + 1000);
}

export function previewApiMiddleware(api) {
  return async (req, res, next) => {
    if (!req.url?.startsWith('/__preview-api/')) return next();
    const host = req.headers.host ?? '';
    if (!['127.0.0.1', 'localhost'].includes(host.split(':')[0]) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      res.writeHead(403).end('loopback-only');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end('method-not-allowed');
      return;
    }
    try {
      const origin = new URL(req.headers.origin ?? '');
      if (origin.protocol !== 'http:' || origin.host !== host || !['127.0.0.1', 'localhost'].includes(origin.hostname)) throw new Error('origin');
    } catch {
      res.writeHead(403).end('same-origin-required');
      return;
    }
    if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      res.writeHead(415).end('json-required');
      return;
    }
    try {
      const method = req.url.slice('/__preview-api/'.length).split('?')[0];
      if (!/^[A-Za-z]+$/.test(method)) throw new Error('preview-api-method-not-allowed');
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024 * 1024) throw new Error('request-too-large');
      }
      const args = JSON.parse(body);
      const value = await api.callFromSameOriginPreview(method, args);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ value }));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  };
}
