import { randomUUID } from 'node:crypto';
import { taskArchiveAvailable, taskIsHidden } from './task-archive.mjs';
import { deserialize, serialize } from 'node:v8';
import { LIVE_UPDATE_PROTOCOL, LIVE_UPDATE_QUEUE_PROTOCOL, LIVE_UPDATE_ROTATION_PROTOCOL } from '../shared/live-update-hold.mjs';
import { updateQueueCheckpoint } from './live-update-queue.mjs';
import { parkedLiveRotationIds } from './live-update-rotation.mjs';
import { workbenchPageEndpoint } from '../shared/workbench-page-endpoints.mjs';
import { invokeDesktopProductAction, formTeamForUnassignedTarget } from './desktop-product.mjs';
import { readUpdateMaintenanceQueueHandoffs } from './update-maintenance.mjs';
import { projectManualDeliveryStatus } from '../shared/active-workflow-step.mjs';

// Some workspace fields are backed by the runtime clock or by services outside SQLite.
const WORKSPACE_RECHECK_MS = 15_000;
const OVERVIEW_SUMMARY_PREVIEW_LENGTH = 400;
const WORKSPACE_READ_ACTIONS = new Set([
  'getWorkspaceOverview', 'getWorkspaceDetail', 'getWorkspaceTaskHistory', 'getTaskHistoryEntry', 'getExecutionPermissionRequest',
  'getOrganizationCatalog', 'getModelTrialState', 'getOverviewResultSummaries', 'getPersonalArchiveCreateReceipt', 'listArchivedTasks', 'readArchivedTask',
  'listGitHubUpgradeReleases', 'getGitHubUpgradeChecklist', 'listOperatingProjects', 'listOperationsAttentionVisibility', 'getCeoGoalReadiness',
  'getArchiveRecoveryState', 'readArchiveRecoveryConflict', 'listArchiveRecoveryEvidence', 'readArchiveRecoveryEvidenceTask', 'previewArchiveBatchRecovery', 'listTaskAttentionRecords', 'getOperatingPreferences', 'getVideoTaskState', 'openVideoTaskArtifact', 'getProjectDouyin', 'getGitHubProjectBinding', 'getGitHubProjectObservations', 'listGitHubProjectHistory', 'listGitHubProjectSources',
]);
const validWorkspaceRevision = (revision) => typeof revision === 'string'
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(revision);

function scopedWorkspaceOptions(value, allowOverviewRevision = false) {
  if (value === undefined || validWorkspaceRevision(value)) return { revision: value, includeCatalog: true, includeModelTrial: true };
  const exclusions = ['includeOrganizationCatalog', 'includeModelTrial'];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-workspace-revision');
  const hasOverviewRevision = Object.hasOwn(value, 'overviewHandoffsRevision');
  const previewSummaries = Object.hasOwn(value, 'previewOverviewResultSummaries');
  if ((!hasOverviewRevision && !previewSummaries && !exclusions.some((key) => Object.hasOwn(value, key)))
    || Reflect.ownKeys(value).some((key) => {
      if (key === 'revision' || key === 'overviewHandoffsRevision' && allowOverviewRevision) return !validWorkspaceRevision(value[key]);
      if (key === 'previewOverviewResultSummaries' && allowOverviewRevision) return value[key] !== true;
      return !exclusions.includes(key) || value[key] !== false;
    })) throw new Error('invalid-workspace-revision');
  return { revision: Object.hasOwn(value, 'revision') ? value.revision : undefined,
    includeCatalog: !Object.hasOwn(value, 'includeOrganizationCatalog'), includeModelTrial: !Object.hasOwn(value, 'includeModelTrial'),
    overviewHandoffsRevision: hasOverviewRevision ? value.overviewHandoffsRevision : undefined, previewSummaries };
}

function hasLongCompletedSummary(task) {
  const { status, result } = task.execution;
  return status === 'completed' && typeof result?.summary === 'string' && result.summary.length > OVERVIEW_SUMMARY_PREVIEW_LENGTH;
}

function previewOverviewSummary(task) {
  if (!hasLongCompletedSummary(task)) return task;
  const summary = task.execution.result.summary.trimStart().slice(0, OVERVIEW_SUMMARY_PREVIEW_LENGTH).replace(/[\uD800-\uDBFF]$/u, '');
  return { ...task, execution: { ...task.execution, result: { summary, summaryTruncated: true } } };
}

function projectManualDeliveries(handoffs, ids) {
  return ids.size ? handoffs.map(handoff => ids.has(handoff.id) ? projectManualDeliveryStatus(handoff) : handoff) : handoffs;
}

function overviewHandoff(handoff) {
  const { id, cardId, agentId, goal, createdAt, snapshot, execution } = handoff;
  const { status, sessionId, sessionKind, requestId, promptIntentAt, startedAt, completedAt, queue, error, slotPark,
    diagnostic, result, modelSelection, telemetry } = execution;
  return {
    id, cardId, agentId, goal, createdAt,
    ...(handoff.githubUpgradeStatus ? { githubUpgradeStatus: handoff.githubUpgradeStatus } : {}),
    ...(snapshot?.archiveRecovery?.operatingVideo === true ? { operatingVideo: true } : {}),
    ...(snapshot?.ceoPlanScope || snapshot?.ceoStaffingScope ? { ceoGoalPlanning: true } : {}),
    snapshot: {
      ...(snapshot?.purpose === 'query' ? {
        purpose: 'query',
        ...(snapshot.queryThread ? { queryThread: { threadId: snapshot.queryThread.threadId, turnNumber: snapshot.queryThread.turnNumber } } : {}),
      } : {}),
      card: snapshot?.card ? { title: snapshot.card.title, projectName: snapshot.card.projectName } : null,
      agent: snapshot?.agent ? { name: snapshot.agent.name } : null,
    },
    execution: {
      status, sessionId, sessionKind, requestId, promptIntentAt, startedAt, completedAt, queue, error,
      slotPark: slotPark ? { status: slotPark.status, updatedAt: slotPark.updatedAt } : null,
      ...(modelSelection ? { hasModelSelection: true } : {}),
      ...(telemetry ? { telemetry: { sessionId: telemetry.sessionId, requestId: telemetry.requestId,
        firstVisibleAt: telemetry.firstVisibleAt, requestStartedAt: telemetry.requestStartedAt } } : {}),
      diagnostic: diagnostic ? { code: diagnostic.code, reasonKind: diagnostic.reasonKind, retry: diagnostic.retry, maxRetries: diagnostic.maxRetries } : null,
      result: result ? { summary: result.summary } : null,
    },
  };
}

function executionConcurrencyValue(input) {
  if (!input || Array.isArray(input) || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
    || Reflect.ownKeys(input).length !== 1 || !Object.hasOwn(input, 'maxConcurrent')) throw new Error('invalid-execution-concurrency');
  const descriptor = Object.getOwnPropertyDescriptor(input, 'maxConcurrent');
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || !Number.isSafeInteger(descriptor.value) || descriptor.value < 1) {
    throw new Error('invalid-execution-concurrency');
  }
  return descriptor.value;
}

export function createWorkbenchRemoteService({ Remote, TypertRemoteService }) {
  const methodInitializers = [];
  class WorkbenchRemoteService extends TypertRemoteService {
    constructor(ctx, store, executor, product, updater = null, runningBuildTime = null, maintenance = null, versionConversation = null) {
      super(ctx, 'workbenchController', { namespace: 'workbench' });
      this.store = store;
      this.executor = executor;
      this.product = product ?? { actions: {}, capabilities: {}, unassignedTargetHandoff: null };
      this.updater = updater;
      this.hostInstanceId = runningBuildTime ? randomUUID() : null;
      this.maintenance = maintenance;
      this.versionConversation = versionConversation;
      this.sharedWorkspace = false;
      this.workspaceRefresh = null;
      this.overviewWorkspaceRefresh = null;
      this.detailWorkspaceRefresh = null;
      this.compactHistory = null;
      this.browserBridgeMethods = new Map([
        ['getWorkspace', () => this.getWorkspaceData({ bridge: true })],
        ['getUpdateState', () => this.getUpdateStateData()],
        ['getReleasePackageEvidence', () => this.getReleasePackageEvidenceData()],
        ['setUpdateChannel', (input) => this.setUpdateChannelData(input)],
        ['checkForUpdates', () => this.checkForUpdatesData()],
        ['importOfflineUpdatePackage', (input) => this.importOfflineUpdatePackageData(input)],
        ['setExecutionConcurrency', (input) => this.setExecutionConcurrencyData(input)],
        ['getCard', (...args) => this.getCardData(...args)],
        ['listCardLinks', (cardId) => ({ links: this.store.listCardLinks(cardId) })],
        ['listMetricHistory', (cardId, metricId) => ({ items: this.store.listMetricHistory(cardId, metricId) })],
        ['addCardLink', (input) => this.store.addCardLink(input.cardId, input.relatedCardId)],
        ['removeCardLink', (input) => this.store.removeCardLink(input.cardId, input.relatedCardId)],
        ['saveCard', (...args) => this.store.saveCard(...args)],
        ['saveMetric', (...args) => this.store.saveMetric(...args)],
        ['createAgent', (...args) => this.store.createAgent(...args)],
        ['updateAgent', (...args) => this.store.updateAgent(...args)],
        ['deleteAgent', (...args) => this.store.deleteAgent(...args)],
        ['deleteCard', (...args) => this.store.deleteCard(...args)],
        ['saveProjectProgress', (...args) => this.store.saveProjectProgress(...args)],
        ['createHandoff', (...args) => this.store.createHandoff(...args)],
        ['saveUnassignedTarget', (...args) => this.saveUnassignedTargetData(...args)],
        ['updateUnassignedTargetCard', (...args) => this.updateUnassignedTargetCardData(...args)],
        ['getHandoff', (handoffId) => this.getHandoffData(handoffId)],
        ['createExecutionPermissionRequest', (...args) => this.store.createExecutionPermissionRequest(...args)],
        ['createReviewRequest', (...args) => this.store.createReviewRequest(...args)],
        ['decideReviewRequest', (...args) => this.store.decideReviewRequest(...args)],
        ['cancelQueuedHandoff', (...args) => this.executor.cancelQueued(...args)],
        ...['getSemanticSearchStatus', 'configureSemanticSearchModel', 'indexSemanticDocuments', 'searchSemanticDocuments', 'cancelSemanticOperation', 'listDshAgentModels', 'getDshAgentModel', 'setDshAgentModel', 'getGoalWorkflow', 'getGoalWorkflowSuggestion', 'updateGoalWorkflow', 'createGoalWorkflowCollectionHandoff',
          'getContextGovernance', 'getSessionGovernanceEvents', 'getSessionGovernanceOverview', 'listSessionHistoryReadGrants', 'issueSessionHistoryReadGrant', 'revokeSessionHistoryReadGrant',
          'scanRequiredArchiveMaintenanceQueue', 'saveContextCheckpoint', 'prepareContextRotation', 'readContextResumePacket', 'getExecutionPlatformPreflight',
          'getTaskDelegationBudget', 'issueTaskDelegationBudget', 'revokeTaskDelegationBudget', 'createUnassignedTargetHandoff', 'createUnassignedTargetAttributionHandoff',
          'getNativeTextAuthorizationPreview', 'issueNativeTextAuthorization', 'getNativeTextAuthorization', 'revokeNativeTextAuthorization',
          'getTaskWorkspaceBinding', 'inspectTaskWorkspaceBinding', 'previewTaskWorkspaceBinding', 'bindTaskWorkspace', 'inspectTaskDeliverables',
          'getCeoManualPatrol', 'runCeoManualPatrol', 'createCeoManualReviewHandoff', 'prepareCeoScheduleIntake', 'createCeoSchedule', 'disableCeoSchedule',
          'configureCeoLifecyclePatrol',
          'createTopicCandidateHandoff',
          'listArchiveMaintenanceProposals', 'getArchiveMaintenanceOwnerView', 'reviewArchiveMaintenanceByOwner', 'prepareArchiveMaintenanceWriteGrant',
          'createArchiveMaintenanceReviewHandoff', 'recordArchiveMaintenanceIndependentReview', 'applyArchiveMaintenanceProposal',
          'reconcileArchiveMaintenanceProposal', 'recoverArchiveMaintenanceProposal', 'attachContextArchiveProposal',
          'listAgentSessionUsages',
          'getArchiveLocation', 'getArchiveOverview', 'createArchiveLocation', 'bindArchiveLocation',
          'listArchiveEntries', 'searchArchiveEntries', 'previewArchiveEntry',
          'previewArchiveConnection', 'syncArchiveCards', 'listCardArchiveLinks', 'listArchiveCardSources', 'saveCardArchiveLink', 'removeCardArchiveLink', 'cardArchivePassages']
          .map((method) => [method, (...args) => {
            const action = this.product.actions?.[method];
            if (typeof action !== 'function') throw new Error('unknown-browser-bridge-method');
            return action(...args);
          }]),
      ]);
      for (const init of methodInitializers) init.call(this);
    }

    assertOwner() {
      if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') throw new Error('owner-required');
    }

    assertPage(hostInstanceId) {
      this.assertOwner();
      if (!this.hostInstanceId) return;
      if (hostInstanceId !== this.hostInstanceId) throw new Error('workbench-host-instance-changed');
      if (this.updater.isClosing()) throw new Error('workbench-host-closing');
    }

    withPage(hostInstanceId, action, canChangeAutomation = false) {
      this.assertPage(hostInstanceId);
      return this.maintenance ? this.maintenance.run(action, canChangeAutomation) : action();
    }

    updateMaintenanceOperation(input) {
      if (!validWorkspaceRevision(input?.operationId) || Reflect.ownKeys(input).length !== 1
        || !Object.hasOwn(input, 'operationId')) throw new Error('workbench-update-maintenance-operation-invalid');
      if (!this.maintenance) throw new Error('workbench-update-maintenance-unavailable');
      return input.operationId;
    }

    async beginUpdateMaintenance(input, hostInstanceId) {
      this.assertPage(hostInstanceId);
      const operationId = this.updateMaintenanceOperation(input);
      this.maintenance.begin(operationId);
      return this.updateMaintenanceStatus();
    }

    async endUpdateMaintenance(input, hostInstanceId) {
      this.assertPage(hostInstanceId);
      const operationId = this.updateMaintenanceOperation(input);
      if (this.maintenance.end(operationId) && parkedLiveRotationIds(this.store, operationId).length === 0) {
        await this.executor.resumeAfterUpdateMaintenance();
      }
      return this.updateMaintenanceStatus();
    }

    async updateQueueCheckpoint(input, hostInstanceId) {
      this.assertPage(hostInstanceId);
      if (!input || Reflect.ownKeys(input).length !== 2 || !Object.hasOwn(input, 'operationId')
        || !Object.hasOwn(input, 'state')) throw new Error('live-update-queue-checkpoint-invalid');
      const result = await updateQueueCheckpoint({ store: this.store, operationId: input.operationId, state: input.state,
        buildTime: (await this.getUpdateStateData()).runningBuildTime, maintenance: this.updateMaintenanceStatus(),
        resolveExecutionRoute: this.product.resolveExecutionRoute,
        resumeParkedRotation: (binding) => this.executor.resumeParkedRotation(binding) });
      if (input.state === 'resume') await this.executor.resumeAfterUpdateMaintenance();
      return result;
    }

    updateMaintenanceStatus() {
      const state = this.maintenance?.status() ?? { active: false, inFlightActions: 0 };
      const queued = this.store?.db?.prepare ? readUpdateMaintenanceQueueHandoffs(this.store.db) : [];
      if (!state.active) return queued.length ? { ...state, queuedHandoffs: queued } : state;
      const execution = this.executor.getUpdateMaintenanceActivity();
      if (queued.length) execution.queuedHandoffs = queued;
      const reworkOperations = this.product?.getPendingRecoveredReworkOperations?.() ?? 0;
      if (reworkOperations) execution.operations += reworkOperations;
      return { ...state, execution };
    }

    readWorkspaceHistory({ bridge, overview, detailCardId, detailHandoffIds, databaseVersion }) {
      const compact = overview || detailCardId !== undefined;
      const cacheable = !bridge && compact && databaseVersion !== undefined && !this.store.db.isTransaction;
      const cached = this.compactHistory;
      if (cacheable && cached?.databaseVersion === databaseVersion) {
        const handoffs = detailCardId === undefined ? [] : this.store.listHandoffs({
          cardId: detailCardId, handoffIds: detailHandoffIds, onInvalidJson: () => {}, includeNativeUsage: false, visibleOnly: true,
        });
        if (databaseVersion === this.workspaceDatabaseVersion()) {
          const history = deserialize(cached.metadata);
          const result = { ...history, handoffs: detailCardId === undefined ? handoffs
            : projectManualDeliveries(this.store.attachNativeModelUsage(handoffs), history.manualDeliveryIds) };
          if (detailCardId !== undefined && handoffs.length >= history.handoffIds.length) return result;
          let overviewHandoffs;
          return {
            ...result,
            get overviewHandoffs() { return overviewHandoffs ??= deserialize(cached.overview); },
            overviewHandoffsRevision: cached.overviewHandoffsRevision,
          };
        }
      }

      const unreadableHandoffs = [];
      const detailIds = detailHandoffIds === undefined ? null : new Set(detailHandoffIds);
      const saved = this.store.listHandoffs({
        onInvalidJson: (handoff) => unreadableHandoffs.push(handoff), includeNativeUsage: !compact, visibleOnly: true,
        compactResults: compact, fullResultCardId: detailCardId, fullResultHandoffIds: detailIds,
      });
      const handoffs = compact
        ? detailCardId === undefined ? [] : this.store.attachNativeModelUsage(saved.filter(
          (handoff) => handoff.cardId === detailCardId && (!detailIds || detailIds.has(handoff.id)),
        ))
        : saved;
      const savedById = new Map(saved.map((handoff) => [handoff.id, handoff]));
      const manualDeliveryIds = new Set();
      const workflowTaskRelations = bridge ? [] : saved.flatMap((handoff) => {
        if (handoff.snapshot?.purpose === 'query') return [];
        try {
          const relation = this.product.goalWorkflow?.get?.(handoff.id);
          const taskRelation = relation?.status === 'child' ? relation.taskRelation : null;
          const parent = savedById.get(relation?.parentHandoffId);
          if (taskRelation?.role === 'executor' && this.store.hasAcceptedManualWorkflowDelivery(handoff)) manualDeliveryIds.add(handoff.id);
          if (!taskRelation || !['executor', 'reviewer'].includes(taskRelation.role) || !parent
            || parent.cardId !== handoff.cardId || typeof taskRelation.stepId !== 'string') return [];
          return [{ handoffId: handoff.id, parentHandoffId: parent.id, stepId: taskRelation.stepId,
            role: taskRelation.role, attempt: taskRelation.attempt, ...(taskRelation.reviewRound ? { reviewRound: taskRelation.reviewRound } : {}) }];
        } catch { return []; }
      });
      const history = {
        handoffIds: saved.map((handoff) => handoff.id),
        unreadableHandoffs,
        manualDeliveryIds,
        workflowTaskRelations,
        pendingDeliveryAcceptances: bridge ? [] : this.product.goalWorkflow?.listPendingDeliveryAcceptances?.(saved) ?? [],
        completedWorkflowHandoffIds: bridge ? [] : this.product.goalWorkflow?.listCompletedWorkflowHandoffIds?.(saved) ?? [],
        completedWorkflowDeliverySummaries: bridge ? [] : this.product.goalWorkflow?.listCompletedDeliverySummaries?.(saved) ?? [],
        activeWorkflowSteps: bridge ? [] : this.product.goalWorkflow?.listActiveWorkflowSteps?.(saved) ?? [],
        ...(overview || (compact && handoffs.length < saved.length) ? { overviewHandoffs: projectManualDeliveries(saved, manualDeliveryIds).map(overviewHandoff) } : {}),
      };
      if (cacheable) {
        // Scoped reads retain compact history only. Authorization and time-dependent fields still read live.
        this.compactHistory = null;
        if (history.overviewHandoffs && databaseVersion === this.workspaceDatabaseVersion()) {
          const { overviewHandoffs, ...metadata } = history;
          try {
            const overviewHandoffsRevision = randomUUID();
            this.compactHistory = { databaseVersion, overviewHandoffsRevision, previewRevision: randomUUID(),
              overview: serialize(overviewHandoffs), metadata: serialize(metadata) };
            history.overviewHandoffsRevision = overviewHandoffsRevision;
          }
          catch (error) {
            // A deeply nested legacy value can be readable but exceed the cache encoder limit.
            if (!(error instanceof RangeError)) throw error;
          }
        }
      }
      return { ...history, handoffs: projectManualDeliveries(handoffs, manualDeliveryIds) };
    }

    readModelTrialState() {
      const modelTrialPreparations = this.store.listModelTrialPreparations();
      return {
        modelTrialPreparations,
        modelTrialTransportDiagnostics: modelTrialPreparations.map((preparation) => this.store.getModelTrialTransportDiagnostic?.(preparation)
          ?? { preparationId: preparation.id, routeStatus: 'unavailable', modelStatus: 'not_checked', credentialStatus: 'not_checked', providerAdapterAttested: false,
            credentialBindingAttested: false, upstreamSingleAttemptVerified: false, paidFallbackDisabled: false,
            amountCeilingSupported: false, trustedCostReceiptSupported: false, sendAvailable: false,
            blockers: ['provider-adapter-identity-unattested', 'model-and-credential-binding-unverified', 'upstream-single-attempt-unverified',
              'paid-fallback-disable-unverified', 'amount-ceiling-unsupported', 'trusted-cost-receipt-unsupported'] }),
        modelTrialAttempts: this.store.listModelTrialAttempts?.() ?? [],
        modelTrialConditionConfirmations: this.store.listModelTrialConditionConfirmations?.() ?? [],
        modelTrialRunAvailable: this.store.hasModelTrialCapability?.() === true,
        modelTrialReconcileAvailable: this.store.hasModelTrialReconciliationCapability?.() === true,
        longTermServiceContractDraftConcurrencyAvailable: true,
        longTermServiceContractDraft: this.store.getLongTermModelContractDraft?.() ?? null,
      };
    }

    getWorkspaceData({ bridge = false, overview = false, detailCardId, detailHandoffIds, databaseVersion, includeCatalog = false, includeModelTrial = true } = {}) {
      const cardLinks = this.store.db.prepare('SELECT card_id AS cardId,related_card_id AS relatedCardId FROM workbench_card_links ORDER BY card_id,related_card_id').all();
      const includeTargetHandoffs = Boolean(this.product.unassignedTargetHandoff);
      const targets = this.store.listUnassignedTargets({ includeHandoffIds: includeTargetHandoffs });
      const unassignedTargets = includeTargetHandoffs ? targets : targets.map((target) => ({
        ...target, handoffId: null, attributionHandoffId: null,
      }));
      const includeTopicHandoffs = Boolean(this.product.topicCandidateHandoff);
      const candidates = this.store.listTopicCandidates({ includeHandoffId: includeTopicHandoffs });
      const topicCandidates = includeTopicHandoffs ? candidates : candidates.map((candidate) => ({ ...candidate, handoffId: null }));
      const reviewOptions = { summary: overview || detailCardId !== undefined, detailCardId, detailHandoffIds };
      // Populate verified summaries before a fresh overview history scan can reuse them.
      const earlyReviews = overview && !bridge && databaseVersion !== undefined && this.compactHistory?.databaseVersion !== databaseVersion
        ? this.store.listReviewRequests(reviewOptions) : null;
      const history = this.readWorkspaceHistory({ bridge, overview, detailCardId, detailHandoffIds, databaseVersion });
      const { handoffs, overviewHandoffsRevision, unreadableHandoffs, pendingDeliveryAcceptances, completedWorkflowHandoffIds,
        completedWorkflowDeliverySummaries, activeWorkflowSteps, workflowTaskRelations, handoffIds } = history;
      const unreadableHandoffIds = new Set(unreadableHandoffs.map(({ handoffId }) => handoffId));
      const visibleTaskIds = new Set([...handoffIds, ...unreadableHandoffIds]);
      const visibleReviews = (reviews) => reviews.filter(item => visibleTaskIds.has(item.handoffId));
      const findHandoff = (handoffId) => (history.overviewHandoffs ?? handoffs).find((handoff) => handoff.id === handoffId) ?? null;
      const ceoManualPatrol = this.product.ceoManualOperations?.getLatest?.(findHandoff) ?? null;
      const ceoManualReviewHandoff = ceoManualPatrol?.analysisHandoffId ? findHandoff(ceoManualPatrol.analysisHandoffId) : null;
      let executionPermissionRequests = this.store.listExecutionPermissionRequests({ summary: overview || detailCardId !== undefined });
      if (detailCardId !== undefined && executionPermissionRequests.length && detailHandoffIds?.length !== 0) {
        const details = this.store.listExecutionPermissionRequests({ cardId: detailCardId, handoffIds: detailHandoffIds });
        const detailsById = new Map(details.map((request) => [request.id, request]));
        executionPermissionRequests = executionPermissionRequests.map((request) => detailsById.get(request.id) ?? request);
      }
      const osActionProposals = this.store.listOsActionProposals().filter(item => visibleTaskIds.has(item.sourceHandoffId)
        && (!item.childHandoffId || visibleTaskIds.has(item.childHandoffId)));
      const cards = this.store.listCards();
      const registeredProjects = new Set(this.store.listRegisteredOperatingProjectCardIds?.());
      const workspace = {
        taskArchiveCapability: !bridge && taskArchiveAvailable(this.store.db),
        cards, ...this.store.getWorkspaceOrganization(includeCatalog),
        handoffs,
        ...(overviewHandoffsRevision ? { overviewHandoffsRevision } : {}),
        ...(detailCardId !== undefined ? { detailCardId } : {}),
        ...(detailHandoffIds !== undefined ? { detailHandoffIds } : {}),
        ...(!bridge ? { todoOverviewCapability: true, taskDetailScopeCapability: true, taskHistoryBodyScopeCapability: true,
          taskHistoryEntryCapability: true, executionPermissionReadCapability: true } : {}),
        unreadableHandoffs,
        agentSessionUsages: overview ? [] : this.store.listAgentSessionUsages(undefined, {
          unreadableHandoffIds, cardId: detailCardId, taskIds: detailHandoffIds,
        }).filter(item => visibleTaskIds.has(item.taskId)),
        unassignedTargets,
        executionSettings: this.store.getExecutionSettings(),
        projectProgress: this.store.listProjectProgress(),
        registeredProjectCardIds: cards.filter(card => registeredProjects.has(card.id)).map(card => card.id),
        // Recheck at the ordinary read point if either SQLite connection wrote during assembly.
        reviewRequests: visibleReviews(earlyReviews && this.workspaceDatabaseVersion() === databaseVersion
          ? earlyReviews : this.store.listReviewRequests(reviewOptions)),
        workflowDecisions: (this.product.goalWorkflowContinuation?.listWorkspaceDecisions?.(unreadableHandoffIds) ?? [])
          .filter(item => visibleTaskIds.has(item.handoffId ?? item.rootHandoffId)),
        ...(!bridge ? { pendingDeliveryAcceptances, completedWorkflowHandoffIds, completedWorkflowDeliverySummaries, activeWorkflowSteps, workflowTaskRelations } : {}),
        executionPermissionRequests: executionPermissionRequests.filter(item => visibleTaskIds.has(item.handoffId)),
        osActionProposals: bridge ? osActionProposals.map(({ proposalId, status }) => ({ proposalId, status })) : osActionProposals, cardLinks,
        nativeTextAuthorizations: this.store.listNativeTextAuthorizations(handoffIds,
          overview ? [] : detailHandoffIds !== undefined ? handoffs.map(handoff => handoff.id) : undefined),
        nativeTextExecutionReadiness: this.executor.nativeExecutionReadiness?.() ?? { ready: false },
        ...(this.sharedWorkspace ? { sharedWorkspace: true } : {}),
        ...this.product.capabilities,
        runtimeDiagnostics: this.product.getRuntimeDiagnostics?.() ?? null,
        ...(bridge ? { localTextExecutionCapability: false, douyinObservationCapability: false, referenceSuggestionsCapability: false, agentAssistantCapability: false } : {}),
        topicCandidates,
        ...(includeModelTrial ? this.readModelTrialState() : {}),
        ceoManualPatrol,
        ...(!bridge && !overview && detailCardId === undefined
          ? { ceoControlledPatrol: this.product.listCeoControlledPatrolState?.() ?? { grants: [], occurrences: [] } } : {}),
        ceoScheduleAdapter: this.product.ceoScheduleAdapter?.getState?.() ?? { status: 'unavailable', enabled: false },
        ceoScheduleIntake: this.product.getCeoScheduleIntakeState?.() ?? { prepared: false, registered: false, sessionId: null },
        ceoManualReviewHandoff,
        syntheticArchiveDrill: this.store.getSyntheticArchiveDrill(), syntheticRead: this.store.getSyntheticReadMetadata(),
        syntheticOfflineTrial: this.store.getSyntheticOfflineTrial(), publicTopicSearchAvailable: this.store.hasPublicTopicSearchCapability?.() === true,
      };
      // Keep cached summaries lazy until readWorkspace decides whether the client already has them.
      const summaries = Object.getOwnPropertyDescriptor(history, 'overviewHandoffs');
      if (summaries) Object.defineProperty(workspace, 'overviewHandoffs', summaries);
      return workspace;
    }

    workspaceDatabaseVersion() {
      const db = this.store.db;
      // data_version changes for other connections. total_changes covers this connection.
      const { changes } = db.prepare('SELECT total_changes() AS changes').get();
      const { data_version: dataVersion } = db.prepare('PRAGMA data_version').get();
      return `${changes}:${dataVersion}`;
    }

    readWorkspace(previousRevision = null, overview = false, detailCardId, detailHandoffIds, includeCatalog = true, includeModelTrial = true, knownOverviewRevision, previewSummaries = false) {
      const databaseVersion = this.store.db.isTransaction ? undefined : this.workspaceDatabaseVersion();
      const now = Date.now();
      const cacheKey = detailCardId !== undefined ? 'detailWorkspaceRefresh' : overview ? 'overviewWorkspaceRefresh' : 'workspaceRefresh';
      const cached = this[cacheKey];
      const executionQueueWait = this.executor.getExecutionQueueWait?.() ?? null;
      const historyScope = detailHandoffIds === undefined ? null : JSON.stringify(detailHandoffIds);
      const fresh = databaseVersion !== undefined && cached?.databaseVersion === databaseVersion && cached.detailCardId === detailCardId
        && cached.historyScope === historyScope && cached.includeCatalog === includeCatalog && cached.includeModelTrial === includeModelTrial
        && cached.previewSummaries === previewSummaries && cached.executionQueueWait === executionQueueWait
        && now >= cached.observedAt && now < cached.recheckAt;
      if (fresh && cached.revision === previousRevision) return { unchanged: true };

      const workspace = this.getWorkspaceData({ overview, detailCardId, detailHandoffIds, databaseVersion, includeCatalog, includeModelTrial });
      let authorizationExpiresAt = Infinity;
      for (const authorization of workspace.nativeTextAuthorizations) {
        if (!authorization.revokedAt && authorization.expiresAt > now) authorizationExpiresAt = Math.min(authorizationExpiresAt, authorization.expiresAt);
      }
      for (const request of workspace.executionPermissionRequests) {
        if (request.grant?.expiresAt > now) authorizationExpiresAt = Math.min(authorizationExpiresAt, request.grant.expiresAt);
      }
      const remainingMs = workspace.syntheticRead?.grant?.remainingMs;
      if (Number.isFinite(remainingMs) && remainingMs > 0) authorizationExpiresAt = Math.min(authorizationExpiresAt, now + remainingMs);
      const recheckAt = Math.min(now + WORKSPACE_RECHECK_MS, authorizationExpiresAt);
      const revision = fresh ? cached.revision : randomUUID();
      if (databaseVersion !== undefined) {
        this[cacheKey] = { databaseVersion, revision, detailCardId, historyScope, includeCatalog, includeModelTrial, previewSummaries, executionQueueWait,
          observedAt: now, recheckAt: Math.min(recheckAt, fresh ? cached.recheckAt : Infinity) };
      }
      if (workspace.overviewHandoffsRevision) {
        // Only the summary array is reusable. Details, authorization and other live fields still come from this read.
        if (databaseVersion !== this.workspaceDatabaseVersion()) delete workspace.overviewHandoffsRevision;
        else {
          if (previewSummaries) workspace.overviewHandoffsRevision = this.compactHistory.previewRevision;
          if ((overview || detailHandoffIds !== undefined) && workspace.overviewHandoffsRevision === knownOverviewRevision) {
            delete workspace.overviewHandoffs;
            workspace.overviewHandoffsReused = true;
          }
        }
      }
      const response = { ...workspace, executionQueueWait, workspaceRevision: revision,
        workspaceAuthorizationExpiresAt: Number.isFinite(authorizationExpiresAt) ? authorizationExpiresAt : null };
      if (previewSummaries && response.overviewHandoffsRevision && response.overviewHandoffs) {
        response.overviewHandoffs = response.overviewHandoffs.map(previewOverviewSummary);
      }
      return response;
    }

    async getWorkspace(hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.readWorkspace());
    }

    async getWorkspaceRefresh(input, hostInstanceId) {
      return this.withPage(hostInstanceId, async () => {
        if (!validWorkspaceRevision(input?.revision)) {
          throw new Error('invalid-workspace-revision');
        }
        return this.readWorkspace(input.revision);
      });
    }

    async getUpdateState() {
      this.assertOwner();
      return { ...this.getUpdateStateData(), hostInstanceId: this.hostInstanceId, hostPid: process.pid,
        liveUpdateProtocol: LIVE_UPDATE_PROTOCOL, liveUpdateQueueProtocol: LIVE_UPDATE_QUEUE_PROTOCOL,
        liveUpdateRotationProtocol: LIVE_UPDATE_ROTATION_PROTOCOL, maintenance: this.updateMaintenanceStatus() };
    }

    getUpdateStateData() {
      if (!this.updater) throw new Error('update-service-unavailable');
      return this.updater.getState();
    }

    async getReleasePackageEvidence() {
      this.assertOwner();
      return this.getReleasePackageEvidenceData();
    }

    getReleasePackageEvidenceData() {
      if (!this.updater?.getPackageEvidence) throw new Error('update-evidence-unavailable');
      return this.updater.getPackageEvidence();
    }

    async setUpdateChannel(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.setUpdateChannelData(input));
    }

    setUpdateChannelData(input) {
      if (!input || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== 1
        || !Object.hasOwn(input, 'channel') || !['stable', 'test'].includes(input.channel)) throw new Error('update-channel-invalid');
      if (!this.updater) throw new Error('update-service-unavailable');
      return this.updater.setChannel(input.channel);
    }

    async checkForUpdateMetadata(hostInstanceId) {
      return this.withPage(hostInstanceId, () => {
        if (!this.updater) throw new Error('update-service-unavailable');
        return this.updater.checkIfDue();
      });
    }

    async refreshUpdateMetadata(hostInstanceId) {
      return this.withPage(hostInstanceId, () => {
        if (!this.updater) throw new Error('update-service-unavailable');
        return this.updater.refreshMetadata();
      });
    }

    async checkForUpdates(hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.checkForUpdatesData());
    }

    checkForUpdatesData() {
      if (!this.updater) throw new Error('update-service-unavailable');
      return this.updater.checkNow();
    }

    async verifyImportedUpdatePackage(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => {
        if (!input || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== 1
          || !Object.hasOwn(input, 'expectedArchiveDigest') || typeof input.expectedArchiveDigest !== 'string'
          || !/^sha256:[a-f0-9]{64}$/.test(input.expectedArchiveDigest)) {
          throw new Error('update-offline-stage-changed');
        }
        if (!this.updater) throw new Error('update-service-unavailable');
        return this.updater.verifyImportedPackage(input.expectedArchiveDigest);
      });
    }

    async importOfflineUpdatePackage(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.importOfflineUpdatePackageData(input));
    }

    importOfflineUpdatePackageData(input) {
      if (!input || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== 2
        || !Object.hasOwn(input, 'fileName') || !Object.hasOwn(input, 'bytesBase64')
        || typeof input.fileName !== 'string' || !/^[A-Za-z0-9._-]{1,180}\.zip$/i.test(input.fileName)
        || typeof input.bytesBase64 !== 'string') throw new Error('update-offline-file-invalid');
      if (!this.updater) throw new Error('update-service-unavailable');
      return this.updater.importOfflinePackage(input);
    }

    async invokeBrowserBridge(method, args) {
      if (typeof method !== 'string' || !this.browserBridgeMethods.has(method) || !Array.isArray(args)) throw new Error('unknown-browser-bridge-method');
      if (!this.maintenance || ['getUpdateState', 'getReleasePackageEvidence'].includes(method)) {
        return this.callBrowserBridge(method, args);
      }
      return this.maintenance.run(() => this.callBrowserBridge(method, args),
        ['createCeoSchedule', 'configureCeoLifecyclePatrol'].includes(method));
    }

    callBrowserBridge(method, args) {
      if (['getNativeTextAuthorizationPreview', 'issueNativeTextAuthorization'].includes(method)
        && args.length === 1 && args[0]?.forContinuation === true) throw new Error('continuation-native-authorization-owner-only');
      if (this.product.invokeOwnerAction && ['listArchiveMaintenanceProposals', 'getArchiveMaintenanceOwnerView', 'reviewArchiveMaintenanceByOwner', 'prepareArchiveMaintenanceWriteGrant',
        'createArchiveMaintenanceReviewHandoff', 'recordArchiveMaintenanceIndependentReview', 'applyArchiveMaintenanceProposal',
        'reconcileArchiveMaintenanceProposal', 'recoverArchiveMaintenanceProposal', 'attachContextArchiveProposal',
        'getSessionGovernanceOverview', 'listSessionHistoryReadGrants', 'issueSessionHistoryReadGrant', 'revokeSessionHistoryReadGrant', 'scanRequiredArchiveMaintenanceQueue',
        'getTaskDelegationBudget', 'issueTaskDelegationBudget', 'revokeTaskDelegationBudget', 'prepareCeoScheduleIntake',
        'getNativeTextAuthorizationPreview', 'issueNativeTextAuthorization', 'getNativeTextAuthorization', 'revokeNativeTextAuthorization',
        'createCeoSchedule', 'disableCeoSchedule', 'configureCeoLifecyclePatrol', 'getSemanticSearchStatus', 'configureSemanticSearchModel', 'indexSemanticDocuments', 'searchSemanticDocuments', 'cancelSemanticOperation',
        'getTaskWorkspaceBinding', 'inspectTaskWorkspaceBinding', 'previewTaskWorkspaceBinding', 'bindTaskWorkspace', 'inspectTaskDeliverables',
        'cardArchivePassages', 'previewArchiveConnection', 'syncArchiveCards'].includes(method)) {
        return this.product.invokeOwnerAction(method, args);
      }
      return this.browserBridgeMethods.get(method)(...args);
    }

    async invokeProductAction(input, hostInstanceId) {
      return this.withPage(hostInstanceId, async () => {
        if (input?.method === 'createVersionQueryConversation') {
          if (!this.versionConversation) throw new Error('version-conversation-runtime-unavailable');
          if (!Array.isArray(input.args)
            || (input.args.length !== 0 && !(input.args.length === 1 && ['archive', 'workspace'].includes(input.args[0])))) {
            throw new Error('invalid-version-conversation-request');
          }
          return { value: await this.versionConversation.create(input.args[0]) };
        }
        if (input?.method === 'enableVersionQueryConversation') {
          if (!this.versionConversation) throw new Error('version-conversation-runtime-unavailable');
          if (!Array.isArray(input.args) || input.args.length !== 1 || typeof input.args[0] !== 'string') {
            throw new Error('invalid-version-conversation-request');
          }
          return { value: this.versionConversation.enable(input.args[0]) };
        }
        if (input.method === 'getWorkspaceOverview') {
          if (!Array.isArray(input.args) || input.args.length > 1) {
            throw new Error('invalid-workspace-revision');
          }
          const { revision, includeCatalog, includeModelTrial, overviewHandoffsRevision, previewSummaries } = scopedWorkspaceOptions(input.args[0], true);
          return { value: this.readWorkspace(revision, true, undefined, undefined, includeCatalog, includeModelTrial, overviewHandoffsRevision, previewSummaries) };
        }
        if (input.method === 'getOverviewResultSummaries') {
          const revision = input.args?.[0];
          if (!Array.isArray(input.args) || input.args.length !== 1 || !validWorkspaceRevision(revision)) throw new Error('invalid-workspace-revision');
          const cached = this.compactHistory;
          if (cached?.previewRevision !== revision || cached.databaseVersion !== this.workspaceDatabaseVersion()) {
            return { value: { stale: true } };
          }
          const summaries = deserialize(cached.overview).filter(hasLongCompletedSummary)
            .map((task) => [task.id, task.execution.result.summary]);
          if (cached.databaseVersion !== this.workspaceDatabaseVersion()) return { value: { stale: true } };
          return { value: { revision, summaries } };
        }
        if (input.method === 'getOrganizationCatalog') {
          if (!Array.isArray(input.args) || input.args.length !== 0) throw new Error('invalid-organization-catalog-read');
          return { value: this.store.getOrganizationCatalog({ includeSkillDetails: true }) };
        }
        if (input.method === 'getModelTrialState') {
          if (!Array.isArray(input.args) || input.args.length !== 0) throw new Error('invalid-model-trial-state-read');
          return { value: this.readModelTrialState() };
        }
        if (input.method === 'getWorkspaceDetail') {
          if (!Array.isArray(input.args) || input.args.length < 1 || input.args.length > 2) throw new Error('invalid-workspace-revision');
          const [cardId, options] = input.args;
          const { revision, includeCatalog, includeModelTrial } = scopedWorkspaceOptions(options);
          if (cardId !== null && (typeof cardId !== 'string' || !cardId.trim() || cardId.length > 80)) throw new Error('invalid-card-id');
          return { value: this.readWorkspace(revision, false, cardId, undefined, includeCatalog, includeModelTrial) };
        }
        if (input.method === 'getWorkspaceTaskHistory') {
          if (!Array.isArray(input.args) || input.args.length < 2 || input.args.length > 3) throw new Error('invalid-workspace-revision');
          const [cardId, handoffIds, options] = input.args;
          const { revision, includeCatalog, includeModelTrial, overviewHandoffsRevision, previewSummaries } = scopedWorkspaceOptions(options, true);
          if (cardId !== null && (typeof cardId !== 'string' || !cardId.trim() || cardId.length > 80)) throw new Error('invalid-card-id');
          if (!Array.isArray(handoffIds) || handoffIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 120)) {
            throw new Error('invalid-handoff-ids');
          }
          return { value: this.readWorkspace(revision, false, cardId, [...new Set(handoffIds)].sort(), includeCatalog, includeModelTrial, overviewHandoffsRevision, previewSummaries) };
        }
        if (input.method === 'getTaskHistoryEntry') {
          const handoffId = input.args?.[0];
          if (!Array.isArray(input.args) || input.args.length !== 1 || typeof handoffId !== 'string'
            || !handoffId.trim() || handoffId.length > 120) throw new Error('invalid-task-history-entry');
          const handoff = this.getHandoffData(handoffId, { includeSessionUsage: true });
          return { value: { handoff, reviewRequests: this.store.listReviewRequests({ handoffIds: [handoff.id] }),
            executionPermissionRequests: this.store.listExecutionPermissionRequests({ handoffId: handoff.id }),
            nativeTextAuthorization: this.store.getNativeTextAuthorization(handoff.id) } };
        }
        if (input.method === 'getExecutionPermissionRequest') {
          if (!Array.isArray(input.args) || input.args.length !== 2
            || input.args.some((id) => typeof id !== 'string' || !id.trim() || id.length > 120)) {
            throw new Error('invalid-execution-permission-read');
          }
          if (taskIsHidden(this.store.db, 'handoff', input.args[0])) throw new Error('task-lifecycle-hidden');
          return { value: this.store.getExecutionPermissionRequest(...input.args) };
        }
        const value = await (this.product.invokeOwnerAction ? this.product.invokeOwnerAction(input.method, input.args) : invokeDesktopProductAction(this.product.actions, input));
        return { value: value === undefined ? null : value };
      }, !WORKSPACE_READ_ACTIONS.has(input?.method));
    }

    async saveProjectProgress(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.saveProjectProgress(input)); }
    async exploreTopic(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.exploreTopic(input)); }
    async searchPublicTopicOnce(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.searchPublicTopicOnce(input)); }
    async prepareModelTrial(input, hostInstanceId) {
      return this.withPage(hostInstanceId, async () => {
        const preparation = this.store.prepareModelTrial(input);
        const capability = this.store.modelTrialCapability;
        return typeof capability?.prepareModelTrial === 'function'
          ? capability.prepareModelTrial(preparation)
          : preparation;
      });
    }
    async saveLongTermModelContractDraft(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.saveLongTermModelContractDraft(input)); }
    async confirmModelTrialConditions(input, hostInstanceId) {
      return this.withPage(hostInstanceId, async () => {
        if (!input || typeof input !== 'object' || Array.isArray(input)
          || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
          || Reflect.ownKeys(input).length !== 2 || !Object.hasOwn(input, 'preparationId') || !Object.hasOwn(input, 'expectedContractContentDigest')) {
          throw new Error('invalid-model-trial-condition-confirmation');
        }
        return this.store.confirmModelTrialConditions(input);
      });
    }
    async revokeModelTrialConditionConfirmation(input, hostInstanceId) {
      return this.withPage(hostInstanceId, async () => {
        if (!input || typeof input !== 'object' || Array.isArray(input)
          || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
          || Reflect.ownKeys(input).length !== 1 || !Object.hasOwn(input, 'confirmationId')) {
          throw new Error('invalid-model-trial-condition-revocation');
        }
        return this.store.revokeModelTrialConditionConfirmation(input);
      });
    }
    async runPreparedModelTrialOnce(input, hostInstanceId) {
      return this.withPage(hostInstanceId, async () => {
        if (!input || typeof input !== 'object' || Array.isArray(input)
          || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
          || Reflect.ownKeys(input).length !== 1 || Reflect.ownKeys(input)[0] !== 'preparationId') throw new Error('invalid-model-trial-run-request');
        const descriptor = Object.getOwnPropertyDescriptor(input, 'preparationId');
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-model-trial-run-request');
        const receipt = await this.store.runPreparedModelTrialOnce(descriptor.value);
        return { preparationId: receipt.preparationId, status: receipt.status };
      });
    }
    async reconcileModelTrialAttempt(input, hostInstanceId) {
      return this.withPage(hostInstanceId, async () => {
        if (!input || typeof input !== 'object' || Array.isArray(input)
          || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
          || Reflect.ownKeys(input).length !== 1 || Reflect.ownKeys(input)[0] !== 'preparationId') throw new Error('invalid-model-trial-reconcile-request');
        const descriptor = Object.getOwnPropertyDescriptor(input, 'preparationId');
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-model-trial-reconcile-request');
        const receipt = await this.store.reconcileModelTrialAttempt(descriptor.value);
        return { preparationId: receipt.preparationId, status: receipt.status };
      });
    }
    async runSyntheticOfflineTrial(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.runSyntheticOfflineTrial(input)); }
    async startSyntheticArchiveDrill(hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.startSyntheticArchiveDrill()); }
    async reviewSyntheticArchiveDrill(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.reviewSyntheticArchiveDrill(input)); }
    async confirmSyntheticArchiveDrill(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.confirmSyntheticArchiveDrill(input)); }
    async rollbackSyntheticArchiveDrill(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.rollbackSyntheticArchiveDrill(input)); }
    async issueSyntheticReadGrant(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.issueSyntheticReadGrant(input)); }
    async readSyntheticResource(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.readSyntheticResource(input)); }
    async revokeSyntheticReadGrant(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.revokeSyntheticReadGrant(input)); }
    async createExecutionPermissionRequest(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.createExecutionPermissionRequest(input)); }
    async createReviewRequest(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.createReviewRequest(input)); }
    async decideReviewRequest(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.decideReviewRequest(input)); }
    async submitIndependentReview(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.submitIndependentReview(input)); }

    async getCard(cardId, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.getCardData(cardId));
    }

    getCardData(cardId) {
      const card = this.store.getCard(cardId);
      if (!card) throw new Error('card-not-found');
      return card;
    }

    async listCardLinks(cardId, hostInstanceId) { return this.withPage(hostInstanceId, () => ({ links: this.store.listCardLinks(cardId) })); }
    async listMetricHistory(cardId, metricId, hostInstanceId) { return this.withPage(hostInstanceId, () => ({ items: this.store.listMetricHistory(cardId, metricId) })); }
    async addCardLink(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.addCardLink(input.cardId, input.relatedCardId)); }
    async removeCardLink(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.removeCardLink(input.cardId, input.relatedCardId)); }

    async saveCard(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.saveCard(input)); }
    async saveMetric(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.saveMetric(input)); }
    async createAgent(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.createAgent(input)); }
    async updateAgent(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.updateAgent(input)); }
    async createPosition(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.createPosition(input)); }
    async updatePosition(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.updatePosition(input)); }
    async createSkill(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.createSkill(input)); }
    async updateSkill(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.updateSkill(input)); }
    async createHandoff(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.createHandoff(input)); }
    async createQueryFollowup(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.store.createQueryFollowup(input)); }
    async setExecutionConcurrency(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.setExecutionConcurrencyData(input));
    }
    setExecutionConcurrencyData(input) { return this.executor.setExecutionConcurrency(executionConcurrencyValue(input)); }
    async saveUnassignedTargetData(input) {
      if (this.store.unassignedTargetAttributionCapability?.syntheticOnly === true
        || typeof this.product.targetAttributionIntake?.ensurePendingAttribution !== 'function') {
        const target = await this.store.saveUnassignedTargetWithAttribution(input);
        return formTeamForUnassignedTarget(this.store, target);
      }
      const target = this.store.saveUnassignedTarget(input);
      const revision = this.store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id)?.revision;
      if (!Number.isInteger(revision)) throw new Error('unassigned-target-revision-unavailable');
      const attribution = this.product.targetAttributionIntake.ensurePendingAttribution({ targetId: target.id, expectedRevision: revision });
      return { ...target, attributionHandoffId: attribution.handoffId ?? null,
        attributionHandoffStatus: attribution.handoffStatus ?? attribution.status };
    }
    async saveUnassignedTarget(input, hostInstanceId) { return this.withPage(hostInstanceId, () => this.saveUnassignedTargetData(input)); }
    async updateUnassignedTargetCard(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.updateUnassignedTargetCardData(input));
    }
    async updateUnassignedTargetCardData(input) {
      const target = this.store.updateUnassignedTargetCard(input);
      return target.cardId ? formTeamForUnassignedTarget(this.store, target) : target;
    }
    async executeHandoff(handoffId, hostInstanceId) { return this.withPage(hostInstanceId, () => this.executor.start(handoffId), true); }
    async cancelQueuedHandoff(handoffId, hostInstanceId) { return this.withPage(hostInstanceId, () => this.executor.cancelQueued(handoffId)); }
    async refreshHandoff(handoffId, hostInstanceId) { return this.withPage(hostInstanceId, () => this.executor.refresh(handoffId)); }

    async getHandoff(handoffId, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.getHandoffData(handoffId, { includeSessionUsage: true }));
    }

    async getGenericArchiveState(hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.product.invokeOwnerAction('getGenericArchiveState', []), true);
    }
    async previewGenericArchiveFile(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.product.invokeOwnerAction('previewGenericArchiveFile', [input]));
    }
    async saveGenericArchivePreference(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.product.invokeOwnerAction('saveGenericArchivePreference', [input]), true);
    }
    async recordGenericArchiveUsage(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.product.invokeOwnerAction('recordGenericArchiveUsage', [input]), true);
    }
    async createPersonalArchive(input, hostInstanceId) {
      return this.withPage(hostInstanceId, () => this.product.invokeOwnerAction('createPersonalArchive', [input]), true);
    }

    getHandoffData(handoffId, options) {
      if (taskIsHidden(this.store.db, 'handoff', handoffId)) throw new Error('task-lifecycle-hidden');
      const handoff = this.store.getHandoff(handoffId, options);
      if (!handoff) throw new Error('handoff-not-found');
      return this.store.hasAcceptedManualWorkflowDelivery(handoff) ? projectManualDeliveryStatus(handoff) : handoff;
    }
  }

  for (const method of ['getWorkspace', 'getWorkspaceRefresh', 'invokeProductAction', 'saveProjectProgress', 'exploreTopic', 'searchPublicTopicOnce', 'prepareModelTrial', 'saveLongTermModelContractDraft', 'confirmModelTrialConditions', 'revokeModelTrialConditionConfirmation', 'runPreparedModelTrialOnce', 'reconcileModelTrialAttempt', 'runSyntheticOfflineTrial', 'startSyntheticArchiveDrill', 'reviewSyntheticArchiveDrill', 'confirmSyntheticArchiveDrill', 'rollbackSyntheticArchiveDrill', 'issueSyntheticReadGrant', 'readSyntheticResource', 'revokeSyntheticReadGrant', 'createExecutionPermissionRequest', 'createReviewRequest', 'decideReviewRequest', 'submitIndependentReview', 'getCard', 'listCardLinks', 'listMetricHistory', 'addCardLink', 'removeCardLink', 'saveCard', 'saveMetric', 'createAgent', 'updateAgent', 'createPosition', 'updatePosition', 'createSkill', 'updateSkill', 'createHandoff', 'createQueryFollowup', 'setExecutionConcurrency', 'saveUnassignedTarget', 'updateUnassignedTargetCard', 'executeHandoff', 'cancelQueuedHandoff', 'refreshHandoff', 'getHandoff', 'getGenericArchiveState', 'previewGenericArchiveFile', 'saveGenericArchivePreference', 'recordGenericArchiveUsage', 'createPersonalArchive', 'getUpdateState', 'getReleasePackageEvidence', 'setUpdateChannel', 'checkForUpdateMetadata', 'refreshUpdateMetadata', 'checkForUpdates', 'verifyImportedUpdatePackage', 'importOfflineUpdatePackage', 'beginUpdateMaintenance', 'endUpdateMaintenance', 'updateQueueCheckpoint']) {
    Remote(workbenchPageEndpoint(method))(WorkbenchRemoteService.prototype[method], {
      kind: 'method', name: method, static: false, private: false,
      addInitializer(initializer) { methodInitializers.push(initializer); },
    });
  }
  return WorkbenchRemoteService;
}
