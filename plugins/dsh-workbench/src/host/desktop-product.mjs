import { createStaffingTemplateProposals } from './staffing-template-proposals.mjs';
import { createRecoveredReviewReworkState, createRecoveredReviewRework, createRecoveredReviewReworkApproval, createRecoveredReviewReworkReservation, createRecoveredReviewReworkActivationPreview, createRecoveredReviewReworkActivation, createRecoveredReviewReworkRevocation } from './recovered-review-rework.mjs';
import { createAgentTemplateService } from './agent-template-service.mjs';
import { createVideoTaskWorkspace } from './video-task-workspace.mjs';
import { createArchiveRecoveryWorkspace } from './archive-recovery-workspace.mjs';
import { createGitHubProjectObservations } from './github-project-observations.mjs';
import { createGitHubCliTrafficCredential } from './github-cli-traffic-credential.mjs';
import { captureOperatingTaskScope, createOperationsWorkspaceActions, effectiveOperatingCapabilityVersion, getGitHubTaskEvidence, operatingSourceBlocker, operatingTaskMemberAllowed, registerOperatingProjectForCard, rollBackUnverifiedGitHubVersion, validOperatingProjectScope } from './operations-workspace.mjs';
import { createGitHubUpgradeActions } from './github-upgrade.mjs';
import { createGoalWorkflowService } from './goal-workflow.mjs';
import { createWorkflowFileDeliveryInspector } from './workflow-file-delivery.mjs';
import { createGoalWorkflowContinuation } from './goal-workflow-continuation.mjs';
import { createWorkflowDeliverySnapshots } from './workflow-delivery-snapshot.mjs';
import { createGoalWorkflowChangeDriver } from './goal-workflow-change-driver.mjs';
import { createContextGovernanceService } from './context-governance.mjs';
import { changeTaskArchive, listArchivedTasks, readArchivedTask, taskArchiveAvailable, taskIsHidden } from './task-archive.mjs';
import { createUnassignedTargetHandoffService } from './unassigned-target-handoff.mjs';
import { createCeoGoalPlanning } from './ceo-goal-planning.mjs';
import { createCeoProjectWorkspace } from './ceo-project-workspace.mjs';
import { createTaskAttentionClosureService } from './task-attention-closures.mjs';
import { createTargetAttributionIntake } from './target-attribution-intake.mjs';
import { ensureCompanyRoles } from './preview-company-roles.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { projectProgressFact } from '../shared/project-progress.mjs';
import { proposeProjectTeam } from '../shared/software-team.mjs';
import { createDesktopProductExtensions } from './desktop-product-extensions.mjs';
import { createGoalWorkflowTools } from './goal-workflow-tools.mjs';
import { createCeoManualOperationsService } from './ceo-manual-operations.mjs';
import { createTopicCandidateHandoffService } from './topic-candidate-handoff.mjs';
import { createPublicTopicSearchAuthorizationService } from './public-topic-search-authorization.mjs';
import { createAgentDiscoveryProposals } from './agent-discovery-proposals.mjs';
import { createCeoScheduleAdapter } from './ceo-schedule-adapter.mjs';
import { createCeoScheduleIntake } from './ceo-schedule-intake.mjs';
import { createCeoLifecyclePatrol } from './ceo-lifecycle-patrol.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createArchiveWorkspace } from './archive-workspace.mjs';
import { createArchiveHealth } from './archive-health.mjs';
import { scanArchiveHealth } from './archive-health-scan.mjs';
import { createArchiveBatch } from './archive-batch.mjs';
import { createArchiveMaintenanceService } from './archive-maintenance.mjs';
import { createArchiveInboxService } from './archive-inbox.mjs';
import { createNativeArchiveMaintenanceWriter } from './native-archive-writer.mjs';
import { createCooperativeArchiveMaintenanceWriter } from './cooperative-archive-writer.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createExecutionPlatformPreflightService } from './execution-platform-preflight.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_ARCHIVE_CARD_ID } from '../shared/default-organization.mjs';
import { createArchiveGovernanceTools } from './archive-governance-tools.mjs';
import { createTaskDelegationBudgetService } from './task-delegation-budget.mjs';
import { createTaskScopedAccess } from './task-scoped-access.mjs';
import { createTaskMemoryService } from './task-memory.mjs';
import { createTaskMemoryTools } from './task-memory-tools.mjs';
import { createTaskContinuationService } from './task-continuation.mjs';
import { createArchiveMaintenanceDispatchService } from './archive-maintenance-dispatch.mjs';
import { createCeoControlledPatrolService } from './ceo-controlled-patrol.mjs';
import { createCeoControlledTools } from './ceo-controlled-tools.mjs';
import { createManagedSessionChoiceService } from './managed-session-choice.mjs';
import { createManagedSessionChoiceTools } from './managed-session-choice-tools.mjs';
import { createNativeUndispatchedRetry, createUndispatchedTerminalVerifier } from './native-undispatched-retry.mjs';
import { createAssignedTaskControlService } from './assigned-task-control.mjs';
import { createAssignedTaskTools } from './assigned-task-tools.mjs';
import { createOsActionProposalTools } from './os-action-proposal-tools.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

const LOCAL_OWNER_PRINCIPAL = 'local-dsh-owner';

const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  && Reflect.ownKeys(value).every((key) => typeof key === 'string'
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'));

const hasExactKeys = (value, expected) => isPlainRecord(value)
  && Reflect.ownKeys(value).length === expected.length
  && expected.every((key) => Object.hasOwn(value, key));

const isPlainArgs = (value) => Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
  && Reflect.ownKeys(value).length === value.length + 1
  && Array.from({ length: value.length }, (_, index) => Object.getOwnPropertyDescriptor(value, String(index)))
    .every((descriptor) => descriptor && Object.hasOwn(descriptor, 'value'))
  && Object.hasOwn(Object.getOwnPropertyDescriptor(value, 'length') ?? {}, 'value');

const requireString = (value, error) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) throw new Error(error);
  return value.trim();
};

async function checkedExecutionProjectRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('execution-project-root-invalid');
  const root = await fs.realpath(value);
  if (path.resolve(root) !== path.resolve(value)) throw new Error('execution-project-root-reparse-point');
  let cursor = path.parse(root).root;
  for (const part of root.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const stat = await fs.lstat(cursor);
    if (stat.isSymbolicLink() || (process.platform === 'win32' && (stat.attributes & 0x400) !== 0)) {
      throw new Error('execution-project-root-reparse-point');
    }
  }
  if (!(await fs.stat(root)).isDirectory()) throw new Error('execution-project-root-not-directory');
  return root;
}

function isControlledInterruptedHandoff(store, handoffId) {
  const handoff = store.getHandoff(handoffId);
  return handoff?.execution?.status === 'interrupted'
    && Boolean(store.db.prepare('SELECT 1 AS found FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(handoffId));
}

function createCoreActions({ store, goalWorkflow, goalWorkflowContinuation, assignedTaskControl, contextGovernance, archiveMaintenance, archiveMaintenanceDispatch, archiveInbox, historyReadGrants, taskDelegationBudget, nativeTextAuthorization, taskMemoryService, taskContinuation, executionPlatformPreflight, unassignedTargetHandoff, ceoManualOperations, topicCandidateHandoff, publicTopicSearchAuthorization, agentDiscoveryProposals, ceoScheduleAdapter, ceoScheduleIntake, ceoControlledPatrol, ceoLifecyclePatrol, previewCeoControlledPatrolGrant, issueCeoControlledPatrolGrant, managedSessionChoice, nativeSessionSettings, nativeUndispatchedRetry, readWorkspaceBinding, getRememberedWorkspace, checkCeoDecision }) {
  function resolveContinuationFileTools(input) {
    if (input === undefined || input === null) return null;
    if (!hasExactKeys(input, ['workspaceId', 'permissionPreset'])) throw new Error('invalid-goal-workflow-continuation-file-tools');
    const workspaceId = requireString(input.workspaceId, 'invalid-native-workspace-id');
    const permissionPreset = requireString(input.permissionPreset, 'invalid-native-permission-preset');
    if (typeof nativeSessionSettings?.bind !== 'function') throw new Error('dsh-native-session-settings-unavailable');
    const bound = nativeSessionSettings.bind({ workspaceId, permissionPreset });
    if (!['read-only','workspace-write'].includes(bound.presetSpec?.sandbox)) throw new Error('goal-workflow-continuation-file-tools-preset-forbidden');
    return { workspaceId: bound.workspaceId, workspacePath: bound.workspacePath,
      workspaceCanonicalPath: bound.workspaceCanonicalPath, permissionPreset: bound.permissionPreset,
      presetSpec: bound.presetSpec };
  }
  function requireActiveHandoffCard(handoffId) {
    const handoff = store.getHandoff(requireString(handoffId, 'invalid-handoff-id'));
    if (!handoff) throw new Error('handoff-not-found');
    if (handoff.cardId) store.requireActiveCard(handoff.cardId);
    return handoff;
  }
  function resolveContinuationWorkspace(input, handoff) {
    const fileTools = resolveContinuationFileTools(input.fileTools);
    if (input.rememberedWorkspaceScopeId === undefined) return { fileTools };
    const rememberedWorkspaceScopeId = requireString(input.rememberedWorkspaceScopeId, 'invalid-ceo-project-workspace-scope-id');
    const verifyIssueScope = () => {
      const scope = getRememberedWorkspace(handoff.cardId);
      return Boolean(fileTools && scope?.scopeId === rememberedWorkspaceScopeId
        && JSON.stringify(scope.selection) === JSON.stringify(fileTools)
        && (input.expiresAt === undefined || input.expiresAt <= scope.expiresAt));
    };
    if (!verifyIssueScope()) throw new Error('needs-file-workspace');
    return { fileTools, rememberedWorkspaceScopeId, verifyIssueScope };
  }
  function isDiscoveryCeoInboxTask(handoffId) {
    return Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_agent_discovery_ceo_inbox'").get()
      && store.db.prepare('SELECT 1 FROM workbench_agent_discovery_ceo_inbox WHERE handoff_id=?').get(handoffId));
  }
  async function ownerRecoveryEvidenceForParent(rootHandoffId) {
    const tasks = store.db.prepare(`SELECT handoff_id AS handoffId FROM workbench_goal_workflow_continuation_tasks
      WHERE root_handoff_id=? AND status IN ('unknown','failed')`).all(rootHandoffId);
    if (!tasks.length) return null;
    if (tasks.length !== 1 || !tasks[0].handoffId || !taskContinuation) throw new Error('goal-workflow-continuation-recovery-evidence-required');
    const inspected = await taskContinuation.inspect({ handoffId: tasks[0].handoffId });
    if (inspected.status !== 'reviewable') throw new Error(inspected.blockedReason ?? 'goal-workflow-continuation-recovery-evidence-required');
    const review = inspected.review;
    return { handoffId: review.handoffId, employeeId: review.employeeId, sessionId: review.sessionId, requestId: review.requestId,
      terminalSeq: review.terminalSeq, terminalReason: review.terminalReason, terminalTurn: review.terminalTurn,
      snapshotCursor: review.snapshotCursor, sourceEvidenceDigest: review.sourceEvidenceDigest,
      originalTurnDigest: review.originalTurnDigest, checkpointVersion: review.checkpointVersion,
      packetVersion: review.packetVersion, summaryDigest: review.summaryDigest,
      ...(review.controlledWait ? { controlledWait: true, controlledWaitReceipt: review.controlledWaitReceipt,
        terminalReason: review.terminalReason } : {}) };
  }
  return {
    getGoalWorkflow(...args) {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-get');
      return goalWorkflow.get(requireString(args[0], 'invalid-handoff-id'), { includeAssignedStepTitle: true });
    },
    getGoalWorkflowSuggestion(...args) {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-suggestion-get');
      return goalWorkflow.suggest(requireString(args[0], 'invalid-handoff-id'));
    },
    updateGoalWorkflow(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-goal-workflow-update');
      requireActiveHandoffCard(args[0].handoffId);
      return goalWorkflow.update(args[0], readWorkspaceBinding);
    },
    getGoalWorkflowContinuation(...args) {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-continuation-get');
      return goalWorkflowContinuation.get(requireString(args[0], 'invalid-handoff-id'));
    },
    previewGoalWorkflowContinuation(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])
        || Reflect.ownKeys(args[0]).some((key) => !['handoffId','assigneeAgentIds','reviewerAgentIds','deferDiscoveryUntilClaim','fileTools','rememberedWorkspaceScopeId'].includes(key))
        || typeof args[0].handoffId !== 'string'
        || args[0].deferDiscoveryUntilClaim !== undefined && typeof args[0].deferDiscoveryUntilClaim !== 'boolean') throw new Error('invalid-goal-workflow-continuation-preview');
      const handoff = requireActiveHandoffCard(args[0].handoffId);
      const { fileTools, rememberedWorkspaceScopeId } = resolveContinuationWorkspace(args[0], handoff);
      return ownerRecoveryEvidenceForParent(args[0].handoffId).then((ownerRecoveryEvidence) => goalWorkflowContinuation.preview(
        requireString(args[0].handoffId, 'invalid-handoff-id'),
        { assigneeAgentIds: args[0].assigneeAgentIds ?? {}, reviewerAgentIds: args[0].reviewerAgentIds ?? {},
          deferDiscoveryUntilClaim: isDiscoveryCeoInboxTask(args[0].handoffId) || (args[0].deferDiscoveryUntilClaim ?? false), ownerRecoveryEvidence, fileTools, rememberedWorkspaceScopeId }));
    },
    issueGoalWorkflowContinuation(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])
        || Reflect.ownKeys(args[0]).some((key) => !['handoffId','assigneeAgentIds','reviewerAgentIds','deferDiscoveryUntilClaim','fileTools','rememberedWorkspaceScopeId',
          'expectedPreviewDigest','expiresAt','maxModelRequests','maxDispatches'].includes(key))) throw new Error('invalid-goal-workflow-continuation-issue');
      const handoff = requireActiveHandoffCard(args[0].handoffId);
      const workspace = resolveContinuationWorkspace(args[0], handoff);
      return ownerRecoveryEvidenceForParent(args[0].handoffId).then((ownerRecoveryEvidence) => goalWorkflowContinuation.issue(
        { ...args[0], ...workspace, deferDiscoveryUntilClaim: isDiscoveryCeoInboxTask(args[0].handoffId) || (args[0].deferDiscoveryUntilClaim ?? false), ownerRecoveryEvidence }));
    },
    previewFailedGoalWorkflowReview(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'stepId'])) throw new Error('invalid-failed-review-preview');
      return goalWorkflowContinuation.failedReviewRecovery.preview({
        handoffId: requireString(args[0].handoffId, 'invalid-handoff-id'),
        stepId: requireString(args[0].stepId, 'invalid-goal-workflow-step-id') });
    },
    approveFailedGoalWorkflowReview(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'stepId', 'expectedPreviewDigest', 'maxModelRequests', 'expiresAt'])
        || !/^[a-f0-9]{64}$/.test(args[0].expectedPreviewDigest ?? '')
        || !Number.isSafeInteger(args[0].maxModelRequests) || args[0].maxModelRequests < 1 || args[0].maxModelRequests > 4
        || !Number.isSafeInteger(args[0].expiresAt)) throw new Error('invalid-failed-review-approval');
      return goalWorkflowContinuation.failedReviewRecovery.approve({ ...args[0],
        handoffId: requireString(args[0].handoffId, 'invalid-handoff-id'),
        stepId: requireString(args[0].stepId, 'invalid-goal-workflow-step-id') });
    },
    startFailedGoalWorkflowReview(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['recoveryId'])) throw new Error('invalid-failed-review-start');
      return goalWorkflowContinuation.failedReviewRecovery.start({ recoveryId: requireString(args[0].recoveryId, 'invalid-failed-review-id') });
    },
    pauseGoalWorkflowContinuation(...args) {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-continuation-pause');
      return goalWorkflowContinuation.pause(requireString(args[0], 'invalid-handoff-id'));
    },
    resumeGoalWorkflowContinuation(...args) {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-continuation-resume');
      requireActiveHandoffCard(args[0]);
      return goalWorkflowContinuation.resume(requireString(args[0], 'invalid-handoff-id'));
    },
    answerGoalWorkflowDecision(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['decisionId', 'expectedVersion', 'optionId'])
        || !Number.isSafeInteger(args[0].expectedVersion)) throw new Error('invalid-goal-workflow-decision-answer');
      return goalWorkflowContinuation.answerDecision({ decisionId: requireString(args[0].decisionId, 'invalid-goal-workflow-decision-id'),
        expectedVersion: args[0].expectedVersion, optionId: requireString(args[0].optionId, 'invalid-goal-workflow-decision-option') });
    },
    cancelGoalWorkflowContinuation(...args) {
      if (args.length !== 1) throw new Error('invalid-goal-workflow-continuation-cancel');
      return goalWorkflowContinuation.cancel(requireString(args[0], 'invalid-handoff-id'));
    },
    listAssignedTaskControls(...args) {
      if (args.length !== 1) throw new Error('invalid-assigned-task-control-list');
      return assignedTaskControl.listForOwner({ parentHandoffId: requireString(args[0], 'invalid-handoff-id') });
    },
    previewAssignedTaskControl(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['parentHandoffId', 'childHandoffId', 'expiresAt'])) {
        throw new Error('invalid-assigned-task-control-preview');
      }
      if (!Number.isSafeInteger(args[0].expiresAt)) throw new Error('invalid-assigned-task-control-expiry');
      return assignedTaskControl.preview({ parentHandoffId: requireString(args[0].parentHandoffId, 'invalid-handoff-id'),
        childHandoffId: requireString(args[0].childHandoffId, 'invalid-handoff-id'), expiresAt: args[0].expiresAt });
    },
    issueAssignedTaskControl(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['parentHandoffId', 'childHandoffId', 'expiresAt', 'expectedPreviewDigest'])) {
        throw new Error('invalid-assigned-task-control-issue');
      }
      if (!Number.isSafeInteger(args[0].expiresAt)) throw new Error('invalid-assigned-task-control-expiry');
      return assignedTaskControl.issue({ ...args[0], parentHandoffId: requireString(args[0].parentHandoffId, 'invalid-handoff-id'),
        childHandoffId: requireString(args[0].childHandoffId, 'invalid-handoff-id') });
    },
    revokeAssignedTaskControl(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['controlId'])) throw new Error('invalid-assigned-task-control-revoke');
      return assignedTaskControl.revoke({ controlId: requireString(args[0].controlId, 'invalid-control-id') });
    },
    createGoalWorkflowCollectionHandoff(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'stepId'])) throw new Error('invalid-goal-workflow-collection-create');
      return goalWorkflow.createCollectionHandoff(requireString(args[0].handoffId, 'invalid-handoff-id'),
        requireString(args[0].stepId, 'invalid-goal-workflow-step-id'));
    },
    getContextGovernance(...args) {
      if (args.length !== 1) throw new Error('invalid-context-governance-get');
      return contextGovernance.get(requireString(args[0], 'invalid-handoff-id'));
    },
    inspectTaskContinuation(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId'])) throw new Error('invalid-task-continuation-inspect');
      if (!taskContinuation) throw new Error('task-continuation-unavailable');
      const handoffId = requireString(args[0].handoffId, 'invalid-handoff-id');
      return taskContinuation.inspect({ handoffId }).then(async (review) => {
        if (review?.status !== 'reviewable') return review;
        const reuse = store.getManagedSessionReuseForHandoff(handoffId);
        const choice = store.getManagedSessionExecutionChoice(handoffId);
        if (reuse?.status === 'unknown' && choice?.mode === 'reuse') {
          review = { ...review, managedSessionChoice: { mode: choice.mode, status: reuse.status, sessionId: reuse.sourceSessionId,
            nativeAuthorizationId: reuse.targetNativeAuthorizationId } };
        }
        if (isControlledInterruptedHandoff(store, handoffId) && ceoControlledPatrol) {
          try { return { ...review, controlledRecovery: await ceoControlledPatrol.interruptedContinuationBinding(handoffId) }; }
          catch (error) {
            const { existingReceipt, existingReceiptStatus } = review;
            return { status: 'blocked', blockedReason: error?.message ?? 'ceo-controlled-interrupted-recovery-binding-invalid',
              ...(existingReceiptStatus === 'approved' ? { existingReceipt, existingReceiptStatus, existingReceiptEvidenceMatches: false } : {}) };
          }
        }
        const stage = store.db.prepare('SELECT root_handoff_id,authorization_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
        if (stage) {
          const authorizationId = store.getNativeTextAuthorization(handoffId)?.authorizationId;
          return { ...review, workflowRecovery: { rootHandoffId: stage.root_handoff_id,
            nativeRenewed: typeof authorizationId === 'string' && authorizationId !== stage.authorization_id } };
        }
        return review;
      });
    },
    approveTaskContinuation(...args) {
      if (args.length !== 1 || !(hasExactKeys(args[0], ['handoffId', 'expectedEvidence', 'confirmOriginalResultReviewed'])
        || hasExactKeys(args[0], ['handoffId', 'expectedEvidence', 'confirmOriginalResultReviewed', 'continuationSessionMode'])
        || hasExactKeys(args[0], ['handoffId', 'expectedEvidence', 'confirmOriginalResultReviewed', 'continuationSessionMode', 'nativeSessionSelection'])
          && hasExactKeys(args[0].nativeSessionSelection, ['workspaceId', 'permissionPreset']))) throw new Error('invalid-task-continuation-approve');
      if (!taskContinuation) throw new Error('task-continuation-unavailable');
      const handoffId = requireString(args[0].handoffId, 'invalid-handoff-id');
      return taskContinuation.approve({ handoffId,
        expectedEvidence: args[0].expectedEvidence, confirmOriginalResultReviewed: args[0].confirmOriginalResultReviewed,
        continuationSessionMode: args[0].continuationSessionMode ?? 'same-session',
        nativeSessionSelection: args[0].nativeSessionSelection ?? null });
    },
    continueTaskContinuation(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['receiptId'])) throw new Error('invalid-task-continuation-start');
      if (!taskContinuation) throw new Error('task-continuation-unavailable');
      return taskContinuation.continue({ receiptId: requireString(args[0].receiptId, 'invalid-continuation-receipt-id') });
    },
    cancelTaskContinuation(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['receiptId'])) throw new Error('invalid-task-continuation-cancel');
      if (!taskContinuation) throw new Error('task-continuation-unavailable');
      return taskContinuation.cancel({ receiptId: requireString(args[0].receiptId, 'invalid-continuation-receipt-id') });
    },
    getSessionGovernanceEvents(...args) {
      if (args.length !== 1) throw new Error('invalid-session-governance-event-query');
      return store.getAgentSessionGovernanceEvents({ taskId: requireString(args[0], 'invalid-handoff-id'), status: 'required' });
    },
    getSessionGovernanceOverview(...args) {
      if (args.length !== 1) throw new Error('invalid-session-governance-event-query');
      return historyReadGrants.overview(requireString(args[0], 'invalid-handoff-id'));
    },
    listSessionHistoryReadGrants(...args) {
      if (args.length !== 1) throw new Error('invalid-session-history-grant-list');
      return historyReadGrants.list(requireString(args[0], 'invalid-session-governance-event-id'));
    },
    issueSessionHistoryReadGrant(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['eventId', 'archiveTaskId'])) throw new Error('invalid-session-history-grant');
      return historyReadGrants.issue(args[0]);
    },
    revokeSessionHistoryReadGrant(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['grantId'])) throw new Error('invalid-session-history-grant');
      return historyReadGrants.revoke(requireString(args[0].grantId, 'invalid-session-history-grant-id'));
    },
    scanRequiredArchiveMaintenanceQueue(...args) {
      if (args.length) throw new Error('invalid-archive-maintenance-queue-scan');
      return contextGovernance.scanRequiredMaintenanceQueue();
    },
    dispatchRequiredArchiveMaintenance(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])
        || Reflect.ownKeys(args[0]).some((key) => !['projectName', 'limit'].includes(key))
        || typeof args[0].projectName !== 'string' || !args[0].projectName.trim()
        || args[0].limit !== undefined && (!Number.isSafeInteger(args[0].limit) || args[0].limit < 1 || args[0].limit > 500)) {
        throw new Error('invalid-archive-maintenance-dispatch');
      }
      return archiveMaintenanceDispatch.scanAndDispatchForOwner(args[0]);
    },
    listArchiveRoutineWriterPolicies(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['projectName']) || typeof args[0].projectName !== 'string') throw new Error('invalid-archive-routine-policy-list');
      return archiveMaintenance.listRoutineWriterPolicies(args[0]);
    },
    issueArchiveRoutineWriterPolicy(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-archive-routine-policy-issue');
      return archiveMaintenance.issueRoutineWriterPolicy(args[0]);
    },
    revokeArchiveRoutineWriterPolicy(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-archive-routine-policy-revoke');
      return archiveMaintenance.revokeRoutineWriterPolicy(args[0]);
    },
    saveContextCheckpoint(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-context-governance-checkpoint');
      return contextGovernance.saveCheckpoint(args[0]);
    },
    prepareContextRotation(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'expectedVersion'])) throw new Error('invalid-context-governance-rotation');
      return contextGovernance.prepareRotation(requireString(args[0].handoffId, 'invalid-handoff-id'), args[0].expectedVersion);
    },
    readContextResumePacket(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'packetVersion', 'expectedStateVersion'])) throw new Error('invalid-context-governance-packet');
      return contextGovernance.readResumePacket(requireString(args[0].handoffId, 'invalid-handoff-id'), args[0].packetVersion, args[0].expectedStateVersion);
    },
    getExecutionPlatformPreflight(...args) {
      if (args.length > 1 || (args.length === 1 && (!isPlainRecord(args[0]) || Reflect.ownKeys(args[0]).some((key) => key !== 'handoffId')))) throw new Error('invalid-execution-platform-preflight');
      return executionPlatformPreflight.getPlatformExecutionPreflight(args[0] ?? {});
    },
    async getNativeTextAuthorizationPreview(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])
        || Reflect.ownKeys(args[0]).some((key) => !['handoffId', 'forContinuation', 'continuationSessionMode'].includes(key))
        || !Object.hasOwn(args[0], 'handoffId') || Object.hasOwn(args[0], 'forContinuation') && args[0].forContinuation !== true) {
        throw new Error('invalid-native-text-authorization-preview');
      }
      return nativeTextAuthorization.preview(args[0]);
    },
    async issueNativeTextAuthorization(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])
        || Reflect.ownKeys(args[0]).some((key) => !['handoffId', 'expectedPreviewDigest', 'expectedControlledContinuationDigest', 'expectedGoalWorkflowRecoveryDigest', 'expectedManagedSessionRecoveryDigest', 'expiresAt', 'maxModelRequests', 'allowArchiveExcerpts', 'allowDshFileTools', 'forContinuation', 'continuationSessionMode'].includes(key))
        || !['handoffId', 'expectedPreviewDigest', 'expiresAt', 'maxModelRequests', 'allowArchiveExcerpts'].every((key) => Object.hasOwn(args[0], key))
        || Object.hasOwn(args[0], 'forContinuation') && args[0].forContinuation !== true
        || Object.hasOwn(args[0], 'allowDshFileTools') && typeof args[0].allowDshFileTools !== 'boolean') throw new Error('invalid-native-text-authorization-issue');
      return nativeTextAuthorization.issue(args[0]);
    },
    getNativeTextAuthorization(...args) {
      if (args.length !== 1) throw new Error('invalid-native-text-authorization-get');
      return nativeTextAuthorization.get(requireString(args[0], 'invalid-handoff-id'));
    },
    getTaskMemoryManifest(...args) {
      if (args.length !== 1) throw new Error('invalid-task-memory-manifest');
      if (!taskMemoryService) throw new Error('task-memory-service-unavailable');
      return taskMemoryService.getOwnerManifest(requireString(args[0], 'invalid-handoff-id'));
    },
    inspectTaskMemorySource(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'receiptId'])) throw new Error('invalid-task-memory-source');
      if (!taskMemoryService) throw new Error('task-memory-service-unavailable');
      return taskMemoryService.inspectOwnerSource({
        handoffId: requireString(args[0].handoffId, 'invalid-handoff-id'),
        receiptId: requireString(args[0].receiptId, 'invalid-task-memory-receipt-id'),
      });
    },
    listManagedSessionReuseCandidates(...args) {
      if (args.length !== 1) throw new Error('invalid-managed-session-reuse-list');
      if (!managedSessionChoice) throw new Error('managed-session-choice-unavailable');
      return managedSessionChoice.listCandidates(requireString(args[0], 'invalid-handoff-id'));
    },
    previewManagedSessionReuse(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'sessionId'])) throw new Error('invalid-managed-session-reuse-preview');
      if (!managedSessionChoice) throw new Error('managed-session-choice-unavailable');
      return managedSessionChoice.preview({ handoffId: requireString(args[0].handoffId, 'invalid-handoff-id'),
        sessionId: requireString(args[0].sessionId, 'invalid-session-id') });
    },
    issueManagedSessionHistoryGrant(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'sessionId', 'expectedPreviewDigest', 'expiresAt'])) throw new Error('invalid-managed-session-history-grant');
      if (!managedSessionChoice) throw new Error('managed-session-choice-unavailable');
      return managedSessionChoice.issue({ handoffId: requireString(args[0].handoffId, 'invalid-handoff-id'),
        sessionId: requireString(args[0].sessionId, 'invalid-session-id'),
        expectedPreviewDigest: requireString(args[0].expectedPreviewDigest, 'invalid-managed-session-preview-digest'),
        expiresAt: args[0].expiresAt });
    },
    chooseManagedSessionForHandoff(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-managed-session-choice');
      if (!managedSessionChoice) throw new Error('managed-session-choice-unavailable');
      if (args[0].mode === 'new' && !(hasExactKeys(args[0], ['handoffId', 'mode'])
        || hasExactKeys(args[0], ['handoffId', 'mode', 'workspaceId', 'permissionPreset']))
        || args[0].mode === 'reuse' && !hasExactKeys(args[0], ['handoffId', 'mode', 'sessionId', 'grantId'])
        || !['new','reuse'].includes(args[0].mode)) throw new Error('invalid-managed-session-choice');
      return managedSessionChoice.choose(args[0]);
    },
    getManagedSessionReuseChoice(...args) {
      if (args.length !== 1) throw new Error('invalid-managed-session-choice-get');
      if (!managedSessionChoice) throw new Error('managed-session-choice-unavailable');
      return managedSessionChoice.get(requireString(args[0], 'invalid-handoff-id'));
    },
    previewUndispatchedNativeRetry(...args) {
      if (args.length !== 1 || !nativeUndispatchedRetry) throw new Error('native-retry-unavailable');
      return nativeUndispatchedRetry.preview(requireString(args[0], 'invalid-handoff-id'));
    },
    prepareUndispatchedNativeRetry(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'expectedPreviewDigest', 'reviewed'])
        || !nativeUndispatchedRetry) throw new Error('invalid-native-retry-preparation');
      return nativeUndispatchedRetry.prepare(args[0]);
    },
    listUndispatchedNativeRetryHistory(...args) {
      if (args.length !== 1 || !nativeUndispatchedRetry) throw new Error('native-retry-unavailable');
      return nativeUndispatchedRetry.history(requireString(args[0], 'invalid-handoff-id'));
    },
    revokeManagedSessionHistoryGrant(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['grantId'])) throw new Error('invalid-managed-session-history-revoke');
      if (!managedSessionChoice) throw new Error('managed-session-choice-unavailable');
      return managedSessionChoice.revoke({ grantId: requireString(args[0].grantId, 'invalid-managed-session-history-grant-id') });
    },
    revokeNativeTextAuthorization(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'authorizationId'])) throw new Error('invalid-native-text-authorization-revoke');
      return nativeTextAuthorization.revoke(args[0]);
    },
    getTaskDelegationBudget(...args) {
      if (args.length !== 1 && (args.length !== 2 || args[1] !== true)) throw new Error('invalid-task-delegation-budget-query');
      const input = { handoffId: requireString(args[0], 'invalid-handoff-id') };
      return args.length === 2 ? taskDelegationBudget.getOverview(input) : taskDelegationBudget.getGrant(input);
    },
    issueTaskDelegationBudget(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'maxDelegations', 'expiresAt'])) throw new Error('invalid-task-delegation-budget-grant');
      return taskDelegationBudget.issue(args[0]);
    },
    revokeTaskDelegationBudget(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'grantId'])) throw new Error('invalid-task-delegation-budget-revoke');
      return taskDelegationBudget.revoke(args[0]);
    },
    listArchiveMaintenanceProposals(...args) {
      if (args.length !== 1) throw new Error('invalid-archive-maintenance-source');
      return archiveMaintenance.listForSource(requireString(args[0], 'invalid-archive-maintenance-source'));
    },
    getArchiveMaintenanceOwnerView(...args) {
      if (args.length !== 1) throw new Error('invalid-archive-maintenance-proposal');
      return archiveMaintenance.getOwnerView(requireString(args[0], 'invalid-archive-maintenance-proposal'));
    },
    reviewArchiveMaintenanceByOwner(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-archive-maintenance-review');
      return archiveMaintenance.reviewByOwner(args[0]);
    },
    prepareArchiveMaintenanceWriteGrant(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['id', 'assurance', 'confirmed'])) throw new Error('invalid-archive-maintenance-write-grant');
      return archiveMaintenance.prepareCooperativeWriteGrant(args[0]);
    },
    async createArchiveMaintenanceReviewHandoff(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['proposalId', 'reviewerAgentId'])) throw new Error('invalid-archive-maintenance-review-handoff');
      const proposalId = requireString(args[0].proposalId, 'invalid-archive-maintenance-proposal');
      const reviewerAgentId = requireString(args[0].reviewerAgentId, 'invalid-archive-reviewer');
      const proposal = await archiveMaintenance.getOwnerView(proposalId);
      const priorAssignment = proposal.reviewAssignment;
      const priorReviewHandoffId = priorAssignment?.reviewHandoffId ?? null;
      if (priorReviewHandoffId && priorAssignment.reviewerAgentId === reviewerAgentId) {
        const existing = store.getHandoff(priorReviewHandoffId);
        if (existing && ['pending', 'queued', 'queued_paused', 'starting', 'running'].includes(existing.execution?.status)) return existing;
      }
      const source = store.getHandoff(proposal.sourceId);
      const maintenance = store.getHandoff(proposal.maintenanceHandoffId);
      const reviewer = store.getEnabledAgent(reviewerAgentId);
      const projectName = source?.snapshot?.card?.projectName ?? null;
      if (!source || !maintenance || !reviewer || projectName !== (maintenance.snapshot?.card?.projectName ?? null)
        || reviewer.id === source.agentId || reviewer.id === maintenance.agentId
        || reviewer.projectName !== projectName) throw new Error('archive-maintenance-independent-reviewer-invalid');
      const packetScope = proposal.writeGrant ? ' read-review-packet后将其中scopeVersion、assurance、scopeDigest原样回传到JSON。' : '';
      const goal = `独立核验归档提案 ${proposal.id}。先调用 workbench_archive_governance 的 read-review-packet 读取提案、当前基线和目标正文，再比较判断。完成任务时使用标准结果外壳 {"version":1,"summary":"...","metrics":[]}，并把审核JSON放在summary中：{"proposalId":"${proposal.id}","proposalDigest":"${proposal.proposalDigest}","decision":"approved|rework|rejected","notes":"简短理由"}${packetScope}。`;
      if (goal.length > 500) throw new Error('archive-maintenance-review-prompt-too-large');
      const digest = createHash('sha256').update(JSON.stringify(['archive-maintenance-review', proposalId, reviewer.id, priorReviewHandoffId]), 'utf8').digest('hex').slice(0, 32).split('');
      digest[12] = '4'; digest[16] = ((Number.parseInt(digest[16], 16) & 3) | 8).toString(16);
      const hex = digest.join('');
      const requestId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      return store.createHandoff({ goal, cardId: source.cardId, agentId: reviewer.id, requestId }, (reviewHandoff) => {
        archiveMaintenance.assignIndependentReview({ proposalId, proposalDigest: proposal.proposalDigest, reviewHandoffId: reviewHandoff.id },
          { expectedPriorReviewHandoffId: priorReviewHandoffId });
      });
    },
    recordArchiveMaintenanceIndependentReview(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['proposalId', 'reviewHandoffId'])) throw new Error('invalid-archive-maintenance-review-record');
      const proposalId = requireString(args[0].proposalId, 'invalid-archive-maintenance-proposal');
      const reviewHandoffId = requireString(args[0].reviewHandoffId, 'invalid-archive-maintenance-review-handoff');
      const proposal = archiveMaintenance.getSummary(proposalId);
      const review = store.getHandoff(reviewHandoffId);
      if (!review || review.execution.status !== 'completed' || !review.execution.result || typeof review.execution.result.summary !== 'string') throw new Error('archive-maintenance-review-not-complete');
      let result;
      try { result = JSON.parse(review.execution.result.summary); } catch { throw new Error('archive-maintenance-review-result-invalid'); }
      return archiveMaintenance.recordIndependentReview({ proposalId, proposalDigest: proposal.proposalDigest, reviewHandoffId, decision: result?.decision });
    },
    applyArchiveMaintenanceProposal(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-archive-maintenance-apply');
      return archiveMaintenance.applyProposal(args[0]);
    },
    reconcileArchiveMaintenanceProposal(...args) {
      if (args.length !== 1) throw new Error('invalid-archive-maintenance-reconcile');
      return archiveMaintenance.reconcileProposal(requireString(args[0], 'invalid-archive-maintenance-proposal'));
    },
    recoverArchiveMaintenanceProposal(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0])) throw new Error('invalid-archive-maintenance-recover');
      return archiveMaintenance.recoverProposal(args[0]);
    },
    attachContextArchiveProposal(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'expectedVersion', 'proposalId']) || !Number.isInteger(args[0].expectedVersion)) throw new Error('invalid-context-archive-proposal');
      return contextGovernance.attachArchiveProposal(requireString(args[0].handoffId, 'invalid-handoff-id'), args[0].expectedVersion,
        requireString(args[0].proposalId, 'invalid-archive-maintenance-proposal'));
    },
    listAgentSessionUsages(...args) {
      if (args.length > 1 || (args.length === 1 && args[0] !== null && typeof args[0] !== 'string')) throw new Error('invalid-agent-session-usages');
      if (typeof store.listAgentSessionUsages !== 'function') throw new Error('agent-session-usages-unavailable');
      return store.listAgentSessionUsages(args[0] ?? undefined);
    },
    createUnassignedTargetHandoff(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['targetId'])) throw new Error('invalid-unassigned-target-handoff');
      const targetId = requireString(args[0].targetId, 'invalid-unassigned-target-id');
      checkCeoDecision(targetId);
      return unassignedTargetHandoff.create(targetId);
    },
    createUnassignedTargetAttributionHandoff(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['targetId'])) throw new Error('invalid-unassigned-target-attribution-handoff');
      const targetId = requireString(args[0].targetId, 'invalid-unassigned-target-id');
      checkCeoDecision(targetId);
      return unassignedTargetHandoff.createAttributionHandoff(targetId);
    },
    getCeoManualPatrol(...args) {
      if (args.length) throw new Error('invalid-ceo-manual-patrol-get');
      return ceoManualOperations.getLatest();
    },
    getCeoControlledPatrolState(...args) {
      if (args.length) throw new Error('invalid-ceo-controlled-state-query');
      const schedule = ceoScheduleAdapter.getState();
      const scheduleChecks = ceoScheduleAdapter.listRecentIntakeReceipts();
      const lifecycle = ceoLifecyclePatrol?.getState?.() ?? { enabled: false, intervalMinutes: 60, grantId: null, running: false };
      return { ...(ceoControlledPatrol ? ceoControlledPatrol.listOwnerState() : { grants: [], occurrences: [] }),
        scheduleBinding: { enabled: schedule.enabled === true, scheduleId: schedule.scheduleId ?? null,
          controlledProjectName: schedule.controlledProjectName ?? null, controlledGrantId: schedule.controlledGrantId ?? null,
          controlledEnabledAt: schedule.controlledEnabledAt ?? null, selector: schedule.selector ?? null,
          maxOccurrences: Number.isSafeInteger(schedule.maxOccurrences) ? schedule.maxOccurrences : null,
          recentIntakeReceipts: ceoControlledPatrol?.resolveOwnerCheckHistory(scheduleChecks) ?? scheduleChecks },
        lifecyclePatrol: { ...lifecycle, ...(lifecycle.recentChecks ? {
          recentChecks: ceoControlledPatrol?.resolveOwnerCheckHistory(lifecycle.recentChecks) ?? lifecycle.recentChecks,
        } : {}) } };
    },
    configureCeoLifecyclePatrol(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['enabled','intervalMinutes','grantId'])) throw new Error('invalid-ceo-lifecycle-patrol-configuration');
      return ceoLifecyclePatrol.configure(args[0]);
    },
    async previewCeoControlledPatrolGrant(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0]) || !hasExactKeys(args[0], ['cardId','allowArchiveExcerpts','expiresAt','maxPatrols','maxDispatches','maxModelRequests'])) throw new Error('invalid-ceo-controlled-grant-preview');
      return previewCeoControlledPatrolGrant(args[0]);
    },
    async issueCeoControlledPatrolGrant(...args) {
      if (args.length !== 1 || !isPlainRecord(args[0]) || !hasExactKeys(args[0], ['cardId','allowArchiveExcerpts','expiresAt','maxPatrols','maxDispatches','maxModelRequests','expectedPreviewDigest'])) throw new Error('invalid-ceo-controlled-grant-issue');
      return issueCeoControlledPatrolGrant(args[0]);
    },
    async revokeCeoControlledPatrolGrant(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['grantId'])) throw new Error('invalid-ceo-controlled-grant-revoke');
      const revoked = ceoControlledPatrol.revokeOwnerGrant(requireString(args[0].grantId, 'invalid-ceo-controlled-grant-id'));
      if (revoked.revoked && ceoScheduleAdapter.getState().controlledGrantId === revoked.grant?.grantId) {
        try { await ceoScheduleAdapter.disable(); } catch {}
      }
      if (revoked.revoked && ceoLifecyclePatrol.getState().grantId === revoked.grant?.grantId) {
        ceoLifecyclePatrol.configure({ enabled: false, intervalMinutes: ceoLifecyclePatrol.getState().intervalMinutes,
          grantId: revoked.grant.grantId });
      }
      return revoked;
    },
    closeCeoControlledBlockedOccurrence(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['occurrenceId'])) throw new Error('invalid-ceo-controlled-occurrence-close');
      return ceoControlledPatrol.closeKnownBlockedOccurrence(requireString(args[0].occurrenceId, 'invalid-ceo-controlled-occurrence-id'));
    },
    closeCeoControlledUnstartedOccurrence(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['occurrenceId'])) throw new Error('invalid-ceo-controlled-unstarted-close');
      return ceoControlledPatrol.closeKnownUnstartedOccurrence(requireString(args[0].occurrenceId, 'invalid-ceo-controlled-occurrence-id'));
    },
    resumeCeoControlledPendingOccurrence(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['occurrenceId'])) throw new Error('invalid-ceo-controlled-pending-resume');
      return ceoControlledPatrol.resumeKnownPendingOccurrence(requireString(args[0].occurrenceId, 'invalid-ceo-controlled-occurrence-id'));
    },
    runCeoManualPatrol(...args) {
      if (args.length) throw new Error('invalid-ceo-manual-patrol-run');
      return ceoScheduleAdapter.runManualTick();
    },
    prepareCeoScheduleIntake(...args) {
      if (args.length) throw new Error('invalid-ceo-schedule-intake-prepare');
      return ceoScheduleIntake.prepare();
    },
    createCeoSchedule(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['selector', 'maxOccurrences'])) throw new Error('invalid-ceo-schedule-create');
      const sessionId = ceoScheduleAdapter.getState().intakeSessionId;
      if (!sessionId) throw new Error('ceo-schedule-intake-session-required');
      return ceoScheduleAdapter.createSchedule({ sessionId, selector: args[0].selector, maxOccurrences: args[0].maxOccurrences });
    },
    async createCeoControlledSchedule(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['selector','maxOccurrences','grantId'])) throw new Error('invalid-ceo-controlled-schedule-create');
      const grant = ceoControlledPatrol?.getGrant(requireString(args[0].grantId, 'invalid-ceo-controlled-grant-id'));
      if (!grant || !['active','exhausted'].includes(grant.status) || grant.revokedAt || Date.now() >= grant.expiresAt) throw new Error('ceo-controlled-grant-unavailable-for-schedule');
      const intake = await ceoScheduleIntake.prepare();
      if (intake?.status !== 'ready' || typeof intake.sessionId !== 'string') throw new Error(intake?.reason ?? 'ceo-schedule-intake-not-ready');
      const binding = await ceoScheduleAdapter.createSchedule({ sessionId: intake.sessionId, selector: args[0].selector, maxOccurrences: args[0].maxOccurrences,
        controlledProjectName: grant.projectName, controlledGrantId: grant.grantId });
      return { ...binding, status: binding.enabled && binding.controlledGrantId === grant.grantId
        && binding.controlledProjectName === grant.projectName && Boolean(binding.controlledEnabledAt) ? 'active' : 'blocked' };
    },
    disableCeoSchedule(...args) {
      if (args.length) throw new Error('invalid-ceo-schedule-disable');
      return ceoScheduleAdapter.disable();
    },
    createCeoManualReviewHandoff(...args) {
      if (args.length) throw new Error('invalid-ceo-manual-review-create');
      const patrol = ceoManualOperations.getLatest();
      if (!patrol?.id) throw new Error('ceo-manual-patrol-required');
      return ceoManualOperations.createReviewHandoff(patrol.id);
    },
    createTopicCandidateHandoff(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['candidateId', 'cardId'])) throw new Error('invalid-topic-candidate-handoff');
      return topicCandidateHandoff.create(requireString(args[0].candidateId, 'invalid-topic-candidate-id'), requireString(args[0].cardId, 'invalid-card-id'));
    },
    previewPublicTopicSearchAuthorization(...args) {
      if (args.length !== 1) throw new Error('invalid-public-topic-search-authorization-preview');
      return publicTopicSearchAuthorization.preview(args[0]);
    },
    issuePublicTopicSearchAuthorization(...args) {
      if (args.length !== 1) throw new Error('invalid-public-topic-search-authorization-issue');
      return publicTopicSearchAuthorization.issue(args[0]);
    },
    revokePublicTopicSearchAuthorization(...args) {
      if (args.length !== 1) throw new Error('invalid-public-topic-search-authorization-revoke');
      return publicTopicSearchAuthorization.revoke(args[0]);
    },
    getPublicTopicSearchAuthorizations(...args) {
      if (args.length) throw new Error('invalid-public-topic-search-authorization-list');
      return publicTopicSearchAuthorization.list();
    },
    listAgentDiscoveryProposals(...args) {
      if (args.length) throw new Error('invalid-agent-discovery-list');
      return agentDiscoveryProposals.list();
    },
    previewAgentDiscoveryContext(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId'])) throw new Error('invalid-agent-discovery-context-preview');
      return agentDiscoveryProposals.previewContext(requireString(args[0].handoffId, 'invalid-handoff-id'));
    },
    approveAgentDiscoveryContext(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'expectedContextDigest', 'acknowledgeScope', 'ttlMinutes'])) throw new Error('invalid-agent-discovery-context-approval');
      return agentDiscoveryProposals.approveContext(args[0]);
    },
    revokeAgentDiscoveryContext(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'grantId'])) throw new Error('invalid-agent-discovery-context-revoke');
      return agentDiscoveryProposals.revokeContext(args[0]);
    },
    bindAgentDiscoveryProposalSearchApproval(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['proposalId', 'approvalId'])) throw new Error('invalid-agent-discovery-bind');
      return agentDiscoveryProposals.bind(args[0]);
    },
    searchAgentDiscoveryProposalOnce(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['proposalId'])) throw new Error('invalid-agent-discovery-search');
      return agentDiscoveryProposals.searchOnce(args[0].proposalId);
    },
    async captureCompletedAgentDiscoveryReview(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['subjectId'])) throw new Error('invalid-agent-discovery-review-capture');
      return await agentDiscoveryProposals.captureCompletedReviewOwner(args[0].subjectId);
    },
    previewAgentRetirement(...args) {
      if (args.length !== 1) throw new Error('invalid-agent-retirement-preview');
      return store.previewAgentRetirement(requireString(args[0], 'invalid-agent-id'));
    },
    retireAgent(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['agentId', 'successorAgentId', 'expectedPreviewDigest'])
        || (args[0].successorAgentId !== null && typeof args[0].successorAgentId !== 'string')) throw new Error('invalid-agent-retirement');
      return store.retireAgent({ ...args[0], agentId: requireString(args[0].agentId, 'invalid-agent-id') });
    },
    previewAgentReactivation(...args) {
      if (args.length !== 1) throw new Error('invalid-agent-reactivation-preview');
      return store.previewAgentReactivation(requireString(args[0], 'invalid-agent-id'));
    },
    reactivateAgent(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['agentId', 'expectedPreviewDigest'])) throw new Error('invalid-agent-reactivation');
      return store.reactivateAgent({ agentId: requireString(args[0].agentId, 'invalid-agent-id'), expectedPreviewDigest: requireString(args[0].expectedPreviewDigest, 'invalid-agent-reactivation-preview-required') });
    },
    getAgentLifecycleReceipt(...args) {
      const [kind, input] = args;
      const retirement = kind === 'retirement';
      if (args.length !== 2 || (!retirement && kind !== 'reactivation')
        || !hasExactKeys(input, retirement ? ['agentId', 'expectedPreviewDigest', 'successorAgentId'] : ['agentId', 'expectedPreviewDigest'])
        || (retirement && input.successorAgentId !== null && typeof input.successorAgentId !== 'string')) throw new Error('invalid-agent-lifecycle-receipt');
      return store.getAgentLifecycleReceipt(kind, input);
    },
    listAgentProfileVersions(...args) {
      if (args.length !== 1) throw new Error('invalid-agent-profile-version-list');
      return store.listAgentProfileVersions(requireString(args[0], 'invalid-agent-id'));
    },
    getAgentProfileVersion(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['agentId','versionId'])) throw new Error('invalid-agent-profile-version-read');
      return store.getAgentProfileVersion(requireString(args[0].agentId, 'invalid-agent-id'), requireString(args[0].versionId, 'invalid-agent-profile-version-id'));
    },
    deleteAgent(...args) {
      if (args.length !== 1) throw new Error('invalid-agent-delete');
      return store.deleteAgent(requireString(args[0], 'invalid-agent-id'));
    },
    deleteCard(...args) {
      if (args.length !== 1) throw new Error('invalid-card-delete');
      return store.deleteCard(requireString(args[0], 'invalid-card-id'));
    },
  };
}

export async function createDesktopProduct({ store, stateDir, resolveRuntimePackage, getModelCatalog, scopedRunners = Object.create(null), resolveAgentContext = null, resolveCurrentAgentContext = null, resolveNativeTaskRequest = () => false, agentRegistry = null, defineTool = null, hasNativeToolScope, sessionController = null, sessionCwd = null, getManagedSessionHistoryState = () => null, nativeSessionSettings = null, inspectOsExecutionScope = null, resolveOsExecutionEvidence = null, updateMaintenance = null }) {
  ensureCompanyRoles(store);
  const archiveWorkspace = createArchiveWorkspace({ store, stateDir, discoveryRoots: [] });
  const executionProjectRootSelections = new Map();
  let executionProjectDirectoryPicker = null;
  let executionProjectPickerActive = false;
  async function pickExecutionDirectory() {
    if (!executionProjectDirectoryPicker || executionProjectPickerActive) throw new Error('execution-project-directory-picker-unavailable');
    executionProjectPickerActive = true;
    const controller = new AbortController();
    try {
      const selected = await executionProjectDirectoryPicker.pick(controller.signal);
      return selected ? await checkedExecutionProjectRoot(selected) : null;
    } finally { executionProjectPickerActive = false; }
  }
  const archiveIdentity = new AsyncLocalStorage();
  const operationsWorkspaceActions = createOperationsWorkspaceActions({ store, requireOwner: () => {
    if (archiveIdentity.getStore()?.kind !== 'owner' || archiveIdentity.getStore()?.actorId !== LOCAL_OWNER_PRINCIPAL) {
      throw new Error('operations-owner-required');
    }
  } });
  const videoTaskWorkspace = createVideoTaskWorkspace({ store, stateDir,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
    canRender: () => !updateMaintenance?.isActive(),
    canSelectOutputDirectory: () => Boolean(executionProjectDirectoryPicker), pickOutputDirectory: pickExecutionDirectory,
    readTeam: cardId => validOperatingProjectScope(store, { cardId, projectId: cardId })
      ? operationsWorkspaceActions.inspectOperatingTaskCapability({ cardId, capability: 'video' }) : { ready: false, videoTeam: [] },
    fillTeam: cardId => operationsWorkspaceActions.addOperatingProjectCapability({ cardId, capability: 'video' }) });
  const archiveRecovery = createArchiveRecoveryWorkspace({ store, archiveWorkspace,
    canWriteAutomatically: () => !updateMaintenance?.isActive(), requireOwner: () => {
    if (archiveIdentity.getStore()?.kind !== 'owner' || archiveIdentity.getStore()?.actorId !== LOCAL_OWNER_PRINCIPAL) {
      throw new Error('archive-recovery-owner-required');
    }
  } });
  const githubProjectActions = createGitHubProjectObservations({ db: store.db,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
    validateScope: target => validOperatingProjectScope(store, target),
    resolveVersion: ({ cardId }) => effectiveOperatingCapabilityVersion(store, cardId, 'github'),
    rollBackVersion: input => rollBackUnverifiedGitHubVersion(store, input),
    credentialProvider: createGitHubCliTrafficCredential() });
  const githubUpgradeActions = createGitHubUpgradeActions({ store,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL });
  const archiveStatePath = path.join(stateDir, 'archive-governance.sqlite3');
  const attachedArchive = store.db.prepare('PRAGMA database_list').all().find(({ name }) => name === 'archive_governance');
  if (attachedArchive && path.resolve(attachedArchive.file) !== archiveStatePath) throw new Error('archive-governance-database-conflict');
  if (!attachedArchive) {
    const existing = await fs.lstat(archiveStatePath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) throw new Error('archive-governance-database-invalid');
    // Keep the stable update coordinator's main database schema and existing work records unchanged.
    store.db.prepare('ATTACH DATABASE ? AS archive_governance').run(archiveStatePath);
  }
  const archiveHealth = createArchiveHealth({
    store, archiveWorkspace, schema: 'archive_governance',
    scan: (bindingId) => archiveWorkspace.withArchiveMutation(() => {
      if (archiveBatch.hasPending(bindingId)) throw new Error('archive-health-archive-busy');
      return scanArchiveHealth(archiveWorkspace, bindingId);
    }),
    dispatch: ({ issues, requestId, onCreated }) => {
      const card = store.getCard(DEFAULT_ARCHIVE_CARD_ID);
      if (!card || card.archivedAt || card.responsibleAgentId !== DEFAULT_ARCHIVE_AGENT_ID
        || !store.getEnabledAgentProfile(DEFAULT_ARCHIVE_AGENT_ID)) return null;
      const samples = [...new Set(issues.map(issue => issue.path || '档案根目录'))].slice(0, 3)
        .map(item => item.replace(/[\r\n\t]/gu, ' ').slice(0, 70));
      const handoff = store.createHandoff({ requestId, cardId: card.id, agentId: DEFAULT_ARCHIVE_AGENT_ID,
        requireCardAssignee: true,
        goal: `复核档案体检新增的 ${issues.length} 处提示。位置包括 ${samples.join('、')}。请由用户先在协作档案的体检报告核对范围，再按本次授权处理。` },
      (created) => onCreated(created.id));
      return { handoffId: handoff.id };
    },
  });
  const ownerArchiveHealth = (action) => (...args) => {
    if (archiveIdentity.getStore()?.kind !== 'owner' || archiveIdentity.getStore()?.actorId !== LOCAL_OWNER_PRINCIPAL) {
      throw new Error('archive-health-owner-required');
    }
    return action(args);
  };
  const archiveHealthActions = {
    getArchiveHealthState: ownerArchiveHealth((args) => {
      if (args.length) throw new Error('archive-health-input-invalid');
      return archiveHealth.getState();
    }),
    setArchiveHealthPolicy: ownerArchiveHealth((args) => {
      if (args.length !== 1 || !hasExactKeys(args[0], ['bindingId', 'enabled'])) throw new Error('archive-health-input-invalid');
      return archiveHealth.configure(args[0]);
    }),
    runArchiveHealthCheck: ownerArchiveHealth((args) => {
      if (args.length !== 1) throw new Error('archive-health-input-invalid');
      return archiveHealth.run(args[0]);
    }),
  };
  const staffingTemplates = createStaffingTemplateProposals({ store, isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL, previewTemplate: input => agentTemplates.previewAgentTemplate(input) });
  const agentTemplates = createAgentTemplateService({ db: store.db, getSkills: () => store.org.listSkillCatalog(),
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL });
  let goalWorkflow;
  const managedSessionChoice = agentRegistry ? createManagedSessionChoiceService({ store, agentRegistry, getHistoryState: getManagedSessionHistoryState,
    nativeSessionSettings, inspectManualFileSession: (handoffId, settings) => goalWorkflow.inspectManualFileSession(handoffId, settings),
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL }) : null;
  const taskDelegationBudget = createTaskDelegationBudgetService({ store,
    isOwnerAction: ({ action }) => archiveIdentity.getStore()?.kind === 'owner' && ['issue', 'inspect', 'revoke'].includes(action),
    resolveFrozenModelSelection: ({ session }) => {
      const agent = typeof session?.sessionId === 'string' ? agentRegistry?.get?.(session.sessionId) : null;
      if (!agent || agent.id !== session.sessionId || agent.session?.id !== session.sessionId) return null;
      const config = agent.session.requestHeader?.()?.config;
      if (typeof config?.provider !== 'string' || !config.provider || typeof config?.model !== 'string' || !config.model) return null;
      return { provider: config.provider, model: config.model,
        ...(typeof config.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {}),
        ...(Number.isSafeInteger(config.maxTokens) ? { maxTokens: config.maxTokens } : {}) };
    } });
  const resolveEmployeeIdentity = () => archiveIdentity.getStore() ?? null;
  const archiveInbox = createArchiveInboxService({ store, resolveEmployeeIdentity });
  const archiveWriter = createNativeArchiveMaintenanceWriter({ store, archiveWorkspace });
  const archiveBatch = createArchiveBatch({ store, archiveWorkspace, writer: archiveWriter, schema: 'archive_governance' });
  const ownerArchiveBatch = (action) => (...args) => {
    if (archiveIdentity.getStore()?.kind !== 'owner' || archiveIdentity.getStore()?.actorId !== LOCAL_OWNER_PRINCIPAL) {
      throw new Error('archive-batch-owner-required');
    }
    if (args.length !== 1) throw new Error('archive-batch-input-invalid');
    return action(args[0]);
  };
  const archiveBatchActions = {
    getArchiveBatchState: ownerArchiveBatch(archiveBatch.getState),
    previewArchiveBatch: ownerArchiveBatch(archiveBatch.preview),
    previewArchiveBatchRecovery: ownerArchiveBatch(archiveBatch.previewRecovery),
    applyArchiveBatch: ownerArchiveBatch(archiveBatch.apply),
    recoverArchiveBatch: ownerArchiveBatch(archiveBatch.recover),
  };
  store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_session_history_read_grants (
    grant_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, archive_task_id TEXT NOT NULL, archive_employee_id TEXT NOT NULL,
    archive_session_id TEXT NOT NULL, target_employee_id TEXT NOT NULL, target_task_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL, assignment_id TEXT NOT NULL, model_digest TEXT, expires_at TEXT NOT NULL,
    revoked_at TEXT, created_at TEXT NOT NULL
  );`);
  if (!store.db.prepare('PRAGMA table_info(workbench_session_history_read_grants)').all().some((column) => column.name === 'model_digest')) {
    store.db.exec('ALTER TABLE workbench_session_history_read_grants ADD COLUMN model_digest TEXT');
  }
  const sessionModelDigest = (sessionId) => {
    const agent = typeof sessionId === 'string' ? agentRegistry?.get?.(sessionId) : null;
    if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId) return null;
    const config = agent.session.requestHeader?.()?.config;
    if (typeof config?.provider !== 'string' || !config.provider || typeof config?.model !== 'string' || !config.model) return null;
    return createHash('sha256').update(JSON.stringify({ provider: config.provider, model: config.model,
      reasoningEffort: typeof config.reasoningEffort === 'string' ? config.reasoningEffort : null,
      maxTokens: Number.isSafeInteger(config.maxTokens) ? config.maxTokens : null }), 'utf8').digest('hex');
  };
  const sessionHistoryGrantSelect = `SELECT g.grant_id AS grantId,g.event_id AS eventId,g.archive_task_id AS archiveTaskId,
    g.archive_session_id AS archiveSessionId,g.expires_at AS expiresAt,g.revoked_at AS revokedAt,g.created_at AS createdAt
    FROM workbench_session_history_read_grants g`;
  const historyReadGrants = {
    issue({ eventId, archiveTaskId }) {
      const event = store.getAgentSessionGovernanceEvent(eventId);
      const archiveTask = store.getHandoff(archiveTaskId);
      const archiveAgent = store.listAgents().find((item) => item.id === DEFAULT_ARCHIVE_AGENT_ID && item.status === 'enabled');
      const sessions = store.getAgentSessionState?.({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTaskId }) ?? [];
      const current = (Array.isArray(sessions) ? sessions : [sessions]).filter((item) => item?.isCurrent === true);
      const modelDigest = current.length === 1 ? sessionModelDigest(current[0].sessionId) : null;
      if (!event || event.status !== 'required' || !archiveTask || archiveTask.agentId !== DEFAULT_ARCHIVE_AGENT_ID
        || archiveTask.execution?.status !== 'running' || !archiveAgent || current.length !== 1
        || current[0].employeeId !== DEFAULT_ARCHIVE_AGENT_ID || current[0].taskId !== archiveTaskId
        || current[0].handoffId !== archiveTaskId || !current[0].sessionId
        || !modelDigest
        || (archiveTask.snapshot?.card?.projectName ?? null) !== (store.getHandoff(event.handoffId)?.snapshot?.card?.projectName ?? null)) {
        throw new Error('session-history-grant-binding-invalid');
      }
      const assignment = archiveIdentity.run({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTaskId },
        () => archiveInbox.resolveAssignment({ archiveTaskId, targetHandoffId: event.handoffId }));
      if (!assignment || assignment.queueStatus !== 'acknowledged' || assignment.targetTaskId !== event.handoffId) throw new Error('session-history-grant-assignment-required');
      const grantId = randomUUID();
      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + 30 * 60 * 1000).toISOString();
      store.db.prepare(`INSERT INTO workbench_session_history_read_grants
        (grant_id,event_id,archive_task_id,archive_employee_id,archive_session_id,target_employee_id,target_task_id,target_session_id,assignment_id,model_digest,expires_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(grantId, event.eventId, archiveTaskId, DEFAULT_ARCHIVE_AGENT_ID, current[0].sessionId,
          event.employeeId, event.taskId, event.sessionId, assignment.assignmentId, modelDigest, expiresAt, createdAt.toISOString());
      return { grantId, eventId: event.eventId, archiveTaskId, archiveSessionId: current[0].sessionId, expiresAt };
    },
    revoke(grantId) {
      const result = store.db.prepare('UPDATE workbench_session_history_read_grants SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL')
        .run(new Date().toISOString(), grantId);
      return { revoked: Number(result.changes) === 1 };
    },
    list(eventId) {
      return store.db.prepare(`${sessionHistoryGrantSelect} WHERE g.event_id=? ORDER BY g.created_at DESC,g.rowid`).all(eventId);
    },
    overview(handoffId) {
      const identity = archiveIdentity.getStore();
      if (identity?.kind !== 'owner' || identity.actorId !== LOCAL_OWNER_PRINCIPAL) throw new Error('owner-required');
      const events = store.getAgentSessionGovernanceEvents({ taskId: handoffId, status: 'required' });
      const grantsByEvent = Object.fromEntries(events.map(({ eventId }) => [eventId, []]));
      if (!events.length) return { events, grantsByEvent };
      const grants = store.db.prepare(`${sessionHistoryGrantSelect}
        WHERE g.target_task_id=? AND EXISTS (SELECT 1 FROM workbench_agent_session_governance_events e
          WHERE e.event_id=g.event_id AND e.task_id=g.target_task_id AND e.status='required')
        ORDER BY g.created_at DESC,g.rowid`).all(handoffId);
      for (const grant of grants) if (Object.hasOwn(grantsByEvent, grant.eventId)) grantsByEvent[grant.eventId].push(grant);
      return { events, grantsByEvent };
    },
    authorize(input) {
      const sessions = store.getAgentSessionState?.({ employeeId: input.archiveEmployeeId, taskId: input.archiveTaskId }) ?? [];
      const current = (Array.isArray(sessions) ? sessions : [sessions]).filter((item) => item?.isCurrent === true);
      if (current.length !== 1) return { authorized: false };
      const modelDigest = sessionModelDigest(current[0].sessionId);
      if (!modelDigest) return { authorized: false };
      const row = store.db.prepare(`SELECT * FROM workbench_session_history_read_grants WHERE event_id=? AND archive_task_id=?
        AND archive_employee_id=? AND target_employee_id=? AND target_task_id=? AND target_session_id=?
        AND assignment_id=? AND model_digest=? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`).get(input.eventId, input.archiveTaskId, input.archiveEmployeeId,
          input.targetEmployeeId, input.targetTaskId, input.sessionId, input.assignmentId, modelDigest);
      if (!row || Date.parse(row.expires_at) <= Date.now()) return { authorized: false };
      return { authorized: true, grantId: row.grant_id };
    },
  };
  const authorizeSessionHistoryRead = ({ event, actor, actorSessionId, actorHandoff }) => {
    if (!event || actor?.id !== actorSessionId || actor?.session?.id !== actorSessionId || agentRegistry?.get?.(actorSessionId) !== actor
      || actorHandoff?.agentId !== DEFAULT_ARCHIVE_AGENT_ID || actorSessionId !== actorHandoff?.execution?.sessionId) return null;
    const context = resolveCurrentAgentContext?.({ action: 'context-governance-history-read' });
    if (!context || context.actorId !== actorHandoff.agentId || context.taskId !== actorHandoff.id
      || context.handoffId !== actorHandoff.id || context.sessionId !== actorSessionId
      || context.requestId !== actorHandoff.execution.requestId) return null;
    const assignment = archiveIdentity.run({ employeeId: context.actorId, taskId: context.taskId },
      () => archiveInbox.resolveAssignment({ archiveTaskId: actorHandoff.id, targetHandoffId: event.handoffId }));
    if (!assignment || assignment.queueStatus !== 'acknowledged') return null;
    const grant = historyReadGrants.authorize({ eventId: event.eventId, archiveTaskId: actorHandoff.id,
      archiveEmployeeId: context.actorId, sessionId: event.sessionId, targetEmployeeId: event.employeeId,
      targetTaskId: event.taskId, assignmentId: assignment.assignmentId });
    return grant?.authorized ? { role: 'archive_governance', grantId: grant.grantId, contentReadAuthorized: true,
      targetHandoffId: event.handoffId, targetSessionId: event.sessionId } : null;
  };
  const executionPlatformPreflight = createExecutionPlatformPreflightService({ store, scopedRunners,
    inspectTrustedExecutionScope: inspectOsExecutionScope,
    resolveTrustedPlatformEvidence: resolveOsExecutionEvidence,
    getNativeExecutionReadiness: () => attachedExecutor?.nativeExecutionReadiness?.() ?? null,
    matchNativeSessionSettings: typeof nativeSessionSettings?.matches === 'function'
      ? (settings) => nativeSessionSettings.matches(settings) : null,
    getNativeTextAuthorizationPreflight: async (handoffId) => {
      const status = store.getNativeTextAuthorizationPreflight?.(handoffId) ?? { current: false, status: 'not-authorized' };
      if (!status.current) return status;
      const grant = store.getNativeTextAuthorization(handoffId);
      const handoff = store.getHandoff(handoffId);
      try {
        const route = await extensionProduct.resolveExecutionRoute(handoff.agentId, grant.modelSelection);
        if (route.provider !== grant.provider || route.model !== grant.model) return { current: false, status: 'changed' };
        if (grant.allowArchiveExcerpts) {
          const bindingId = await currentArchiveBinding();
          if (!bindingId || store.getNativeTextArchiveScopeDigest(handoffId, bindingId) !== grant.archiveScopeDigest) {
            return { current: false, status: 'changed' };
          }
        }
        const latestRoute = await extensionProduct.resolveExecutionRoute(handoff.agentId, grant.modelSelection);
        if (latestRoute.provider !== grant.provider || latestRoute.model !== grant.model) return { current: false, status: 'changed' };
        if (grant.allowArchiveExcerpts) {
          const latestBindingId = await currentArchiveBinding();
          if (!latestBindingId || store.getNativeTextArchiveScopeDigest(handoffId, latestBindingId) !== grant.archiveScopeDigest) {
            return { current: false, status: 'changed' };
          }
        }
        const latestStatus = store.getNativeTextAuthorizationPreflight?.(handoffId) ?? { current: false, status: 'not-authorized' };
        const latestGrant = store.getNativeTextAuthorization(handoffId);
        return latestStatus.current && latestGrant?.authorizationId === grant.authorizationId
          ? latestStatus : { current: false, status: latestStatus.status === 'active' ? 'changed' : latestStatus.status };
      } catch { return { current: false, status: 'changed' }; }
    } });
  const unassignedTargetHandoff = createUnassignedTargetHandoffService(store);
  const targetAttributionIntake = createTargetAttributionIntake({ store, unassignedTargetHandoff });
  let getModelRequestStatus = () => null;
  let getDshSessionSettings = () => null;
  let contextGovernance;
  const ceoManualOperations = createCeoManualOperationsService(store, { getModelRequestStatus: () => getModelRequestStatus(),
    getArchiveMaintenanceQueue: () => contextGovernance?.scanRequiredMaintenanceQueue?.() ?? null });
  const topicCandidateHandoff = createTopicCandidateHandoffService(store);
  const publicTopicSearchAuthorization = createPublicTopicSearchAuthorizationService({ store,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner'
      && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL });
  const agentDiscoveryProposals = createAgentDiscoveryProposals({ store,
    readApprovedScope: (selector) => publicTopicSearchAuthorization.readApprovedScope(selector),
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
    getGoalWorkflow: () => goalWorkflow, getContinuation: () => goalWorkflowContinuation });
  let dshScheduleService = null;
  const ceoScheduleAdapter = createCeoScheduleAdapter({ store, scheduleProvider: () => dshScheduleService,
    runPatrol: () => ceoManualOperations.runManualPatrol(),
    getBusinessFingerprint: () => ceoManualOperations.getBusinessFingerprint(),
    validateControlledDelivery: ({ state, delivery, occurrenceId, assertCurrent }) => ceoControlledPatrol?.validateScheduledOccurrence({
      occurrenceId, scheduleId: state.scheduleId, scheduledAt: delivery.scheduledAt }, { assertCurrent }) ?? false,
    enqueuePatrol: () => {
      const snapshot = ceoManualOperations.runManualPatrol();
      const handoff = snapshot?.analysisHandoffId ? store.getHandoff(snapshot.analysisHandoffId) : null;
      if (!handoff) throw new Error('ceo-schedule-patrol-handoff-unavailable');
      return handoff;
    },
    enqueueControlledPatrol: async (input, { assertCurrent, assertAdmissionCurrent, businessFingerprint } = {}) => {
      assertCurrent?.();
      const grantId = ceoScheduleAdapter.getState().controlledGrantId;
      const grant = ceoControlledPatrol?.getGrant(grantId);
      if (!grant || grant.revokedAt || Date.now() >= grant.expiresAt || !['active','exhausted'].includes(grant.status)) {
        try { await ceoScheduleAdapter?.disable?.(); } catch {}
        return { status: 'blocked', reason: 'ceo-controlled-grant-inactive' };
      }
      const result = await ceoControlledPatrol.acceptVerifiedTick(input, { assertCurrent, assertAdmissionCurrent, businessFingerprint });
      if (result.status === 'blocked' && !['ceo-controlled-project-busy','schedule-business-state-changed'].includes(result.reason)) {
        try { await ceoScheduleAdapter.disable(); } catch {}
      }
      return result;
    } });
  const ceoScheduleIntake = sessionController && agentRegistry && defineTool && typeof sessionCwd === 'string'
    ? createCeoScheduleIntake({ store, sessionController, agentRegistry, defineTool, hasNativeToolScope, cwd: sessionCwd, ceoScheduleAdapter })
    : Object.freeze({ prepare: () => ({ status: 'blocked', reason: 'schedule-intake-runtime-unavailable' }), restore: () => ({ status: 'blocked' }),
      dispose() {}, isManagedAgent: () => false, allows: () => false });
  ceoScheduleIntake.restore();
  let goalWorkflowContinuation;
  let taskContinuation;
  let assignedTaskControl;
  let assignedTaskTools = null;
  let attachedExecutor = null;
  let recoveredReworkRunner = null;
  const mapWorkflowAgentContext = (request, base) => {
    const handoff = request?.handoff;
    if (!base || !handoff || base.handoffId !== handoff.id || base.taskId !== handoff.id) return null;
    const actorId = base.actorId;
    const action = request.action?.replace(/^goal-workflow-/u, '');
    if (action === 'target-attribution' || action === 'goal-target-attribution') {
      const target = unassignedTargetHandoff.getTargetForAttributionHandoff(handoff.id);
      return actorId === DEFAULT_CEO_AGENT_ID && target?.current ? { ...base, role: 'ceo' } : null;
    }
    if (action === 'managed-session-choice') return actorId === handoff.agentId ? { ...base, role: 'executor' } : null;
    if (action === 'assigned-goal-task-control') {
      if (actorId !== handoff.agentId) return null;
      const continuationTask = store.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table'
        AND name='workbench_goal_workflow_continuation_tasks'`).get()
        ? store.db.prepare('SELECT role FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoff.id) : null;
      const review = store.db.prepare('SELECT reviewer_agent_id FROM workbench_goal_workflow_reviews WHERE review_handoff_id=?').get(handoff.id);
      const collection = store.db.prepare('SELECT coordinator_agent_id FROM workbench_goal_workflow_collections WHERE task_handoff_id=?').get(handoff.id);
      const actualRole = continuationTask?.role ?? (review?.reviewer_agent_id === actorId
        ? 'reviewer' : collection?.coordinator_agent_id === actorId ? 'ceo' : actorId === DEFAULT_ARCHIVE_AGENT_ID ? 'archive_governance' : 'executor');
      return actualRole === 'executor' ? { ...base, role: actualRole } : null;
    }
    if (action === 'ceo-patrol-read') return actorId === DEFAULT_CEO_AGENT_ID ? { ...base, role: 'ceo' } : null;
    if (action?.startsWith('ceo-controlled-')) return actorId === DEFAULT_CEO_AGENT_ID ? { ...base, role: 'ceo' } : null;
    if (action === 'assign-review') {
      const discoverySubject = request.discoverySubjectId && store.db.prepare(`SELECT manager_agent_id FROM workbench_agent_discovery_review_subjects
        WHERE subject_id=? AND manager_handoff_id=? AND status='awaiting_supervisor'`).get(request.discoverySubjectId, handoff.id);
      if (discoverySubject?.manager_agent_id === actorId && (actorId === handoff.agentId || actorId === DEFAULT_CEO_AGENT_ID)) {
        return { ...base, role: actorId === DEFAULT_CEO_AGENT_ID ? 'ceo' : 'coordinator', parentHandoffId: handoff.id };
      }
    }
    if (action === 'discovery-adoption') {
      return actorId === DEFAULT_CEO_AGENT_ID && handoff.agentId === DEFAULT_CEO_AGENT_ID ? { ...base, role: 'ceo' } : null;
    }
    if (action === 'collect-results' || action === 'assign-review') {
      const assignment = goalWorkflow?.getCollectionAssignment(handoff.id);
      const step = assignment?.current ? goalWorkflow.get(assignment.rootHandoffId)?.steps?.find((item) => item.id === assignment.stepId) : null;
      if (!assignment?.current || actorId !== assignment.coordinatorAgentId || actorId !== DEFAULT_CEO_AGENT_ID
        || action === 'assign-review' && step?.status !== 'submitted') return null;
      return { ...base, role: 'ceo', parentHandoffId: assignment.rootHandoffId, stepId: assignment.stepId,
        attempt: assignment.attempt, resultDigest: assignment.resultDigest };
    }
    if (['plan', 'dispatch', 'assign-review', 'collect-results'].includes(action)) {
      const taskWorkflowAgentId = store.db.prepare("SELECT agent_id FROM workbench_preview_company_role_seeds WHERE role_key='task-workflow'").get()?.agent_id ?? null;
      if (actorId === DEFAULT_CEO_AGENT_ID) return { ...base, role: 'ceo', parentHandoffId: handoff.id };
      if (actorId === handoff.agentId) return { ...base, role: 'coordinator', parentHandoffId: handoff.id };
      if (actorId === taskWorkflowAgentId && taskWorkflowAgentId) return { ...base, role: 'task_workflow', parentHandoffId: handoff.id };
      return null;
    }
    if (action === 'submit') {
      const attempt = goalWorkflow?.getCurrentDispatchedAttempt(handoff.id);
      if (!attempt || attempt.agentId !== actorId) return null;
      return { ...base, role: 'executor', ...attempt, childHandoffId: handoff.id };
    }
    if (action === 'review') {
      const assignment = goalWorkflow?.getReviewAssignment(handoff.id);
      if (!assignment?.current || assignment.reviewerAgentId !== actorId || assignment.sourceAgentId === actorId
        || assignment.sourceSessionId === base.sessionId) return null;
      return { ...base, role: 'reviewer', parentHandoffId: assignment.rootHandoffId, stepId: assignment.stepId,
        attempt: assignment.attempt, resultDigest: assignment.resultDigest, childHandoffId: assignment.sourceHandoffId };
    }
    return base;
  };
  const resolveWorkflowAgentContext = (request) => mapWorkflowAgentContext(request, resolveAgentContext?.(request));
  const resolveAdditionalAgentContext = (request) => {
    const handoff = request?.handoff;
    if (!handoff || !['actorId', 'sessionId', 'requestId'].every((key) => typeof request[key] === 'string' && request[key].trim())) return null;
    return mapWorkflowAgentContext(request, { handoffId: handoff.id, taskId: handoff.id, actorId: request.actorId,
      sessionId: request.sessionId, requestId: request.requestId, projectName: handoff.snapshot.card?.projectName ?? null });
  };
  const workflowDeliverySnapshots = createWorkflowDeliverySnapshots(store);
  goalWorkflow = createGoalWorkflowService(store, { resolveAgentContext: resolveWorkflowAgentContext, nativeSessionSettings,
    inspectFileDelivery: createWorkflowFileDeliveryInspector({ store, nativeSessionSettings, captureFileSnapshot: workflowDeliverySnapshots.capture }),
    captureReworkFiles: (...args) => extensionProduct.captureReworkFiles(...args) });
  const taskAttentionClosures = createTaskAttentionClosureService({ store, getWorkflow: handoffId => goalWorkflow.get(handoffId) });
  const cooperativeArchiveWriter = createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace });
  let taskMemoryService = null;
  const archiveMaintenance = createArchiveMaintenanceService({
    store, archiveWorkspace, writeGuarded: archiveWriter, writeCooperative: cooperativeArchiveWriter,
    resolveBaselineReceipt: (binding) => taskMemoryService?.getProposalBaselineReceipt(binding) ?? null,
    authorizeRoutinePolicyOwner: ({ action, requiredAssurance, scope }) => archiveIdentity.getStore()?.kind === 'owner'
      && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL
      && (['issue', 'list', 'revoke'].includes(action)
        || (action === 'prepare-cooperative-grant' && requiredAssurance === 'cooperative'
          && scope === 'ordinary-markdown-proposal' && ['linux', 'darwin'].includes(process.platform)))
      ? { authorized: true, authorizationRef: LOCAL_OWNER_PRINCIPAL } : null,
    authorizeRoutinePolicyUse: (details) => {
      const identity = archiveIdentity.getStore();
      const operation = identity?.toolOperation;
      const operationMatches = details.action === 'apply'
        ? operation?.operation === 'apply-routine-proposal'
        : details.action === 'list' && ['list-routine-policies', 'apply-routine-proposal'].includes(operation?.operation);
      return identity?.employeeId === DEFAULT_ARCHIVE_AGENT_ID && identity?.taskId
        && operation?.toolName === 'workbench_archive_governance'
        && operationMatches
        && operation?.handoffId === identity.taskId;
    },
    resolveReviewActor: () => {
      const context = resolveCurrentAgentContext?.({ action: 'context-governance-archive-review-packet' });
      return context ? { employeeId: context.actorId, taskId: context.taskId, handoffId: context.handoffId, sessionId: context.sessionId } : null;
    },
    getAcceptedWorkflow: (id) => {
      const workflow = goalWorkflow?.get(id, { persistedRootOnly: true });
      if (!workflow) return null;
      const handoff = store.getHandoff(id);
      if (!handoff) return null;
      const summaryItems = Array.isArray(workflow.steps) && workflow.steps.length <= 20
        ? workflow.steps.map((step) => ({ stepId: step.id, title: typeof step.title === 'string' ? step.title.slice(0, 120) : '',
          summary: typeof step.result?.summary === 'string' && step.result.summary.length <= 500 ? step.result.summary : null })) : null;
      const acceptedSummary = summaryItems?.length === workflow.steps.length && summaryItems.every((step) => step.summary !== null)
        ? JSON.stringify(summaryItems) : null;
      return { id, status: workflow.status, allStepsAccepted: workflow.steps?.length > 0 && workflow.steps.every((step) => step.status === 'accepted'),
        resultDigest: createHash('sha256').update(JSON.stringify(workflow.steps?.map((step) => ({ id: step.id, attempt: step.attempt, result: step.result }))), 'utf8').digest('hex'),
        summary: acceptedSummary, projectName: handoff.snapshot?.card?.projectName ?? null, cardId: handoff.cardId ?? null, authorAgentId: handoff.agentId ?? null };
    },
    getCheckpointArchiveSource: (...args) => contextGovernance?.getCheckpointArchiveSource(...args) ?? null,
  });
  const contextAgentResolver = (request) => request?.action?.startsWith?.('context-governance-') || request?.action?.startsWith?.('session-governance-')
    ? resolveCurrentAgentContext?.(request) ?? null : resolveAgentContext?.(request) ?? null;
  contextGovernance = createContextGovernanceService({ store, archiveMaintenance, resolveAgentContext: contextAgentResolver,
    resolveArchiveAssignment: (args) => archiveInbox.resolveAssignment(args),
    readSessionHistoryPage: (args) => attachedExecutor?.sessionLifecycle?.readGovernanceHistoryPage(args) ?? Promise.reject(new Error('session-history-reader-unavailable')),
    authorizeSessionHistoryRead: (args) => historyReadGrants.authorize(args) });
  const isGovernanceArchiveSource = ({ handoff }) => !handoff || handoff.agentId === DEFAULT_ARCHIVE_AGENT_ID
    || handoff.snapshot?.temporaryAssignment === true
    || Boolean(store.db.prepare('SELECT 1 FROM workbench_ceo_manual_review_handoffs WHERE handoff_id=? LIMIT 1').get(handoff.id))
    || Boolean(store.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(handoff.id))
    || Boolean(store.db.prepare('SELECT 1 FROM preview_archive_maintenance_review_assignments WHERE review_handoff_id=? LIMIT 1').get(handoff.id));
  const archiveMaintenanceDispatch = createArchiveMaintenanceDispatchService({ store,
    scanRequiredMaintenanceQueue: (input) => contextGovernance.scanRequiredMaintenanceQueue(input),
    resolveCurrentArchiveContext: (request) => resolveCurrentAgentContext?.(request) ?? null,
    isGovernanceSource: isGovernanceArchiveSource,
    authorizeOwnerDispatch: ({ action }) => archiveIdentity.getStore()?.kind === 'owner'
      && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL && action === 'dispatch' });
  let goalWorkflowTools = null;
  let managedSessionChoiceTools = null;
  let archiveGovernanceTools = null;
  const extensionProduct = await createDesktopProductExtensions({
    store,
    stateDir,
    archiveWorkspace,
    goalWorkflow,
    goalWorkflowContinuation,
    workflowDeliverySnapshots,
    resolveRuntimePackage,
    getModelCatalog,
    scopedRunners,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner'
      && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
  });
  const modelRouteDigest = (provider, model) => createHash('sha256').update(JSON.stringify({ provider, model }), 'utf8').digest('hex');
  const taskMemoryPromptIdentity = new AsyncLocalStorage();
  const currentArchiveBinding = async () => {
    const location = await archiveWorkspace.getArchiveLocation();
    return location?.identityValid === true && typeof location.bindingId === 'string' && location.bindingId ? location.bindingId : null;
  };
  const validateNativeGrantCurrent = async (context, { requireArchiveScope = false } = {}) => {
    const grant = store.getNativeTextAuthorization(context.handoffId);
    const handoff = store.getHandoff(context.handoffId);
    const promptToolWindow = context.phase === 'tool' && handoff?.execution.status === 'starting'
      && handoff.execution.promptIntentAt && handoff.execution.promptIntentAuthorizationId === grant?.authorizationId;
    const expectedStatus = context.phase === 'prompt' || promptToolWindow ? 'starting' : 'running';
    if (!grant || !['active', 'exhausted'].includes(grant.status) || grant.revokedAt || Date.now() >= grant.expiresAt
      || !handoff || handoff.agentId !== context.employeeId || handoff.execution.status !== expectedStatus
      || handoff.execution.sessionId !== context.sessionId || handoff.execution.requestId !== context.requestId
      || handoff.snapshot.agent?.id !== context.employeeId
      || (context.phase === 'tool' && expectedStatus === 'starting' && !promptToolWindow)) return { authorized: false };
    if (context.phase === 'tool' && resolveNativeTaskRequest({ handoffId: context.handoffId, sessionId: context.sessionId,
      requestId: context.requestId }) !== true) return { authorized: false };
    const profile = store.getEnabledAgentProfile(context.employeeId);
    const currentSelection = store.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(context.employeeId);
    const modelSelection = currentSelection ? { source: 'agent', selection: { provider: currentSelection.provider, model: currentSelection.model } }
      : { source: 'dsh-default', selection: null };
    if (!profile || JSON.stringify(modelSelection) !== JSON.stringify(grant.modelSelection)
      || createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex') !== grant.snapshotDigest
      || createHash('sha256').update(profile.instructions ?? '', 'utf8').digest('hex') !== grant.instructionsDigest) return { authorized: false };
    const route = await extensionProduct.resolveExecutionRoute(context.employeeId, grant.modelSelection);
    const routeDigest = modelRouteDigest(route.provider, route.model);
    if (route.provider !== grant.provider || route.model !== grant.model || routeDigest !== grant.modelRouteDigest) return { authorized: false };
    let bindingId = null;
    if (requireArchiveScope) {
      if (!grant.allowArchiveExcerpts) return { authorized: false };
      bindingId = await currentArchiveBinding();
      if (!bindingId || store.getNativeTextArchiveScopeDigest(context.handoffId, bindingId) !== grant.archiveScopeDigest) return { authorized: false };
    }
    const currentGrant = store.getNativeTextAuthorization(context.handoffId);
    const currentHandoff = store.getHandoff(context.handoffId);
    const currentProfile = store.getEnabledAgentProfile(context.employeeId);
    const currentSelectionRow = store.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(context.employeeId);
    const currentModelSelection = currentSelectionRow ? { source: 'agent', selection: { provider: currentSelectionRow.provider, model: currentSelectionRow.model } }
      : { source: 'dsh-default', selection: null };
    const currentPromptToolWindow = context.phase === 'tool' && currentHandoff?.execution.status === 'starting'
      && currentHandoff.execution.promptIntentAt && currentHandoff.execution.promptIntentAuthorizationId === currentGrant?.authorizationId
      && currentHandoff.execution.promptIntentSessionId === context.sessionId && currentHandoff.execution.promptIntentRequestId === context.requestId;
    const currentExpectedStatus = context.phase === 'prompt' || currentPromptToolWindow ? 'starting' : 'running';
    if (!currentGrant || currentGrant.authorizationId !== grant.authorizationId || currentGrant.revokedAt
      || Date.now() >= currentGrant.expiresAt || !['active', 'exhausted'].includes(currentGrant.status)
      || !currentProfile || !currentHandoff || currentHandoff.agentId !== context.employeeId
      || currentHandoff.snapshot.agent?.id !== context.employeeId || currentHandoff.execution.status !== currentExpectedStatus
      || currentHandoff.execution.sessionId !== context.sessionId || currentHandoff.execution.requestId !== context.requestId
      || JSON.stringify(currentModelSelection) !== JSON.stringify(currentGrant.modelSelection)
      || JSON.stringify(currentModelSelection) !== JSON.stringify(modelSelection)
      || createHash('sha256').update(JSON.stringify(currentHandoff.snapshot), 'utf8').digest('hex') !== currentGrant.snapshotDigest
      || createHash('sha256').update(currentProfile.instructions ?? '', 'utf8').digest('hex') !== currentGrant.instructionsDigest
      || route.provider !== currentGrant.provider || route.model !== currentGrant.model
      || modelRouteDigest(route.provider, route.model) !== currentGrant.modelRouteDigest
      || (requireArchiveScope && (!bindingId || store.getNativeTextArchiveScopeDigest(context.handoffId, bindingId) !== currentGrant.archiveScopeDigest))
      || (context.phase === 'tool' && resolveNativeTaskRequest({ handoffId: context.handoffId, sessionId: context.sessionId,
        requestId: context.requestId }) !== true)) return { authorized: false };
    return { authorized: true, authorizationRef: grant.authorizationId, modelRouteDigest: routeDigest, expiresAt: grant.expiresAt };
  };
  let ceoControlledPatrol = null;
  let ceoLifecyclePatrol = null;
  async function workflowRecoveryPreview(handoffId) {
    const hasStageTask = store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?`).get(handoffId);
    if (!hasStageTask) return null;
    if (!taskContinuation || !goalWorkflowContinuation) throw new Error('goal-workflow-continuation-owner-recovery-unavailable');
    const inspected = await taskContinuation.inspect({ handoffId });
    if (inspected.status !== 'reviewable') throw new Error(inspected.blockedReason ?? 'goal-workflow-continuation-owner-recovery-evidence-unavailable');
    const review = inspected.review;
    const current = store.getNativeTextAuthorization(handoffId);
    if (!current) throw new Error('goal-workflow-continuation-owner-recovery-native-missing');
    const binding = goalWorkflowContinuation.ownerRecoveryBinding(handoffId, { authorizationId: current.authorizationId,
      sourceEvidence: review, allowInactiveNative: true });
    verifyWorkflowFileRecovery(handoffId, binding, current.authorizationId);
    return binding ? { binding, digest: createHash('sha256').update(JSON.stringify(binding), 'utf8').digest('hex') } : null;
  }
  function verifyWorkflowFileRecovery(handoffId, recovery, authorizationId) {
    if (!recovery?.fileTools) return;
    const selection = store.getWorkflowFileRecoverySelection(handoffId, recovery, authorizationId);
    const live = agentRegistry.get(recovery.sessionId);
    const valid = selection && (live ? nativeSessionSettings?.verify?.({ selection, sessionId: recovery.sessionId })
      : store.getOfflineWorkflowFileScope(store.getHandoff(handoffId))?.workflow && nativeSessionSettings?.matches?.(selection));
    if (valid !== true) {
      throw new Error('goal-workflow-continuation-file-recovery-scope-changed');
    }
  }
  async function managedSessionRecoveryPreview(handoffId, forContinuation, continuationSessionMode = 'same-session') {
    const reuse = store.getManagedSessionReuseForHandoff(handoffId);
    if (!forContinuation || reuse?.status !== 'unknown') return null;
    if (!taskContinuation || !managedSessionChoice) throw new Error('managed-session-recovery-unavailable');
    const inspected = await taskContinuation.inspect({ handoffId });
    if (inspected.status !== 'reviewable') throw new Error(inspected.blockedReason ?? 'managed-session-recovery-evidence-unavailable');
    if (continuationSessionMode === 'governed-new-session') {
      const recovery = managedSessionChoice.previewGovernedContinuation({ handoffId, sourceEvidence: inspected.review });
      return { binding: recovery.scope, digest: recovery.digest, grantStatus: recovery.grantStatus,
        grantExpiresAt: recovery.grantExpiresAt, sessionMode: continuationSessionMode };
    }
    if (continuationSessionMode !== 'same-session') throw new Error('managed-session-continuation-mode-invalid');
    const recovery = managedSessionChoice.previewContinuationRecovery({ handoffId, sourceEvidence: inspected.review });
    return { binding: recovery.scope, digest: recovery.digest, grantStatus: recovery.grantStatus,
      grantExpiresAt: recovery.grantExpiresAt, sessionMode: continuationSessionMode };
  }
  let ceoAutomation;
  const nativeTextAuthorization = {
    async preview({ handoffId, forContinuation = false, continuationSessionMode = 'same-session', allowDshFileTools = false }) {
      if (!['same-session','governed-new-session'].includes(continuationSessionMode)
        || !forContinuation && continuationSessionMode !== 'same-session') throw new Error('managed-session-continuation-mode-invalid');
      const handoff = store.getHandoff(handoffId);
      if (!handoff) throw new Error('handoff-not-found');
      if (handoff.snapshot?.ceoPlanScope && (forContinuation || allowDshFileTools
        || !store.isCurrentCeoGoalPlanHandoff(handoffId))) throw new Error('ceo-plan-scope-unavailable');
      if (handoff.snapshot?.ceoStaffingScope && (forContinuation || allowDshFileTools
        || !ceoAutomation?.isCurrentStaffing(handoffId))) throw new Error('ceo-staffing-scope-unavailable');
      const controlledContinuation = forContinuation && isControlledInterruptedHandoff(store, handoffId)
        ? await ceoControlledPatrol?.interruptedContinuationBinding(handoffId) : null;
      const workflowRecovery = forContinuation ? await workflowRecoveryPreview(handoffId) : null;
      const managedRecovery = await managedSessionRecoveryPreview(handoffId, forContinuation, continuationSessionMode);
      if (continuationSessionMode === 'governed-new-session' && !managedRecovery) throw new Error('managed-session-governed-recovery-ineligible');
      const route = await extensionProduct.resolveExecutionRoute(handoff.agentId);
      const archiveBindingId = await currentArchiveBinding();
      const targetAttribution = store.getTargetAttributionScopeForHandoff(handoffId);
      const preview = store.previewNativeTextAuthorization({ handoffId, provider: route.provider, model: route.model,
        archiveBindingId, forContinuation, allowDshFileTools, goalWorkflowRecovery: workflowRecovery?.binding ?? null,
        targetAttributionScopeDigest: targetAttribution?.digest ?? null });
      const dshFileToolsAvailable = preview.dshFileToolsAvailable && !managedRecovery && !controlledContinuation;
      if (allowDshFileTools && !dshFileToolsAvailable) throw new Error('native-dsh-file-tools-unavailable');
      const routeDigest = modelRouteDigest(route.provider, route.model);
      const { previewDigest: _previewDigest, ...previewDto } = preview;
      const archiveExcerptsAvailable = Boolean(archiveBindingId && handoff.cardId && !handoff.snapshot?.archiveRecovery
        && !workflowRecovery?.binding?.fileTools && (!preview.preserveDshFileTools || preview.fileContinuationArchiveAvailable));
      const archiveDocumentPreview = archiveExcerptsAvailable && taskMemoryService && !workflowRecovery?.binding?.controlledWait
        ? await taskMemoryService.previewAllowedDocuments({ handoffId, archiveBindingId, forContinuation })
        : { documents: [], truncated: false };
      return { mode: 'native-text-only', platformIsolationRequired: false,
        physicalScopes: { projectFiles: 'unsupported', terminal: 'unsupported', network: 'unsupported' },
        ...previewDto, modelSelection: route.modelSelection, provider: route.provider, model: route.model, modelRouteDigest: routeDigest,
        controlledContinuation,
        controlledContinuationDigest: controlledContinuation
          ? createHash('sha256').update(JSON.stringify(controlledContinuation), 'utf8').digest('hex') : null,
        goalWorkflowRecovery: workflowRecovery?.binding ?? null,
        goalWorkflowRecoveryDigest: workflowRecovery?.digest ?? null,
        managedSessionRecovery: managedRecovery?.binding ?? null,
        managedSessionRecoveryDigest: managedRecovery?.digest ?? null,
        managedSessionHistoryGrantStatus: managedRecovery?.grantStatus ?? null,
        managedSessionHistoryGrantExpiresAt: managedRecovery?.grantExpiresAt ?? null,
        continuationSessionMode: managedRecovery?.sessionMode ?? 'same-session',
        targetAttributionScope: targetAttribution?.scope ?? null,
        archiveExcerptsAvailable, archiveDocumentPreview,
        dshFileToolsAvailable,
        previewDigestWithoutArchive: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: false }),
        previewDigestWithArchive: preview.previewDigest({ allowArchiveExcerpts: true, allowDshFileTools: false }),
        previewDigestWithoutArchiveWithDshFileTools: dshFileToolsAvailable
          ? preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: true }) : null,
        previewDigestWithArchiveWithDshFileTools: dshFileToolsAvailable
          ? preview.previewDigest({ allowArchiveExcerpts: true, allowDshFileTools: true }) : null };
    },
    async issue(input) {
      const preview = await this.preview({ handoffId: input.handoffId, forContinuation: input.forContinuation === true,
        continuationSessionMode: input.continuationSessionMode ?? 'same-session', allowDshFileTools: input.allowDshFileTools === true });
      const planningScope = store.getHandoff(input.handoffId)?.snapshot;
      if ((planningScope?.ceoPlanScope || planningScope?.ceoStaffingScope) && (input.maxModelRequests !== 1
        || !Number.isFinite(input.expiresAt) || input.expiresAt > Date.now() + 600_000
        || input.allowArchiveExcerpts || !(planningScope.ceoPlanScope ? store.isCurrentCeoGoalPlanHandoff(input.handoffId)
          : ceoAutomation?.isCurrentStaffing(input.handoffId)))) {
        throw new Error('ceo-plan-authorization-changed');
      }
      const controlledContinuationDigest = preview.controlledContinuation
        ? createHash('sha256').update(JSON.stringify(preview.controlledContinuation), 'utf8').digest('hex') : null;
      if (controlledContinuationDigest !== (input.expectedControlledContinuationDigest ?? null)) {
        throw new Error('ceo-controlled-interrupted-recovery-preview-stale');
      }
      const workflowRecoveryDigest = preview.goalWorkflowRecoveryDigest ?? null;
      if (workflowRecoveryDigest !== (input.expectedGoalWorkflowRecoveryDigest ?? null)) {
        throw new Error('goal-workflow-continuation-owner-recovery-preview-stale');
      }
      const managedRecoveryDigest = preview.managedSessionRecoveryDigest ?? null;
      if (managedRecoveryDigest !== (input.expectedManagedSessionRecoveryDigest ?? null)) {
        throw new Error('managed-session-recovery-preview-stale');
      }
      if (input.allowArchiveExcerpts && !preview.archiveExcerptsAvailable) throw new Error('query-question-only-archive-forbidden');
      const expectedPreviewDigest = input.allowDshFileTools === true
        ? input.allowArchiveExcerpts ? preview.previewDigestWithArchiveWithDshFileTools : preview.previewDigestWithoutArchiveWithDshFileTools
        : input.allowArchiveExcerpts ? preview.previewDigestWithArchive : preview.previewDigestWithoutArchive;
      if (input.expectedPreviewDigest !== expectedPreviewDigest) {
        throw new Error('native-text-authorization-preview-stale');
      }
      store.issueNativeTextAuthorization({ ...input, authorizationId: randomUUID(),
        snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest,
        modelSelection: preview.modelSelection, provider: preview.provider, model: preview.model,
        archiveBindingId: input.allowArchiveExcerpts ? await currentArchiveBinding() : null,
        archiveScopeDigest: input.allowArchiveExcerpts ? preview.archiveScopeDigest : null,
        targetAttributionScope: preview.targetAttributionScope,
        targetAttributionScopeDigest: preview.targetAttributionScopeDigest,
        ...(preview.managedSessionRecovery && preview.managedSessionRecovery.sessionMode !== 'governed-new-session'
          ? { managedSessionRecovery: { ...preview.managedSessionRecovery, digest: managedRecoveryDigest } } : {}),
        ...(preview.goalWorkflowRecovery ? { goalWorkflowRecovery: preview.goalWorkflowRecovery } : {}),
        ...(preview.controlledContinuation ? { ceoControlledContinuation: { ...preview.controlledContinuation,
          expectedNativeAuthorizationId: preview.controlledContinuation.nativeAuthorizationId } } : {}) });
      return this.get(input.handoffId);
    },
    get(handoffId) {
      const grant = store.getNativeTextAuthorization(handoffId);
      return grant ? { ...grant, modelRouteDigest: modelRouteDigest(grant.provider, grant.model),
        maxModelRequestsDescription: 'DSH llm/stream dispatch attempts; not a money, token, or provider-internal retry limit.' } : null;
    },
    revoke({ handoffId, authorizationId }) { return store.revokeNativeTextAuthorization(handoffId, authorizationId); },
    async issueWorkflowStageAuthorization({ handoff, grant, participant, goalWorkflowStage, stageModelLimit }) {
      const parent = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(grant.grantId);
      const task = store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoff.id);
      const employee = store.getEnabledAgentProfile(handoff.agentId);
      if (!parent || parent.status !== 'active' || parent.expires_at <= Date.now() || !task
        || task.grant_id !== grant.grantId || task.agent_id !== handoff.agentId || !participant
        || employee?.status !== 'enabled' || createHash('sha256').update(employee.instructions ?? '', 'utf8').digest('hex') !== participant.instructionsDigest) {
        throw new Error('goal-workflow-continuation-native-binding-invalid');
      }
      const route = await extensionProduct.resolveExecutionRoute(handoff.agentId, participant.modelSelection);
      if (route.provider !== participant.provider || route.model !== participant.model
        || JSON.stringify(route.modelSelection) !== JSON.stringify(participant.modelSelection)) throw new Error('goal-workflow-continuation-route-changed');
      const fileTools = grant.policy?.fileTools ?? null;
      const stageAuthorization = { ...goalWorkflowStage, participant };
      const nativePreview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: route.provider, model: route.model,
        archiveBindingId: null, allowDshFileTools: Boolean(fileTools), goalWorkflowStage: stageAuthorization });
      if (nativePreview.instructionsDigest !== participant.instructionsDigest
        || JSON.stringify(nativePreview.modelSelection) !== JSON.stringify(participant.modelSelection)) throw new Error('goal-workflow-continuation-profile-changed');
      return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
        provider: route.provider, model: route.model, modelSelection: nativePreview.modelSelection,
        expectedPreviewDigest: nativePreview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: Boolean(fileTools) }), expiresAt: grant.expiresAt,
        maxModelRequests: stageModelLimit ?? grant.maxModelRequests, allowArchiveExcerpts: false, allowDshFileTools: Boolean(fileTools), archiveBindingId: null, archiveScopeDigest: null,
        snapshotDigest: nativePreview.snapshotDigest, instructionsDigest: nativePreview.instructionsDigest,
        goalWorkflowStage: stageAuthorization });
    },
    async authorizeArchiveExcerptRead(context) {
      return validateNativeGrantCurrent(context, { requireArchiveScope: true });
    },
    async authorizeModelRequest({ attemptId, sessionId, requestId, provider, model }) {
      const binding = store.getNativeModelRequestBinding(sessionId);
      if (!binding) return store.isNativeTextControlledSession(sessionId)
        ? { authorized: false, covered: true } : { authorized: true, covered: false };
      if (binding.requestId !== requestId) return { authorized: false, covered: true };
      const grant = store.getNativeTextAuthorization(binding.handoffId);
      const handoff = store.getHandoff(binding.handoffId);
      if (!grant || !handoff) return { authorized: false, covered: true };
      let currentRoute;
      try { currentRoute = await extensionProduct.resolveExecutionRoute(handoff.agentId, grant.modelSelection); }
      catch { return { authorized: false, covered: true }; }
      if (currentRoute.provider !== provider || currentRoute.model !== model
        || currentRoute.provider !== grant.provider || currentRoute.model !== grant.model) return { authorized: false, covered: true };
      const archiveBindingId = grant?.allowArchiveExcerpts ? await currentArchiveBinding() : null;
      if (grant?.allowArchiveExcerpts && !archiveBindingId) return { authorized: false, covered: true };
      if (handoff.snapshot?.ceoPlanScope && !store.isCurrentCeoGoalPlanHandoff(binding.handoffId)) return { authorized: false, covered: true };
      if (getGitHubTaskEvidence(store, handoff, grant.goalWorkflowStage?.rootHandoffId)?.reason) return { authorized: false, covered: true };
      return store.authorizeNativeModelRequest({ attemptId, sessionId, requestId, provider, model, archiveBindingId });
    },
    async authorizeModelRoute({ handoffId, sessionId, requestId, provider, model }) {
      const grant = store.getNativeTextAuthorization(handoffId);
      const handoff = store.getHandoff(handoffId);
      if (!grant || !handoff) return { authorized: false, covered: true };
      let currentRoute;
      try { currentRoute = await extensionProduct.resolveExecutionRoute(handoff.agentId, grant.modelSelection); }
      catch { return { authorized: false, covered: true }; }
      if (currentRoute.provider !== provider || currentRoute.model !== model
        || currentRoute.provider !== grant.provider || currentRoute.model !== grant.model) return { authorized: false, covered: true };
      const archiveBindingId = grant?.allowArchiveExcerpts ? await currentArchiveBinding() : null;
      if (grant?.allowArchiveExcerpts && !archiveBindingId) return { authorized: false, covered: true };
      if (handoff.snapshot?.ceoPlanScope && !store.isCurrentCeoGoalPlanHandoff(handoffId)) return { authorized: false, covered: true };
      if (getGitHubTaskEvidence(store, handoff, grant.goalWorkflowStage?.rootHandoffId)?.reason) return { authorized: false, covered: true };
      return store.authorizeNativeModelRoute({ handoffId, sessionId, requestId, provider, model, archiveBindingId });
    },
    async authorizeToolOperation(input) {
      if(store.isReservedReviewReworkHandoff(input.handoffId)) {
        try {
          const proof=store.validateRecoveredReworkTask({handoffId:input.handoffId,sessionId:input.sessionId,requestId:input.requestId});
          const handoff=store.getHandoff(input.handoffId);
          if(!proof || handoff?.agentId!==input.employeeId || input.toolName!=='workbench_manage_goal_workflow'
            || !(proof.role==='reviewer'?['read','review']:['read']).includes(input.operation)) return false;
          const checked=await validateNativeGrantCurrent({...input,phase:'tool'});
          const after=store.validateRecoveredReworkTask({handoffId:input.handoffId,sessionId:input.sessionId,requestId:input.requestId});
          return checked.authorized===true && checked.authorizationRef===proof.authorizationId && after?.authorizationId===proof.authorizationId;
        } catch {return false;}
      }
      const controlled = store.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(input.handoffId);
      if (controlled && (!ceoControlledPatrol || !(await ceoControlledPatrol.authorizeTaskAccess({ handoffId: input.handoffId,
        sessionId: input.sessionId, requestId: input.requestId })))) return false;
      const handoff = store.getHandoff(input.handoffId);
      const query = handoff?.snapshot?.purpose === 'query';
      const grant = store.getNativeTextAuthorization(input.handoffId);
      const name = input.toolName;
      const workflowTool = name === 'workbench_manage_goal_workflow';
      const targetOperation = workflowTool && ['inspect-target', 'attribute-target'].includes(input.operation);
      let targetAttribution = null;
      if (workflowTool && handoff) {
        try { targetAttribution = unassignedTargetHandoff.getTargetForAttributionHandoff(handoff.id); }
        catch { return false; }
      }
      if (!grant && (targetAttribution || targetOperation)) return false;
      const discoveryOperation = workflowTool
        && ['read-discovery-context','submit-topic-proposal','submit-github-proposal','read-discovery-proposal','submit-discovery-recommendation',
          'read-discovery-subject','screen-discovery-subject','read-discovery-review-packet','capture-discovery-review-result','adopt-discovery-subject',
          'activate-discovery-adoption','create-discovery-rework-task'].includes(input.operation);
      if (discoveryOperation && !grant) return !query
        && ['submit-topic-proposal','submit-github-proposal','read-discovery-proposal','submit-discovery-recommendation'].includes(input.operation)
        && handoff?.execution.status === 'running' && handoff.agentId === input.employeeId
        && handoff.execution.sessionId === input.sessionId && handoff.execution.requestId === input.requestId;
      if (!grant) return !query;
      const promptToolWindow = handoff?.execution.status === 'starting' && handoff.execution.promptIntentAt
        && handoff.execution.promptIntentAuthorizationId === grant.authorizationId;
      if (!['active','exhausted'].includes(grant.status) || grant.revokedAt || Date.now() >= grant.expiresAt
        || !handoff || handoff.agentId !== input.employeeId || handoff.execution.sessionId !== input.sessionId
        || handoff.execution.requestId !== input.requestId
        || !(handoff.execution.status === 'running' || promptToolWindow)) return false;
      const context = await validateNativeGrantCurrent({ ...input, phase: 'tool' });
      if (!context.authorized) return false;
      if (grant.allowArchiveExcerpts && !(await this.authorizeArchiveExcerptRead({ ...input, phase: 'tool' })).authorized) return false;
      const continuationTask = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()
        ? store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoff.id) : null;
      if (continuationTask) {
        if (!store.isGoalWorkflowContinuationTaskValid(continuationTask, handoff, grant, { allowBudgetExhausted: true })) return false;
        if (input.handoffId !== handoff.id) return false;
        if (grant.goalWorkflowStage?.toolFreeExecutor) return false;
        if (grant.goalWorkflowStage?.recoveredTextRework) {
          return workflowTool && ['read','ask-owner','wait-external'].includes(input.operation);
        }
        const pendingDecision = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_decisions'").get()
          ? store.db.prepare(`SELECT 1 FROM workbench_goal_workflow_decisions WHERE task_handoff_id=? AND task_request_id=?
            AND source_execution_request_id=? AND source_authorization_id=? AND session_id=? AND status='pending_user' LIMIT 1`)
            .get(handoff.id, continuationTask.request_id, handoff.execution.requestId, grant.authorizationId, handoff.execution.sessionId) : null;
        if (pendingDecision) return name === 'workbench_manage_goal_workflow'
          && ['read','ask-owner','wait-external'].includes(input.operation);
        if (name === 'workbench_propose_os_action') return continuationTask.role === 'executor' && input.operation === 'propose'
          && input.handoffId === handoff.id && input.employeeId === handoff.agentId
          && input.sessionId === handoff.execution.sessionId && input.requestId === handoff.execution.requestId;
        if (name === 'workbench_control_assigned_goal_task') {
          return continuationTask.role === 'executor' && ['list','start','read-result'].includes(input.operation);
        }
        if (name !== 'workbench_manage_goal_workflow') return false;
        return continuationTask.role === 'reviewer'
          ? ['read','review'].includes(input.operation)
          : ['read','suggest'].includes(input.operation)
            || continuationTask.role === 'executor'
              && !(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_agent_discovery_review_subjects'").get()
                && store.db.prepare(`SELECT 1 FROM workbench_agent_discovery_review_subjects WHERE adoption_handoff_id=? LIMIT 1`).get(handoff.id))
              && ['read-discovery-context','submit-topic-proposal','submit-github-proposal','read-discovery-proposal',
                'submit-discovery-recommendation'].includes(input.operation)
            || input.operation === 'read-discovery-subject' && continuationTask.role === 'executor'
              && continuationTask.pending_only === 0 && continuationTask.activation_state === 'started'
              && Boolean(store.db.prepare(`SELECT 1 FROM workbench_agent_discovery_review_subjects subject
                JOIN workbench_goal_workflow_continuation_tasks task ON task.handoff_id=subject.adoption_handoff_id
                JOIN workbench_goal_workflow_continuations continuation ON continuation.grant_id=task.grant_id
                WHERE subject.status='adopted_pending' AND subject.adoption_handoff_id=?
                  AND (? IS NULL OR subject.subject_id=?)
                  AND task.request_id=? AND task.root_handoff_id=? AND task.step_id=? AND task.agent_id=?
                  AND continuation.status='active' AND continuation.expires_at>?`).get(handoff.id,
                    typeof input.subjectId === 'string' ? input.subjectId : null,
                    typeof input.subjectId === 'string' ? input.subjectId : null, continuationTask.request_id,
                    continuationTask.root_handoff_id, continuationTask.step_id, handoff.agentId, Date.now()))
            || continuationTask.role === 'executor' && ['ask-owner','wait-external'].includes(input.operation);
      }
      if (name === 'workbench_save_task_checkpoint') return input.action === 'context-governance-checkpoint';
      if (name === 'workbench_task_handoff') return ['context-governance-checkpoint', 'context-governance-rotation'].includes(input.action);
      if (name === 'workbench_session_state' || name === 'workbench_session_switch_status') return input.action === 'context-governance-checkpoint';
      if (name === 'workbench_request_session_switch') return input.action === 'context-governance-rotation';
      if (query) return false;
      if (name === 'workbench_propose_os_action') return input.operation === 'propose'
        && input.handoffId === handoff.id && input.employeeId === handoff.agentId
        && input.sessionId === handoff.execution.sessionId && input.requestId === handoff.execution.requestId;
      if (name === 'workbench_choose_managed_session') {
        return ['list', 'choose-new', 'choose-reuse'].includes(input.operation) && input.handoffId === handoff.id
          && input.employeeId === handoff.agentId && input.sessionId === handoff.execution.sessionId
          && input.requestId === handoff.execution.requestId;
      }
      if (name === 'workbench_control_assigned_goal_task') {
        return ['list','start','read-result'].includes(input.operation)
          && input.handoffId === handoff.id && input.employeeId === handoff.agentId
          && input.sessionId === handoff.execution.sessionId && input.requestId === handoff.execution.requestId;
      }
      if (workflowTool) {
        if (targetAttribution || targetOperation || grant.targetAttributionScopeDigest) {
          if (!targetOperation || !targetAttribution?.current || input.employeeId !== DEFAULT_CEO_AGENT_ID
            || handoff.agentId !== DEFAULT_CEO_AGENT_ID) return false;
          try {
            const liveScope = store.getTargetAttributionScopeForHandoff(handoff.id);
            return Boolean(liveScope)
              && grant.targetAttributionScopeDigest === liveScope.digest
              && JSON.stringify(grant.targetAttributionScope) === JSON.stringify(liveScope.scope);
          } catch { return false; }
        }
        if (['read-staffing-candidates','recheck-staffing-candidate','submit-staffing-proposal'].includes(input.operation))
          return !controlled && staffingTemplates.allows(input);
        if (input.operation === 'plan') return !controlled && input.employeeId === DEFAULT_CEO_AGENT_ID
          && handoff.agentId === DEFAULT_CEO_AGENT_ID && input.handoffId === handoff.id
          && !handoff.snapshot?.temporaryAssignment && !goalWorkflow?.get(handoff.id);
        if (input.operation === 'review' && input.handoffId === handoff.id) {
          const assignment = goalWorkflow?.getReviewAssignment(handoff.id);
          return assignment?.current === true && assignment.reviewerAgentId === input.employeeId
            && assignment.sourceAgentId !== input.employeeId;
        }
        if (!['read','suggest','read-topic-candidate','read-ceo-patrol','read-discovery-context','submit-topic-proposal','submit-github-proposal',
          'read-discovery-proposal','submit-discovery-recommendation','screen-discovery-subject','read-discovery-review-packet',
          'read-discovery-subject','capture-discovery-review-result','adopt-discovery-subject','activate-discovery-adoption','create-discovery-rework-task'].includes(input.operation)) return false;
        return input.handoffId === handoff.id;
      }
      if (name === 'workbench_task_memory') return ['list','read','search'].includes(input.operation);
      if (name === 'workbench_ceo_controlled_patrol') return ['read-project-state','dispatch-required-archive-maintenance'].includes(input.operation)
        && input.employeeId === DEFAULT_CEO_AGENT_ID && input.handoffId === handoff.id;
      if (name === 'workbench_archive_governance') {
        const archiveOperations = new Set(['inbox-receive', 'inbox-list', 'inbox-get', 'inbox-claim', 'inbox-acknowledge', 'inbox-reconcile',
          'scan-session-events', 'scan-maintenance-queue', 'list-maintenance-dispatch', 'acknowledge-maintenance-dispatch',
          'read-assigned-source', 'read-session-history', 'assess-session-event', 'assess-maintenance-outcome',
          'create-maintenance-proposal', 'list-routine-policies', 'apply-routine-proposal']);
        if (input.operation === 'read-review-packet') return grant.allowArchiveExcerpts === true && input.handoffId === handoff.id;
        if (!archiveOperations.has(input.operation) || input.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || input.handoffId !== handoff.id) return false;
        if (['scan-session-events', 'scan-maintenance-queue'].includes(input.operation)
          && (typeof handoff.snapshot?.card?.projectName !== 'string' || !handoff.snapshot.card.projectName.trim())) return false;
        return true;
      }
      return false;
    },
    isFileToolSummaryCurrent({ handoffId, sessionId, requestId, authorizationId, employeeId, toolName } = {}) {
      try {
        if(store.isReservedReviewReworkHandoff(handoffId)) {
          const proof=store.validateRecoveredReworkTask({handoffId,sessionId,requestId,toolName});
          const handoff=store.getHandoff(handoffId),choice=store.getManagedSessionExecutionChoice(handoffId),settings=choice?.nativeSessionSettings;
          if(!proof || handoff?.agentId!==employeeId || proof.authorizationId!==authorizationId
            || !['starting','running'].includes(handoff.execution.status) || choice?.mode!=='new' || choice.nativeSessionSettingsInvalid
            || choice.nativeAuthorizationId!==authorizationId || settings?.nativeAuthorizationId!==authorizationId
            || !['read','write','edit'].includes(toolName) || toolName!=='read' && settings?.presetSpec?.sandbox==='read-only'
            || proof.role==='reviewer' && settings?.presetSpec?.sandbox!=='read-only') return false;
          const selected=proof.workspaceSelection;
          const expectedPreset=proof.role==='reviewer'?{permissionPreset:'read-only',presetSpec:{sandbox:'read-only',approval:'ask'}}:selected;
          return settings.permissionPreset===expectedPreset.permissionPreset && JSON.stringify(settings.presetSpec)===JSON.stringify(expectedPreset.presetSpec)
            && settings.workspaceId===selected.workspaceId && settings.workspacePath===selected.workspacePath
            && settings.workspaceCanonicalPath===selected.workspaceCanonicalPath
            && nativeSessionSettings?.matches?.(selected)===true
            && nativeSessionSettings?.verify?.({selection:settings,sessionId})===true;
        }
        const grant = store.getNativeTextAuthorization(handoffId);
        const handoff = store.getHandoff(handoffId);
        const profile = store.getEnabledAgentProfile(employeeId);
        const currentSelection = store.db.prepare('SELECT provider_id AS provider,model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(employeeId);
        const modelSelection = currentSelection ? { source: 'agent', selection: { provider: currentSelection.provider, model: currentSelection.model } }
          : { source: 'dsh-default', selection: null };
        const hasWorkflowTable = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get();
        const workflowTask = hasWorkflowTable && store.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=? LIMIT 1').get(handoffId);
        const directReview = !workflowTask && grant?.allowDshFileTools && goalWorkflow?.getReviewAssignment(handoffId);
        if (directReview) {
          if (toolName !== 'read' || !directReview.current || directReview.reviewerAgentId !== employeeId) return false;
          const selected = store.getManagedSessionExecutionChoice(handoffId)?.nativeSessionSettings;
          const source = store.getManagedSessionExecutionChoice(directReview.sourceHandoffId)?.nativeSessionSettings;
          if (selected?.presetSpec?.sandbox !== 'read-only' || !selected.workspaceCanonicalPath
            || selected.workspaceId !== source?.workspaceId || selected.workspaceCanonicalPath !== source?.workspaceCanonicalPath) return false;
        }
        const continuationTask = workflowTask && store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId);
        const stage = grant?.goalWorkflowStage ?? null;
        const parent = continuationTask && store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(continuationTask.grant_id);
        const workflowTaskCurrent = continuationTask && store.isGoalWorkflowContinuationTaskValid(continuationTask, handoff, grant,
          { allowBudgetExhausted: true });
        let workflowFileTools = null;
        try { workflowFileTools = (parent && JSON.parse(parent.policy_json).fileTools) ?? null; } catch {}
        const fileSelection = workflowFileTools?.selection;
        const choice = continuationTask && store.getManagedSessionExecutionChoice(handoffId);
        const settings = choice?.nativeSessionSettings;
        const reviewOnly = continuationTask?.role === 'reviewer';
        const expectedFilePreset = reviewOnly ? 'read-only' : fileSelection?.permissionPreset;
        const expectedFileSpec = reviewOnly ? { sandbox: 'read-only', approval: 'ask' } : fileSelection?.presetSpec;
        const roleAllowsFileTool = continuationTask?.role === 'reviewer' ? toolName === 'read'
          : ['read','write','edit'].includes(toolName) && (toolName === 'read' || settings?.presetSpec?.sandbox !== 'read-only');
        const workflowFileToolCurrent = Boolean(continuationTask && workflowTaskCurrent && stage && grant?.allowDshFileTools === true
          && stage.grantId === continuationTask.grant_id && stage.rootHandoffId === continuationTask.root_handoff_id
          && stage.requestId === continuationTask.request_id && stage.stepId === continuationTask.step_id
          && stage.role === continuationTask.role && stage.agentId === continuationTask.agent_id
          && !grant.revokedAt && ['active','exhausted'].includes(grant.status) && Date.now() < grant.expiresAt
          && JSON.stringify(stage.fileTools) === JSON.stringify(workflowFileTools)
          && typeof fileSelection?.workspaceCanonicalPath === 'string'
          && roleAllowsFileTool
          && settings?.workspaceId === fileSelection.workspaceId && settings?.workspacePath === fileSelection.workspacePath
          && settings?.workspaceCanonicalPath === fileSelection.workspaceCanonicalPath
          && settings?.permissionPreset === expectedFilePreset
          && JSON.stringify(settings?.presetSpec) === JSON.stringify(expectedFileSpec)
          && choice?.nativeAuthorizationId === authorizationId && settings?.nativeAuthorizationId === authorizationId);
        const hasControlledTable = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_ceo_controlled_occurrences'").get();
        const controlledTask = hasControlledTable && store.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(handoffId);
        return Boolean(grant?.authorizationId === authorizationId && grant.allowDshFileTools === true
          && ['active', 'exhausted'].includes(grant.status) && !grant.revokedAt && Date.now() < grant.expiresAt
          && handoff?.agentId === employeeId && handoff.snapshot?.agent?.id === employeeId
          && handoff.execution.status === 'running' && handoff.execution.sessionId === sessionId && handoff.execution.requestId === requestId
          && (!workflowTask || workflowFileToolCurrent) && !controlledTask && profile
          && JSON.stringify(modelSelection) === JSON.stringify(grant.modelSelection)
          && createHash('sha256').update(JSON.stringify(handoff.snapshot), 'utf8').digest('hex') === grant.snapshotDigest
          && createHash('sha256').update(profile.instructions ?? '', 'utf8').digest('hex') === grant.instructionsDigest);
      } catch { return false; }
    },
    async authorizeFileTool({ handoffId, sessionId, requestId, authorizationId, employeeId, toolName } = {}) {
      if (!this.isFileToolSummaryCurrent({ handoffId, sessionId, requestId, authorizationId, employeeId, toolName })) return false;
      const result = await validateNativeGrantCurrent({ handoffId, sessionId, requestId, employeeId, phase: 'tool' });
      return result.authorized === true && result.authorizationRef === authorizationId
        && this.isFileToolSummaryCurrent({ handoffId, sessionId, requestId, authorizationId, employeeId, toolName });
    },
  };
  goalWorkflowContinuation = createGoalWorkflowContinuation({ store, workflow: goalWorkflow,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
    workspaceMatches: (selection) => nativeSessionSettings?.matches?.(selection) === true,
    getRememberedWorkspace: cardId => projectWorkspace?.get(cardId),
    resolveRoute: (agentId) => extensionProduct.resolveExecutionRoute(agentId),
    issueNativeAuthorization: (input) => nativeTextAuthorization.issueWorkflowStageAuthorization(input),
    resumeControlledWait: (input) => taskContinuation?.continueGoalWorkflowControlledWait(input)
      ?? { status: 'blocked', blockedReason: 'goal-workflow-controlled-wait-resume-unavailable' },
    startHandoff: (handoffId) => {
      if (!attachedExecutor) throw new Error('goal-workflow-continuation-executor-unavailable');
      return attachedExecutor.start(handoffId);
    } });
  let reworkClosing=null;
  const reworkDependencies={store,workflow:goalWorkflow,
    isOwnerAction:()=>!reworkClosing && archiveIdentity.getStore()?.kind==='owner' && archiveIdentity.getStore()?.actorId===LOCAL_OWNER_PRINCIPAL,
    workspaceMatches:selection=>nativeSessionSettings?.matches?.(selection)===true,
    resolveRoute:agentId=>extensionProduct.resolveExecutionRoute(agentId)};
  const reworkPreview=createRecoveredReviewRework(reworkDependencies);
  const reworkState=createRecoveredReviewReworkState(reworkDependencies);
  const reworkApproval=createRecoveredReviewReworkApproval(reworkDependencies);
  const reworkReservation=createRecoveredReviewReworkReservation(reworkDependencies);
  const reworkActivationPreview=createRecoveredReviewReworkActivationPreview(reworkDependencies);
  const reworkRevocation=createRecoveredReviewReworkRevocation(reworkDependencies);
  const reworkActivation=createRecoveredReviewReworkActivation({...reworkDependencies,updateMaintenance,runClaimed:input=>{
    if(!recoveredReworkRunner) throw new Error('rework-host-runner-unavailable');
    return archiveIdentity.run({kind:'agent',actorId:input.handoff.agentId},()=>recoveredReworkRunner.runClaimed(input));
  }});
  const closeRecoveredRework=()=>reworkClosing??=(async()=>{
    const closing=reworkActivation.close();
    const outcomes=await Promise.allSettled([closing,recoveredReworkRunner?.close()]);
    const failed=outcomes.find(outcome=>outcome.status==='rejected');if(failed)throw failed.reason;
  })();
  const reworkInput=(args,keys)=>{
    if(args.length!==1 || !hasExactKeys(args[0],keys)) throw new Error('rework-owner-action-input-invalid');
    return args[0];
  };
  const reworkActions={
    getRecoveredReviewReworkState(...args){return reworkState.getState(reworkInput(args,['handoffId','stepId']));},
    getRecoveredReviewReworkStates(...args){return reworkState.getStates(reworkInput(args,['handoffId','stepIds']));},
    previewRecoveredReviewRework(...args){return reworkPreview.preview(reworkInput(args,['handoffId','stepId']));},
    approveRecoveredReviewRework(...args){return reworkApproval.approve(reworkInput(args,['handoffId','stepId','requestId','expectedPreviewDigest','executorModelRequests','reviewerModelRequests','expiresAt']));},
    reserveRecoveredReviewRework(...args){return reworkReservation.reserveApprovedRework(reworkInput(args,['receiptId']));},
    previewRecoveredReviewReworkActivation(...args){return reworkActivationPreview.previewReservedReworkActivation(reworkInput(args,['receiptId']));},
    activateRecoveredReviewRework(...args){
      const input=reworkInput(args,['receiptId','expectedActivationPreviewDigest','confirmed']);
      if(reworkClosing) throw new Error('rework-host-closed');
      if(!recoveredReworkRunner) throw new Error('rework-host-runner-unavailable');
      return reworkActivation.activate(input);
    },
    async revokeRecoveredReviewRework(...args){
      const input=reworkInput(args,['receiptId','reason']);
      const result=await reworkRevocation.revoke(input);
      // The durable revocation closes all future gates before attempting local watcher cancellation.
      await recoveredReworkRunner?.abortReceipt(input.receiptId);
      return result;
    }
  };
  const goalWorkflowChangeDriver = createGoalWorkflowChangeDriver({ store,
    readState: (handoffId) => goalWorkflowContinuation.getChangeState(handoffId),
    onChange: (handoffId) => goalWorkflowContinuation.onTerminal(handoffId) });
  const processGoalWorkflowChange = async (handoffId, { terminalKind = null, terminalDiagnostic = null } = {}) => {
    const state = goalWorkflowContinuation.getChangeState(handoffId);
    if (!state) return goalWorkflowContinuation.onTerminal(handoffId);
    if (terminalKind === 'failed' && state.executionStatus === 'failed') {
      let controlledWaitEvidence = null;
      if (taskContinuation) {
        const verified = await taskContinuation.verifyGoalWorkflowControlledWait({ handoffId });
        if (verified.status === 'verified') controlledWaitEvidence = verified.review;
      }
      await goalWorkflowContinuation.onTerminal(handoffId, { reliableTerminal: true, terminalDiagnostic, controlledWaitEvidence });
      await goalWorkflowChangeDriver.notify(handoffId);
      await goalWorkflowChangeDriver.flush();
      return goalWorkflowContinuation.get(state.rootHandoffId);
    }
    if (state.executionStatus === 'interrupted' && state.blockedReason === 'stage-result-unknown') {
      await goalWorkflowContinuation.onTerminal(handoffId, { terminalDiagnostic });
      await goalWorkflowChangeDriver.notify(handoffId);
      await goalWorkflowChangeDriver.flush();
      return goalWorkflowContinuation.get(state.rootHandoffId);
    }
    if (['failed','cancelled'].includes(state.executionStatus) && state.taskStatus !== 'unknown') {
      await goalWorkflowContinuation.onTerminal(handoffId, { terminalDiagnostic });
      await goalWorkflowChangeDriver.notify(handoffId);
      await goalWorkflowChangeDriver.flush();
      return goalWorkflowContinuation.get(state.rootHandoffId);
    }
    await goalWorkflowChangeDriver.notify(handoffId);
    await goalWorkflowChangeDriver.flush();
    return goalWorkflowContinuation.get(state.rootHandoffId);
  };
  assignedTaskControl = createAssignedTaskControlService({ store, goalWorkflow,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner'
      && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
    queueSelectedHandoff: ({ handoffId, consumeForQueue }) => {
      if (!attachedExecutor) throw new Error('assigned-task-executor-unavailable');
      return attachedExecutor.enqueueAssignedGoalTask(handoffId, consumeForQueue);
    },
    recordGoalWorkflowResult: (evidence) => goalWorkflow.captureAssignedTaskResult(evidence),
  });
  const controlledMaintenanceScans = new Map();
  const controlledArchiveDispatch = createArchiveMaintenanceDispatchService({ store,
    scanRequiredMaintenanceQueue: ({ projectName }) => {
      const scanned = contextGovernance.scanRequiredMaintenanceQueue({ limit: 500, projectName });
      if (scanned?.ready !== true || !Array.isArray(scanned.items)) {
        controlledMaintenanceScans.set(projectName, { ready: false, items: [] });
        return { ready: false, items: [] };
      }
      const eligible = scanned.items.filter((item) => ['pending-assessment','maintenance-required','assessment-stale'].includes(item.status)
        && !isGovernanceArchiveSource({ handoff: store.getHandoff(item.handoffId) }));
      controlledMaintenanceScans.set(projectName, { ...scanned, items: eligible });
      return { ...scanned, items: eligible };
    },
    resolveCurrentArchiveContext: (request) => resolveCurrentAgentContext?.(request) ?? null,
    isGovernanceSource: isGovernanceArchiveSource,
  });
  const ceoControlledScope = async ({ projectName, cardId, agentId, modelSelection, dataScope }) => {
    store.requireActiveCard(cardId);
    const card = store.getCard(cardId);
    const profile = store.getEnabledAgentProfile(agentId);
    if (!card || card.projectName !== projectName || !profile || agentId !== DEFAULT_CEO_AGENT_ID) throw new Error('ceo-controlled-project-binding-invalid');
    const route = await extensionProduct.resolveExecutionRoute(agentId, modelSelection);
    const archiveBindingId = dataScope?.allowArchiveExcerpts === true ? await currentArchiveBinding() : null;
    const scope = archiveBindingId
      ? store.getNativeTextArchiveScopeForCard({ cardId, agentId, archiveBindingId })
      : null;
    if (dataScope?.allowArchiveExcerpts === true && !scope) throw new Error('ceo-controlled-archive-scope-unavailable');
    return { projectName, cardId, agentId, provider: route.provider, model: route.model,
      modelSelection: route.modelSelection, dataScope: scope
        ? { allowArchiveExcerpts: true, archiveBindingId, archiveScopeDigest: scope.archiveScopeDigest }
        : { allowArchiveExcerpts: false, archiveBindingId: null, archiveScopeDigest: null } };
  };
  ceoControlledPatrol = createCeoControlledPatrolService({ store,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL
      ? { authorized: true, actorId: LOCAL_OWNER_PRINCIPAL } : null,
    verifyScheduledOccurrence: async ({ occurrenceId, scheduleId, scheduledAt }) => {
      const state = ceoScheduleAdapter.getState();
      if (!state.enabled || state.scheduleId !== scheduleId || !state.controlledGrantId || !state.controlledProjectName
        || !state.controlledEnabledAt || Date.parse(scheduledAt) < Date.parse(state.controlledEnabledAt)) return null;
      const schedule = dshScheduleService;
      if (!schedule || typeof schedule.catalog !== 'function') return null;
      const catalog = await schedule.catalog();
      const binding = ceoScheduleAdapter.getState();
      if (!binding.enabled || binding.scheduleId !== scheduleId || binding.controlledGrantId !== state.controlledGrantId
        || binding.controlledProjectName !== state.controlledProjectName || !Array.isArray(catalog)) return null;
      const row = catalog.find((item) => item.id === scheduleId && item.sessionId === binding.intakeSessionId && item.status === 'active');
      const deliveries = Array.isArray(row?.lastDelivery) ? row.lastDelivery : [row?.lastDelivery];
      const matching = deliveries.filter((item) => item?.scheduledAt === scheduledAt
        && createHash('sha256').update(`${scheduleId}:${item.messageId}`).digest('hex') === occurrenceId);
      const grant = ceoControlledPatrol?.getGrant(binding.controlledGrantId);
      if (matching.length !== 1 || !grant || grant.projectName !== binding.controlledProjectName
        || Date.parse(scheduledAt) < Date.parse(grant.issuedAt)) return null;
      return { verified: true, occurrenceId, scheduleId, scheduledAt, projectName: binding.controlledProjectName,
        grantId: binding.controlledGrantId };
    },
    resolveFrozenScope: ceoControlledScope,
    issueTaskNativeAuthorization: async ({ handoff, grant, expiresAt, maxModelRequests, assertCurrent = () => {} }) => {
      assertCurrent();
      const route = await extensionProduct.resolveExecutionRoute(handoff.agentId, grant.modelSelection);
      assertCurrent();
      if (route.provider !== grant.provider || route.model !== grant.model
        || JSON.stringify(route.modelSelection) !== JSON.stringify(grant.modelSelection)) throw new Error('ceo-controlled-model-route-changed');
      const archiveBindingId = grant.dataScope.allowArchiveExcerpts ? grant.dataScope.archiveBindingId : null;
      const nativePreview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: grant.provider, model: grant.model, archiveBindingId });
      const allowArchiveExcerpts = grant.dataScope.allowArchiveExcerpts;
      if (allowArchiveExcerpts && nativePreview.archiveScopeDigest !== grant.dataScope.archiveScopeDigest) throw new Error('ceo-controlled-native-archive-scope-changed');
      assertCurrent();
      store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(), provider: grant.provider, model: grant.model,
        modelSelection: nativePreview.modelSelection,
        expectedPreviewDigest: nativePreview.previewDigest({ allowArchiveExcerpts }), expiresAt, maxModelRequests,
        allowArchiveExcerpts, archiveBindingId, archiveScopeDigest: allowArchiveExcerpts ? nativePreview.archiveScopeDigest : null,
        snapshotDigest: nativePreview.snapshotDigest, instructionsDigest: nativePreview.instructionsDigest });
    },
    authorizeNativeRequest: (input) => nativeTextAuthorization.authorizeModelRequest(input),
    enqueueHandoff: async ({ handoff }) => {
      if (!attachedExecutor || typeof attachedExecutor.start !== 'function') throw new Error('ceo-controlled-executor-unavailable');
      await attachedExecutor.start(handoff.id);
      return true;
    },
    verifyCEORequest: async ({ parentHandoffId, sessionId, requestId }) => {
      const handoff = store.getHandoff(parentHandoffId);
      if (!handoff || handoff.execution?.sessionId !== sessionId || handoff.execution?.requestId !== requestId) return false;
      let context;
      try { context = resolveAgentContext?.({ action: 'ceo-controlled-dispatch', handoff }); } catch { return false; }
      return context?.actorId === DEFAULT_CEO_AGENT_ID && context?.role === 'ceo' && context.handoffId === parentHandoffId
        && context.taskId === parentHandoffId && context.sessionId === sessionId && context.requestId === requestId;
    },
    dispatchRequiredArchiveMaintenance: async ({ projectName }) => {
      const result = controlledArchiveDispatch.scanAndDispatch({ projectName, limit: 500, createLimit: 1, continueScanning: true });
      const lastControlledMaintenanceScan = controlledMaintenanceScans.get(projectName);
      if (!lastControlledMaintenanceScan || lastControlledMaintenanceScan.ready !== true) return { status: 'blocked', reason: 'archive-maintenance-queue-unavailable' };
      if (!lastControlledMaintenanceScan.items.some((item) => ['pending-assessment','maintenance-required','assessment-stale'].includes(item.status))) {
        return lastControlledMaintenanceScan.items.length
          ? { status: 'blocked', reason: 'archive-maintenance-items-not-currently-dispatchable' }
          : { status: 'no_work', reason: 'no-required-archive-maintenance-items' };
      }
      const item = result.items?.find((candidate) => candidate.created && candidate.assignment?.assignmentId && candidate.assignment.archiveHandoffId);
      if (item?.assignment?.assignmentId && item.assignment.archiveHandoffId) {
        return { assignmentId: item.assignment.assignmentId, handoffId: item.assignment.archiveHandoffId };
      }
      const blocked = result.items?.find((candidate) => candidate.blockedReason);
      return blocked ? { status: 'blocked', reason: blocked.blockedReason }
        : { status: 'no_work', reason: 'no-new-required-archive-maintenance-items' };
    },
  });
  ceoLifecyclePatrol = createCeoLifecyclePatrol({ store,
    getGrant: (grantId) => ceoControlledPatrol.getGrant(grantId),
    getBusinessFingerprint: () => ceoManualOperations.getBusinessFingerprint(),
    runControlledTick: ceoControlledPatrol.createLifecycleTickExecutor(() => ceoLifecyclePatrol?.getExecutionBinding() ?? null,
      ceoScheduleAdapter.readOccurrenceBusinessFingerprint),
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL
      ? { authorized: true, actorId: LOCAL_OWNER_PRINCIPAL } : null });
  taskContinuation = sessionController && agentRegistry ? createTaskContinuationService({ store, sessionController, agentRegistry, contextGovernance, nativeSessionSettings,
    inspectManualFileSession: (handoffId, settings) => goalWorkflow.inspectManualFileSession(handoffId, settings),
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner'
      ? { authorized: true, actorId: LOCAL_OWNER_PRINCIPAL } : null,
    onOriginalResultCaptured: async ({ handoff }) => {
      await goalWorkflowContinuation.captureOwnerReviewedResult(handoff.id);
      await goalWorkflowChangeDriver.notify(handoff.id);
      await goalWorkflowChangeDriver.flush();
    },
    authorizeOwnerContinuation: async ({ phase, handoff, sourceEvidence, checkpoint, packet, authorizationId = null,
      previousAuthorization = null, receiptId = null, continuationSessionMode = 'same-session' }) => {
      const grant = store.getNativeTextAuthorization(handoff.id);
      const profile = store.getEnabledAgentProfile(handoff.agentId);
      const current = store.getHandoff(handoff.id);
      const controlledWait = sourceEvidence?.controlledWait === true && sourceEvidence.controlledWaitReceipt?.kind === 'native-finalizer-limit-v1';
      if (!grant || !profile || !current || !(current.execution.status === 'interrupted' || controlledWait && current.execution.status === 'failed')
        || current.execution.sessionId !== handoff.execution.sessionId || current.execution.requestId !== handoff.execution.requestId
        || current.agentId !== handoff.agentId || current.snapshot.agent?.id !== handoff.agentId
        || grant.authorizationId !== (authorizationId ?? grant.authorizationId) || grant.revokedAt
        || Date.now() >= grant.expiresAt || !['active', 'exhausted'].includes(grant.status)
        || grant.modelRequests >= grant.maxModelRequests
        || createHash('sha256').update(JSON.stringify(current.snapshot), 'utf8').digest('hex') !== grant.snapshotDigest
        || createHash('sha256').update(profile.instructions ?? '', 'utf8').digest('hex') !== grant.instructionsDigest) {
        throw new Error('task-continuation-authorization-stale');
      }
      const route = await extensionProduct.resolveExecutionRoute(current.agentId, grant.modelSelection);
      const routeDigest = modelRouteDigest(route.provider, route.model);
      if (route.provider !== grant.provider || route.model !== grant.model || routeDigest !== modelRouteDigest(grant.provider, grant.model)
        || JSON.stringify(route.modelSelection) !== JSON.stringify(grant.modelSelection)) throw new Error('task-continuation-model-route-changed');
      const managedReuse = store.getManagedSessionReuseForHandoff(handoff.id);
      if (managedReuse?.status === 'unknown' && continuationSessionMode !== 'governed-new-session'
        && !agentRegistry.get(managedReuse.sourceSessionId)) throw new Error('managed-session-reuse-live-session-unavailable');
      const archiveScopeDigest = grant.allowArchiveExcerpts
        ? store.getNativeTextArchiveScopeDigest(handoff.id, await currentArchiveBinding()) : null;
      if (grant.allowArchiveExcerpts && (!archiveScopeDigest || archiveScopeDigest !== grant.archiveScopeDigest)) {
        throw new Error('task-continuation-archive-scope-changed');
      }
      let controlledRecovery;
      if (isControlledInterruptedHandoff(store, handoff.id)) {
        if (!ceoControlledPatrol) throw new Error('ceo-controlled-interrupted-recovery-unavailable');
        const binding = await ceoControlledPatrol.interruptedContinuationBinding(handoff.id, {
          phase: phase === 'launch' ? 'launch' : 'continue', receiptId });
        const { nativeRenewed: _nativeRenewed, continuationReceiptId: _continuationReceiptId, ...snapshot } = binding;
        if (grant.authorizationId !== snapshot.nativeAuthorizationId
          || phase !== 'launch' && binding.nativeRenewed !== true
          || previousAuthorization?.controlledRecovery && JSON.stringify(previousAuthorization.controlledRecovery) !== JSON.stringify(snapshot)) {
          throw new Error('ceo-controlled-interrupted-recovery-authorization-stale');
        }
        controlledRecovery = snapshot;
      }
      let goalWorkflowRecovery;
      const ownerRecoveryEvidence = { ...sourceEvidence, handoffId: handoff.id, sessionId: handoff.execution.sessionId,
        requestId: handoff.execution.requestId, snapshotCursor: sourceEvidence.cursor, checkpointVersion: checkpoint.version,
        packetVersion: packet.packetVersion, summaryDigest: packet.summaryDigest };
      if (goalWorkflowContinuation) {
        goalWorkflowRecovery = goalWorkflowContinuation.ownerRecoveryBinding(handoff.id, { authorizationId: grant.authorizationId,
          sourceEvidence: ownerRecoveryEvidence,
          expectedRecovery: previousAuthorization?.goalWorkflowRecovery ?? null });
        verifyWorkflowFileRecovery(handoff.id, goalWorkflowRecovery, grant.authorizationId);
      }
      let managedSessionRotation;
      const selectedSessionMode = continuationSessionMode ?? 'same-session';
      if (selectedSessionMode === 'governed-new-session') {
        if (managedReuse?.status !== 'unknown' || !managedSessionChoice) throw new Error('managed-session-governed-recovery-ineligible');
        managedSessionRotation = managedSessionChoice.governedContinuationAuthorizationBinding({ handoffId: handoff.id,
          sourceEvidence: ownerRecoveryEvidence, authorizationId: grant.authorizationId,
          expectedRecovery: previousAuthorization?.managedSessionRotation ?? null });
      } else if (selectedSessionMode !== 'same-session') throw new Error('managed-session-continuation-mode-invalid');
      const managedSessionRecovery = managedReuse?.status === 'unknown' || previousAuthorization?.managedSessionRecovery
        ? selectedSessionMode === 'governed-new-session' ? null : managedSessionChoice.continuationRecoveryAuthorizationBinding({ handoffId: handoff.id, sourceEvidence: ownerRecoveryEvidence,
          authorizationId: grant.authorizationId, expectedRecovery: previousAuthorization?.managedSessionRecovery ?? null,
          phase: phase === 'launch' ? 'launch' : 'reserve' }) : null;
      if (previousAuthorization?.managedSessionRecovery
        && JSON.stringify(managedSessionRecovery) !== JSON.stringify(previousAuthorization.managedSessionRecovery)) {
        throw new Error('managed-session-recovery-authorization-changed');
      }
      return { ...grant, modelRouteDigest: routeDigest, archiveScopeDigest,
        ...(controlledRecovery ? { controlledRecovery } : {}), ...(goalWorkflowRecovery ? { goalWorkflowRecovery } : {}),
        ...(managedSessionRecovery ? { managedSessionRecovery } : {}), ...(managedSessionRotation ? { managedSessionRotation } : {}) };
    },
    startOwnerApprovedContinuation: (input) => {
      if (archiveIdentity.getStore()?.kind !== 'owner' || archiveIdentity.getStore()?.actorId !== LOCAL_OWNER_PRINCIPAL) {
        throw new Error('task-continuation-owner-required');
      }
      if (!attachedExecutor || typeof attachedExecutor.startOwnerApprovedContinuation !== 'function') {
        throw new Error('task-continuation-executor-unavailable');
      }
      return attachedExecutor.startOwnerApprovedContinuation(input);
    } }) : null;
  const authorizeTaskScopedIssue = ({ handoffId }) => {
    const grant = store.getNativeTextAuthorization(handoffId);
    return Boolean(grant?.allowArchiveExcerpts && ['active','exhausted'].includes(grant.status) && !grant.revokedAt);
  };
  const taskScopedAccess = createTaskScopedAccess({ store, archiveWorkspace,
    authorizeIssue: authorizeTaskScopedIssue,
    authorizeDelegatedRead: ({ handoffId, agentId, projectName, snapshot }) => {
      const grant = store.getNativeTextAuthorization(handoffId);
      const handoff = store.getHandoff(handoffId);
      const profile = store.getEnabledAgentProfile(agentId);
      return Boolean(grant?.allowArchiveExcerpts && ['active', 'exhausted'].includes(grant.status) && !grant.revokedAt
        && Date.now() < grant.expiresAt && handoff?.agentId === agentId && handoff.snapshot.agent?.id === agentId
        && handoff.snapshot.card?.projectName === projectName && (profile?.projectName === null || profile?.projectName === projectName)
        && handoff.snapshot.agent?.projectName === profile.projectName
        && createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex') === grant.snapshotDigest
        && createHash('sha256').update(profile.instructions ?? '', 'utf8').digest('hex') === grant.instructionsDigest);
    },
    authorizePrePromptRead: ({ handoffId, sessionId, requestId, employeeId, purpose }) => {
      const handoff = store.getHandoff(handoffId);
      const grant = store.getNativeTextAuthorization(handoffId);
      return Boolean(handoff && handoff.execution.status === 'starting' && handoff.execution.sessionId === sessionId
        && handoff.execution.requestId === requestId && handoff.agentId === employeeId
        && (!purpose || ['prompt-loader','model-tool'].includes(purpose))
        && (purpose === 'prompt-loader' || handoff.execution.promptIntentAt && handoff.execution.promptIntentAuthorizationId === grant?.authorizationId)
        && handoff.execution.queue?.state === 'claimed' && authorizeTaskScopedIssue({ handoffId }));
    } });
  const previewTaskScopedAccess = createTaskScopedAccess({ store, archiveWorkspace,
    authorizeIssue: ({ handoffId }) => archiveIdentity.getStore()?.kind === 'owner'
      && store.getHandoff(handoffId)?.execution.status === 'pending',
    authorizeOwnerPreview: ({ handoffId, agentId, projectName, snapshot, forContinuation }) => {
      const owner = archiveIdentity.getStore();
      const profile = store.getEnabledAgentProfile(agentId);
      const handoff = store.getHandoff(handoffId);
      const continuationEligible = forContinuation === true && handoff?.execution.status === 'interrupted'
        && handoff.execution.result == null && handoff.execution.queue?.state === 'claimed'
        && handoff.execution.sessionId && handoff.execution.requestId
        && store.getExecutionSourceId(handoffId, handoff.execution.requestId, handoff.execution.sessionId) === null;
      return owner?.kind === 'owner' && owner.actorId === LOCAL_OWNER_PRINCIPAL && Boolean(profile)
        && snapshot?.agent?.id === agentId && snapshot?.card?.projectName === projectName
        && (profile.projectName === null || profile.projectName === projectName)
        && (forContinuation === true ? continuationEligible : handoff?.execution.status === 'pending' && !handoff.execution.queue);
    },
    ownerPreviewOnly: true });
  const resolveTaskMemoryContext = ({ phase }) => {
    if (phase === 'prompt') {
      const input = taskMemoryPromptIdentity.getStore();
      const agent = input && agentRegistry?.get?.(input.sessionId);
      const handoff = input && store.getHandoff(input.handoffId);
      if (!input || !agent || !handoff) return null;
      return { agent, employeeId: handoff.agentId, taskId: handoff.id, handoffId: handoff.id,
        sessionId: input.sessionId, requestId: input.requestId, handoff };
    }
    const current = attachedExecutor?.resolveCurrentAgentContext?.({ action: 'task-memory-read' });
    const agent = current && agentRegistry?.get?.(current.sessionId);
    const handoff = current && store.getHandoff(current.handoffId);
    if (!current || !agent || !handoff || current.actorId !== handoff.agentId
      || current.taskId !== handoff.id || current.handoffId !== handoff.id) return null;
    return { ...current, employeeId: current.actorId, agent, handoff };
  };
  taskMemoryService = agentRegistry ? createTaskMemoryService({ store, taskScopedAccess, agentRegistry, archiveWorkspace,
    isOwnerInspection: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
    rankSemanticDocuments: extensionProduct.rankSemanticDocuments,
    previewTaskScopedAccess,
    resolveTrustedContext: resolveTaskMemoryContext,
    authorizeArchiveExcerptRead: (context) => nativeTextAuthorization.authorizeArchiveExcerptRead(context),
    authorizeOwnerPreview: ({ handoffId, archiveBindingId, forContinuation }) => {
      const handoff = store.getHandoff(handoffId);
      const owner = archiveIdentity.getStore();
      const continuationEligible = forContinuation === true && handoff?.execution.status === 'interrupted'
        && handoff.execution.result == null && handoff.execution.queue?.state === 'claimed'
        && handoff.execution.sessionId && handoff.execution.requestId
        && store.getExecutionSourceId(handoffId, handoff.execution.requestId, handoff.execution.sessionId) === null;
      return owner?.kind === 'owner' && owner.actorId === LOCAL_OWNER_PRINCIPAL && Boolean(archiveBindingId)
        && (forContinuation === true ? continuationEligible : handoff?.execution.status === 'pending' && !handoff.execution.queue);
    } }) : null;
  const taskMemoryTools = agentRegistry && defineTool && taskMemoryService ? createTaskMemoryTools({ store, service: taskMemoryService,
    agentRegistry, defineTool, hasNativeToolScope, resolveCurrentAgentContext: (request) => attachedExecutor?.resolveCurrentAgentContext?.(request),
    runWithIdentity: (identity, operation) => archiveIdentity.run(identity, operation) }) : null;
  const prepareCeoControlledGrantInput = async (input) => {
    store.requireActiveCard(input.cardId);
    const card = store.getCard(input.cardId);
    if (!card || typeof card.projectName !== 'string' || !card.projectName.trim()) throw new Error('ceo-controlled-project-binding-invalid');
    const route = await extensionProduct.resolveExecutionRoute(DEFAULT_CEO_AGENT_ID);
    let dataScope = { allowArchiveExcerpts: false, archiveBindingId: null, archiveScopeDigest: null };
    let archiveScopeMetadata = { linkedPaths: [], readGrantPaths: [] };
    if (input.allowArchiveExcerpts === true) {
      const archiveBindingId = await currentArchiveBinding();
      if (!archiveBindingId) throw new Error('ceo-controlled-archive-binding-unavailable');
      const scope = store.getNativeTextArchiveScopeForCard({ cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID, archiveBindingId });
      dataScope = { allowArchiveExcerpts: true, archiveBindingId, archiveScopeDigest: scope.archiveScopeDigest };
      archiveScopeMetadata = { linkedPaths: scope.linkedPaths,
        readGrantPaths: scope.readGrants.filter((grant) => grant.archiveBindingId === archiveBindingId).map((grant) => grant.path) };
    }
    const { cardId: _cardId, allowArchiveExcerpts: _allowArchiveExcerpts, ...limits } = input;
    return { grantInput: { projectName: card.projectName, cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID,
      modelSelection: route.modelSelection, dataScope, ...limits }, route, archiveScopeMetadata };
  };
  const previewCeoControlledPatrolGrant = async (input) => {
    if (!ceoControlledPatrol) throw new Error('ceo-controlled-patrol-unavailable');
    const prepared = await prepareCeoControlledGrantInput(input);
    return { ...await ceoControlledPatrol.previewOwnerGrant(prepared.grantInput),
      archiveScopeMetadata: prepared.archiveScopeMetadata,
      modelRoute: { provider: prepared.route.provider, model: prepared.route.model } };
  };
  const issueCeoControlledPatrolGrant = async (input) => {
    if (!ceoControlledPatrol) throw new Error('ceo-controlled-patrol-unavailable');
    const prepared = await prepareCeoControlledGrantInput(input);
    return ceoControlledPatrol.issueOwnerGrant({ ...prepared.grantInput, expectedPreviewDigest: input.expectedPreviewDigest });
  };
  const ceoControlledTools = agentRegistry && defineTool && ceoControlledPatrol ? createCeoControlledTools({ store,
    service: ceoControlledPatrol, agentRegistry, defineTool, hasNativeToolScope,
    resolveCurrentAgentContext: (request) => attachedExecutor?.resolveCurrentAgentContext?.(request),
    authorizeNativeToolOperation: (input) => nativeTextAuthorization.authorizeToolOperation(input),
    authorizeParentAccess: ({ handoff, sessionId, requestId }) => ceoControlledPatrol.authorizeTaskAccess({ handoffId: handoff?.id, sessionId, requestId }),
    runWithIdentity: (identity, operation) => archiveIdentity.run(identity, operation),
    getOccurrenceIdForHandoff: (handoffId) => {
      const row = store.db.prepare('SELECT occurrence_id AS occurrenceId FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?').get(handoffId);
      if (!row?.occurrenceId) throw new Error('ceo-controlled-occurrence-binding-unavailable');
      return row.occurrenceId;
    },
    readProjectMetadata: async ({ handoff, sessionId, requestId }) => {
      if (!(await ceoControlledPatrol.authorizeTaskAccess({ handoffId: handoff.id, sessionId, requestId }))) throw new Error('ceo-controlled-grant-no-longer-authorizes-this-read');
      const card = store.getCard(handoff.cardId);
      if (!card?.projectName || card.deletedAt || card.archivedAt) throw new Error('project-not-found');
      const registered = new Set(store.listRegisteredOperatingProjectCardIds());
      const projectCardId = registered.has(card.id) ? card.id : null;
      const projectName = projectCardId ? card.projectName : handoff.snapshot.card.projectName;
      if (projectName !== card.projectName) throw new Error('project-not-found');
      const scope = projectCardId ? 'c.id=?'
        : 'c.project_name=? AND NOT EXISTS (SELECT 1 FROM workbench_operating_projects p WHERE p.card_id=c.id)';
      const scopeKey = projectCardId ?? projectName;
      const cards = store.db.prepare(`SELECT c.id,c.title,c.responsible_agent_id AS responsibleAgentId,c.updated_at AS updatedAt
        FROM workbench_cards c WHERE ${scope} AND c.deleted_at IS NULL AND c.archived_at IS NULL ORDER BY c.title,c.id LIMIT 100`).all(scopeKey);
      const tasks = store.db.prepare(`SELECT h.id,h.execution_status AS executionStatus,h.created_at AS createdAt,
        h.execution_completed_at AS completedAt FROM workbench_handoffs h JOIN workbench_cards c ON c.id=h.card_id
        WHERE ${scope} ORDER BY h.created_at DESC,h.id LIMIT 100`).all(scopeKey);
      const progress = store.listProjectProgress().find(item => projectCardId ? item.projectCardId === projectCardId
        : !item.projectCardId && item.projectName === projectName);
      return { projectName, cards, tasks, projectProgress: projectProgressFact(progress),
        scanCoverage: '最多读取100张卡片与最近100项任务状态，以及当前项目的进展/检查日元信息；不读取目标正文或其他项目。' };
    },
  }) : null;
  goalWorkflowTools = agentRegistry && defineTool ? createGoalWorkflowTools({ store, goalWorkflow, goalWorkflowContinuation, agentRegistry, defineTool, hasNativeToolScope, ceoManualOperations, topicCandidateHandoff, agentDiscoveryProposals, staffingTemplates,
    resolveAgentContext: resolveWorkflowAgentContext, unassignedTargetHandoff,
    authorizeToolOperation: (input) => nativeTextAuthorization.authorizeToolOperation(input) }) : null;
  managedSessionChoiceTools = agentRegistry && defineTool ? createManagedSessionChoiceTools({ store, goalWorkflow, managedSessionChoice,
    agentRegistry, defineTool, hasNativeToolScope, resolveAgentContext: resolveWorkflowAgentContext,
    authorizeToolOperation: (input) => nativeTextAuthorization.authorizeToolOperation(input) }) : null;
  assignedTaskTools = agentRegistry && defineTool ? createAssignedTaskTools({ store, assignedTaskControl, agentRegistry, defineTool, hasNativeToolScope,
    resolveAgentContext: resolveWorkflowAgentContext,
    authorizeToolOperation: (input) => nativeTextAuthorization.authorizeToolOperation(input) }) : null;
  const osActionProposalTools = agentRegistry && defineTool ? createOsActionProposalTools({ store, agentRegistry, defineTool, hasNativeToolScope,
    authorizeToolOperation: (input) => nativeTextAuthorization.authorizeToolOperation(input) }) : null;
  archiveGovernanceTools = agentRegistry && defineTool && resolveCurrentAgentContext ? createArchiveGovernanceTools({
    store, agentRegistry, defineTool, hasNativeToolScope, archiveMaintenance, archiveInbox, contextGovernance, archiveMaintenanceDispatch,
    authorizeToolOperation: (input) => nativeTextAuthorization.authorizeToolOperation(input),
    resolveCurrentAgentContext, runWithIdentity: (identity, operation) => archiveIdentity.run(identity, operation),
  }) : null;
  const loadTaskMemoryForPrompt = async ({ handoff, sessionId, requestId }) => {
    if (store.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(handoff.id)
      && !(await ceoControlledPatrol?.authorizeTaskAccess({ handoffId: handoff.id, sessionId, requestId }))) {
      throw new Error('ceo-controlled-grant-no-longer-authorizes-prompt-context');
    }
    const grant = store.getNativeTextAuthorization(handoff.id);
    if (!grant?.allowArchiveExcerpts) return { status: 'no-matching-documents', documents: [] };
    if (!taskMemoryService) throw new Error('task-memory-service-unavailable');
    return taskMemoryPromptIdentity.run({ handoffId: handoff.id, sessionId, requestId }, () =>
      taskMemoryService.loadForPrompt({ keywords: `${handoff.goal} ${handoff.snapshot.card?.title ?? ''} ${handoff.snapshot.card?.description ?? ''}` }));
  };
  const authorizeNativeToolOperation = (input) => nativeTextAuthorization.authorizeToolOperation(input);
  const authorizeNativeModelRoute = (input) => nativeTextAuthorization.authorizeModelRoute(input);
  const nativeUndispatchedRetry = sessionController ? createNativeUndispatchedRetry({ store,
    verifyTerminal: createUndispatchedTerminalVerifier({ sessionController }),
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL }) : null;
  const coreActions = createCoreActions({ store, goalWorkflow, goalWorkflowContinuation, assignedTaskControl, contextGovernance, archiveMaintenance, archiveMaintenanceDispatch, archiveInbox, historyReadGrants, taskDelegationBudget, nativeTextAuthorization, taskMemoryService, taskContinuation, executionPlatformPreflight, unassignedTargetHandoff, ceoManualOperations, topicCandidateHandoff, publicTopicSearchAuthorization, agentDiscoveryProposals, ceoScheduleAdapter, ceoScheduleIntake,
    ceoControlledPatrol, ceoLifecyclePatrol, previewCeoControlledPatrolGrant, issueCeoControlledPatrolGrant, managedSessionChoice, nativeSessionSettings, nativeUndispatchedRetry,
    readWorkspaceBinding: extensionProduct.readWorkspaceBinding,
    checkCeoDecision: targetId => {
      if (ceoAutomation?.decisionHeld(targetId)) throw new Error('ceo-plan-execution-boundary');
    },
    getRememberedWorkspace: cardId => projectWorkspace.get(cardId) });
  const executionPermissionActions = {
    revokeOsActionProposal(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['proposalId', 'confirmed']) || args[0].confirmed !== true) {
        throw new Error('invalid-os-action-proposal-revoke');
      }
      return store.revokeOsActionProposal(args[0].proposalId, true);
    },
    getOsExecutionLocalReceipt(...args) {
      if (args.length !== 1 || typeof args[0] !== 'string') throw new Error('invalid-os-execution-receipt-request');
      return store.getOsExecutionLocalReceipt(args[0]);
    },
    async chooseExecutionProjectRoot(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'permissionRequestId'])) throw new Error('invalid-execution-project-root-selection');
      const handoffId = requireString(args[0].handoffId, 'invalid-handoff-id');
      const permissionRequestId = requireString(args[0].permissionRequestId, 'invalid-permission-request-id');
      const projectRoot = await pickExecutionDirectory();
      if (!projectRoot) return null;
      const selectionId = randomUUID();
      const expiresAt = Date.now() + 5 * 60 * 1000;
      executionProjectRootSelections.set(selectionId, { handoffId, permissionRequestId, projectRoot, expiresAt });
      return { selectionId, projectRoot, expiresAt };
    },
    previewExecutionPermissionApproval(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'permissionRequestId', 'selectionId'])) throw new Error('invalid-execution-permission-approval-preview');
      const selection = executionProjectRootSelections.get(args[0].selectionId);
      if (!selection || selection.expiresAt <= Date.now() || selection.handoffId !== args[0].handoffId
        || selection.permissionRequestId !== args[0].permissionRequestId) throw new Error('execution-project-root-selection-expired');
      return store.getExecutionPermissionApprovalPreview({ handoffId: selection.handoffId,
        permissionRequestId: selection.permissionRequestId, projectRoot: selection.projectRoot });
    },
    approveExecutionPermissionRequest(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'permissionRequestId', 'selectionId', 'expectedPreviewDigest', 'expiresAt', 'confirmed'])
        || args[0].confirmed !== true || !Number.isSafeInteger(args[0].expiresAt)
        || typeof args[0].expectedPreviewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(args[0].expectedPreviewDigest)) throw new Error('invalid-execution-permission-approval');
      const input = args[0];
      for (const field of ['handoffId', 'permissionRequestId', 'selectionId']) requireString(input[field], 'invalid-execution-permission-approval');
      const prior = store.getExecutionPermissionApprovalReceipt(input);
      if (prior) return prior;
      const selection = executionProjectRootSelections.get(input.selectionId);
      if (!selection || selection.expiresAt <= Date.now() || selection.handoffId !== input.handoffId
        || selection.permissionRequestId !== input.permissionRequestId) throw new Error('execution-project-root-selection-expired');
      const grant = store.approveExecutionPermissionRequest({ ...input, projectRoot: selection.projectRoot, grantId: input.selectionId });
      executionProjectRootSelections.delete(input.selectionId);
      return grant;
    },
    async revokeExecutionPermissionGrant(...args) {
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'permissionRequestId', 'grantId', 'confirmed'])
        || args[0].confirmed !== true) throw new Error('invalid-execution-permission-revoke');
      const result = store.revokeExecutionPermissionGrant(args[0]);
      if (!result.revoked || result.alreadyRevoked) return result;
      const requestId = result.grant?.requestId;
      if (!requestId || store.getHandoff(args[0].handoffId)?.execution?.requestId !== requestId) return result;
      try {
        const cancellation = await attachedExecutor?.cancelOsExecution?.(args[0].handoffId);
        return { ...result, cancellationStatus: cancellation?.status ?? 'unavailable' };
      } catch {
        return { ...result, cancellationStatus: 'outcome-unknown' };
      }
    },
  };
  const projectWorkspace = createCeoProjectWorkspace({ store,
    nativeSessionSettings: { matches: selection => nativeSessionSettings?.matches?.(selection) === true },
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL });
  const ceoGoalPlanning = createCeoGoalPlanning({ store, goalWorkflow, unassignedTargetHandoff,
    isOwnerAction: () => archiveIdentity.getStore()?.kind === 'owner' && archiveIdentity.getStore()?.actorId === LOCAL_OWNER_PRINCIPAL,
    registerOperatingProject: input => registerOperatingProjectForCard(store, input.cardId, input.preset),
    captureOperatingScope: input => captureOperatingTaskScope(store, input),
    operatingMemberAllowed: (cardId, agent) => operatingTaskMemberAllowed(store, cardId, agent),
    automationDependencies: {
      attach: service => { ceoAutomation = service; },
      canPrepareVideoTask: () => videoTaskWorkspace.configuration().available === true,
      getSourceBlocker: input => operatingSourceBlocker(store, input),
      inspectOperatingCapability: operationsWorkspaceActions.inspectOperatingTaskCapability,
      provisionOperatingCapability: operationsWorkspaceActions.addOperatingProjectCapability,
      resolveRoute: agentId => extensionProduct.resolveExecutionRoute(agentId),
      nativeAuthorization: nativeTextAuthorization,
      isReady: () => attachedExecutor?.isNativeExecutionReady() === true,
      start: async handoffId => {
        const recovered = await attachedExecutor.reconcileColdWorkflowSlots?.() ?? [];
        for (const { handoffId: original, diagnostic } of recovered) {
          await goalWorkflowContinuation.onTerminal(original, { reliableTerminal: true, terminalDiagnostic: diagnostic });
        }
        return attachedExecutor.start(handoffId);
      },
      continuation: goalWorkflowContinuation,
      getWorkspaceSelection: cardId => cardId ? projectWorkspace.get(cardId) : null,
    } });
  if (Object.keys(coreActions).some((action) => Object.hasOwn(extensionProduct.actions, action))
    || [...Object.keys(agentTemplates), ...Object.keys(ceoGoalPlanning), ...Object.keys(projectWorkspace.actions)].some((action) => Object.hasOwn(extensionProduct.actions, action)
      || Object.hasOwn(coreActions, action) || Object.hasOwn(executionPermissionActions, action))) {
    await extensionProduct.close?.();
    throw new Error('duplicate-desktop-product-action');
  }
  const actions = Object.freeze({ ...extensionProduct.actions, ...coreActions, ...reworkActions, ...agentTemplates, ...staffingTemplates.ownerActions, ...archiveHealthActions, ...archiveBatchActions, ...ceoGoalPlanning, ...projectWorkspace.actions, ...githubUpgradeActions, ...githubProjectActions, ...operationsWorkspaceActions, ...archiveRecovery.actions, ...videoTaskWorkspace.actions, ...taskAttentionClosures,
    listTaskModelRequestReceipts(...args) {
      const identity = archiveIdentity.getStore();
      if (identity?.kind !== 'owner' || identity.actorId !== LOCAL_OWNER_PRINCIPAL) throw new Error('task-model-receipts-owner-required');
      if (args.length !== 1 || !hasExactKeys(args[0], ['handoffId', 'beforeSeq', 'limit'])) throw new Error('invalid-task-model-receipt-page');
      return store.listTaskModelRequestReceipts(args[0]);
    },
    listArchivedTasks(...args) {
      if (args.length) throw new Error('invalid-task-lifecycle-input');
      if (archiveIdentity.getStore()?.kind !== 'owner') throw new Error('task-lifecycle-owner-required');
      return taskArchiveAvailable(store.db) ? listArchivedTasks(store.db) : [];
    },
    readArchivedTask(...args) {
      if (archiveIdentity.getStore()?.kind !== 'owner') throw new Error('task-lifecycle-owner-required');
      if (args.length !== 1 || !hasExactKeys(args[0], ['kind', 'id']) || !['target', 'handoff'].includes(args[0].kind)) {
        throw new Error('invalid-task-lifecycle-input');
      }
      return readArchivedTask(store, { kind: args[0].kind, id: requireString(args[0].id, 'invalid-task-id') });
    },
    changeTaskArchive(...args) {
      if (archiveIdentity.getStore()?.kind !== 'owner') throw new Error('task-lifecycle-owner-required');
      if (args.length !== 1 || !hasExactKeys(args[0], ['kind', 'id', 'action'])
        || !['target', 'handoff'].includes(args[0].kind) || !['archive', 'restore', 'delete'].includes(args[0].action)) {
        throw new Error('invalid-task-lifecycle-input');
      }
      if (!taskArchiveAvailable(store.db)) throw new Error('task-lifecycle-unavailable');
      return changeTaskArchive(store, { ...args[0], id: requireString(args[0].id, 'invalid-task-id') });
    },
    listArchivedCards(...args) {
      if (archiveIdentity.getStore()?.kind !== 'owner' || archiveIdentity.getStore()?.actorId !== LOCAL_OWNER_PRINCIPAL) throw new Error('card-archive-owner-required');
      if (args.length) throw new Error('invalid-archived-card-list');
      return store.listArchivedCards();
    },
    setCardArchived(...args) {
      if (archiveIdentity.getStore()?.kind !== 'owner' || archiveIdentity.getStore()?.actorId !== LOCAL_OWNER_PRINCIPAL) throw new Error('card-archive-owner-required');
      if (args.length !== 1 || !(hasExactKeys(args[0], ['cardId', 'archived', 'expectedUpdatedAt'])
        || hasExactKeys(args[0], ['cardId', 'archived', 'expectedUpdatedAt', 'restoreOwnerId']))) throw new Error('invalid-card-archive');
      const input = { ...args[0], cardId: requireString(args[0].cardId, 'invalid-card-id') };
      try { return store.setCardArchived(input); }
      catch (error) {
        if (error.code !== 'card-archive-blocked') throw error;
        return { status: 'blocked', cardId: input.cardId, reasons: [...new Set(error.blockers.map(blocker => blocker.kind))] };
      }
    },
    getVerifiedHandoffSession(input) {
      const identity = archiveIdentity.getStore();
      if (identity?.kind !== 'owner' || identity.actorId !== LOCAL_OWNER_PRINCIPAL) throw new Error('owner-required');
      if (!hasExactKeys(input, ['handoffId'])) throw new Error('handoff-session-input-invalid');
      const handoffId = requireString(input.handoffId, 'invalid-handoff-id');
      if (taskIsHidden(store.db, 'handoff', handoffId)) throw new Error('task-lifecycle-hidden');
      const task = store.getHandoff(handoffId);
      const sessionId = task?.execution.sessionId;
      const binding = sessionId && store.getAgentSessionState({ employeeId: task.agentId, taskId: task.id })
        .some(item => item.isCurrent && item.handoffId === task.id && item.sessionId === sessionId);
      if (!binding) throw new Error('handoff-session-unavailable');
      return { handoffId: task.id, sessionId };
    },
    inspectTaskRecoverySession(...args) {
      const identity = archiveIdentity.getStore();
      if (identity?.kind !== 'owner' || identity.actorId !== LOCAL_OWNER_PRINCIPAL) throw new Error('task-recovery-owner-required');
      if (args.length !== 1) throw new Error('invalid-task-recovery-inspect');
      const handoff = store.getHandoff(requireString(args[0], 'invalid-handoff-id'));
      if (!handoff) throw new Error('handoff-not-found');
      const { sessionId, requestId } = handoff.execution;
      const evidence = { handoffId: handoff.id, sessionId, requestId, observedAt: new Date().toISOString(),
        executionHost: store.inspectTaskExecutionHost(handoff.id, requestId) };
      if (!sessionId) return { ...evidence, status: 'not_recorded' };
      if (typeof agentRegistry?.get !== 'function') return { ...evidence, status: 'unavailable' };
      const bindings = store.getAgentSessionState({ employeeId: handoff.agentId, taskId: handoff.id });
      const current = bindings.filter(binding => binding.isCurrent);
      if (current.length !== 1 || current[0].handoffId !== handoff.id || current[0].sessionId !== sessionId) {
        return { ...evidence, status: 'unverified_binding' };
      }
      const agent = agentRegistry.get(sessionId);
      if (!agent) return { ...evidence, status: 'not_registered' };
      const registered = agent.id === sessionId && agent.session?.id === sessionId && agentRegistry.get(sessionId) === agent;
      return { ...evidence, status: registered ? 'registered' : 'unverified_registration' };
    },
    recordGoalWorkflowDeliveryAcceptance(...args) {
      const identity = archiveIdentity.getStore();
      if (identity?.kind !== 'owner' || identity.actorId !== LOCAL_OWNER_PRINCIPAL) {
        throw new Error('goal-workflow-delivery-acceptance-owner-required');
      }
      if (args.length !== 1) throw new Error('invalid-goal-workflow-delivery-acceptance');
      const saved = goalWorkflow.recordDeliveryAcceptance(args[0], extensionProduct.verifyDeliveryAcceptanceFiles);
      const step = saved.steps.find(item => item.id === args[0].stepId.trim());
      const handoffIds = step?.attempts.map(attempt => attempt.childHandoffId).filter(Boolean) ?? [];
      const manualDeliveryChildIds = handoffIds.length ? store.listHandoffs({
        handoffIds, includeNativeUsage: false, onInvalidJson: () => {},
      }).filter(child => store.hasAcceptedManualWorkflowDelivery(child)).map(child => child.id) : [];
      return manualDeliveryChildIds.length ? { ...saved, manualDeliveryChildIds } : saved;
    },
    getAgentCreateReceipt(input) {
    if(archiveIdentity.getStore()?.kind!=='owner'||archiveIdentity.getStore()?.actorId!==LOCAL_OWNER_PRINCIPAL)throw new Error('agent-create-receipt-owner-required');
    if(!hasExactKeys(input,['requestId']))throw new Error('invalid-agent-create-request-id');
    return store.getAgentCreateReceipt(input.requestId);
  },
    getHandoffCreateReceipt(input) {
      const identity = archiveIdentity.getStore();
      if (identity?.kind !== 'owner' || identity.actorId !== LOCAL_OWNER_PRINCIPAL) throw new Error('handoff-create-receipt-owner-required');
      if (!hasExactKeys(input, ['requestId'])) throw new Error('invalid-handoff-create-request-id');
      return store.getHandoffCreateReceipt(input.requestId);
    }, ...executionPermissionActions });
  return {
    capabilities: Object.freeze({
      companyRolesCapability: true,
      ceoGoalPlanningCapability: true,
      cardArchiveCapability: true,
      agentTemplateRegistryCapability: true,
      goalWorkflowCapability: true,
      goalWorkflowDecisionCapability: Boolean(goalWorkflowContinuation),
      goalWorkflowToolsCapability: Boolean(goalWorkflowTools),
      archiveGovernanceToolsCapability: Boolean(archiveGovernanceTools),
      contextGovernanceCapability: true,
      sessionGovernanceOverviewCapability: true,
      reviewHistoryCapability: true,
      unassignedTargetHandoffCapability: true,
      ceoManualPatrolCapability: true,
    ceoScheduleAdapterCapability: true,
      ceoControlledPatrolCapability: true,
      ceoControlledPatrolToolsCapability: Boolean(ceoControlledTools),
      ceoScheduleIntakeCapability: Boolean(sessionController && agentRegistry && defineTool && typeof sessionCwd === 'string'),
      topicCandidateAdoptionCapability: true,
      ...extensionProduct.capabilities,
      archiveMaintenanceCapability: Boolean(archiveMaintenance),
      archiveWriteCapability: { available: process.platform === 'win32' && typeof archiveWriter === 'function',
        reason: process.platform === 'win32' ? null : 'native-writer-requires-explicit-cooperative-preflight',
        assuranceVersion: 1, platform: process.platform,
        strong: { available: process.platform === 'win32' && typeof archiveWriter === 'function' },
        cooperative: { canPreflight: ['linux', 'darwin'].includes(process.platform), available: false,
          reason: ['linux', 'darwin'].includes(process.platform) ? 'owner-preflight-required' : 'platform-unsupported' } },
      executionPlatformPreflightCapability: true,
      taskContinuationCapability: Boolean(taskContinuation),
    }),
    unassignedTargetHandoff,
    targetAttributionIntake,
    archiveWorkspace,
    setExecutionProjectDirectoryPicker(picker) {
      executionProjectDirectoryPicker = picker && typeof picker.pick === 'function' ? picker : null;
    },
    setArchiveDirectoryPicker: (picker) => archiveWorkspace.setDirectoryPicker(picker),
    archiveMaintenance,
    archiveInbox,
    authorizeSessionHistoryRead,
    authorizeNativeModelRoute: async (input) => {
      const choice = store.getManagedSessionExecutionChoice?.(input.handoffId);
      if (choice?.mode === 'reuse') {
        const reuse = store.getManagedSessionReuseForHandoff?.(input.handoffId);
        if (!reuse || reuse.assignmentId !== choice.assignmentId
          || !managedSessionChoice?.verifyAtExecution({ handoffId: input.handoffId, sessionId: input.sessionId, phase: 'route' })) {
          return { authorized: false, covered: true };
        }
      }
      return authorizeNativeModelRoute(input);
    },
    authorizeNativeModelRequest: async (input) => {
      const binding = store.getNativeModelRequestBinding(input.sessionId);
      const choice = binding && store.getManagedSessionExecutionChoice?.(binding.handoffId);
      if (choice?.mode === 'reuse') {
        const reuse = store.getManagedSessionReuseForHandoff?.(binding.handoffId);
        if (!reuse || reuse.assignmentId !== choice.assignmentId
          || !managedSessionChoice?.authorizeModelRequest({ handoffId: binding.handoffId, sessionId: input.sessionId })) {
          return { authorized: false, covered: true };
        }
      }
      const controlled = binding && store.db.prepare('SELECT 1 FROM workbench_ceo_controlled_occurrences WHERE handoff_id=? LIMIT 1').get(binding.handoffId);
      return controlled && ceoControlledPatrol
        ? ceoControlledPatrol.authorizeNativeModelRequest(input)
        : nativeTextAuthorization.authorizeModelRequest(input);
    },
    authorizeNativeToolOperation,
    isNativeFileToolSummaryCurrent: (input) => nativeTextAuthorization.isFileToolSummaryCurrent(input),
    authorizeNativeFileTool: (input) => nativeTextAuthorization.authorizeFileTool(input),
    verifyManagedSessionReuse: (input) => managedSessionChoice?.verifyAtExecution(input) ?? false,
    loadTaskMemoryForPrompt,
    authorizeArchiveExcerptRead: (context) => nativeTextAuthorization.authorizeArchiveExcerptRead(context),
    taskMemoryService,
    taskContinuation,
    taskDelegationBudget,
    authorizeSubagentDelegation: (args) => {
      const handoffId = args?.context?.handoffId;
      if (typeof handoffId === 'string' && store.isReservedReviewReworkHandoff(handoffId)) return {authorized:false,code:'rework-subagent-forbidden'};
      if (typeof handoffId === 'string' && store.getHandoff(handoffId)?.snapshot?.purpose === 'query') {
        return { authorized: false, code: 'query-subagent-delegation-forbidden' };
      }
      if (typeof handoffId === 'string' && store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks'").get()
        && store.db.prepare('SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(handoffId)) {
        return { authorized: false, code: 'goal-workflow-continuation-subagent-forbidden' };
      }
      return taskDelegationBudget.authorizeSubagentDelegation(args);
    },
    executionPlatformPreflight,
    ceoManualOperations,
    ceoControlledPatrol,
    hasPendingAutomation: () => videoTaskWorkspace.isRunning() || archiveRecovery.isWriting() || ceoLifecyclePatrol.isChecking() || extensionProduct.hasPendingScheduledObservation(),
    startCeoLifecyclePatrol: () => ceoLifecyclePatrol.start(),
    startArchiveHealth: () => archiveHealth.start(),
    stopCeoLifecyclePatrol: () => ceoLifecyclePatrol.stop(),
    listCeoControlledPatrolState: () => archiveIdentity.run({ kind: 'owner', actorId: LOCAL_OWNER_PRINCIPAL }, () => {
      const schedule = ceoScheduleAdapter.getState();
      return { ...(ceoControlledPatrol ? ceoControlledPatrol.listOwnerState() : { grants: [], occurrences: [] }),
        scheduleBinding: { enabled: schedule.enabled === true, scheduleId: schedule.scheduleId ?? null,
          controlledProjectName: schedule.controlledProjectName ?? null, controlledGrantId: schedule.controlledGrantId ?? null,
          controlledEnabledAt: schedule.controlledEnabledAt ?? null, selector: schedule.selector ?? null,
          maxOccurrences: Number.isSafeInteger(schedule.maxOccurrences) ? schedule.maxOccurrences : null } };
    }),
    topicCandidateHandoff,
    readApprovedPublicTopicSearchScope: (selector) => publicTopicSearchAuthorization.readApprovedScope(selector),
    ceoScheduleAdapter,
    ceoScheduleIntake,
    getCeoScheduleIntakeState: () => ceoScheduleIntake.getState?.() ?? { prepared: false, registered: false, sessionId: null },
    isCeoScheduleIntakeAgent: (agent, sessionId) => ceoScheduleIntake.isManagedAgent(agent, sessionId),
    async authorizeCeoScheduleIntakeModelRequest({ provider, model } = {}) {
      const state = ceoScheduleAdapter.getState();
      if (!state.enabled || !state.scheduleId || !state.intakeSessionId) return { authorized: false, covered: true };
      if (!state.controlledGrantId) return { authorized: true, covered: false };
      const grant = ceoControlledPatrol?.getGrant(state.controlledGrantId);
      if (!grant || grant.revokedAt || Date.now() >= grant.expiresAt || grant.status !== 'active') {
        try { await ceoScheduleAdapter.disable(); } catch {}
        return { authorized: false, covered: true };
      }
      try {
        const current = await ceoControlledScope(grant);
        if (current.provider !== grant.provider || current.model !== grant.model) {
          try { await ceoScheduleAdapter.disable(); } catch {}
          return { authorized: false, covered: true };
        }
        return { authorized: true, covered: false };
      } catch {
        try { await ceoScheduleAdapter.disable(); } catch {}
        return { authorized: false, covered: true };
      }
    },
    allowsCeoScheduleIntakeTool: (exec) => ceoScheduleIntake.allows(exec),
    setDshScheduleService(service) { dshScheduleService = service && typeof service.catalog === 'function' ? service : null; },
    getRuntimeDiagnostics() {
      const modelRequests = getModelRequestStatus();
      const lastObserved = modelRequests?.observations?.at(-1) ?? null;
      return { modelRequests: modelRequests ? { ...modelRequests } : null,
        lastQueueWaitMs: Number.isFinite(lastObserved?.queueWaitMs) ? lastObserved.queueWaitMs : null,
        lastStreamSlotHeldMs: Number.isFinite(lastObserved?.streamSlotHeldMs) ? lastObserved.streamSlotHeldMs : null,
        dshSessionSettings: getDshSessionSettings(),
        modelExecutionDuration: null };
    },
    setDshSessionSettingsProvider(provider) {
      getDshSessionSettings = typeof provider === 'function' ? provider : () => null;
    },
    setModelRequestStatusProvider(provider) {
      getModelRequestStatus = typeof provider === 'function' ? provider : () => null;
    },
    goalWorkflow,
    goalWorkflowContinuation,
    goalWorkflowChangeDriver,
    completeNativeExecutionResult: goalWorkflowContinuation.completeNativeExecutionResult,
    assignedTaskControl,
    additionalAgentTools: [goalWorkflowTools, managedSessionChoiceTools, assignedTaskTools, taskMemoryTools, ceoControlledTools, archiveGovernanceTools, osActionProposalTools].filter(Boolean),
    async onHandoffTerminal(handoffId, terminalEvidence = {}) {
      // Dedicated runner/watch owns this exact scope. Never feed it into ordinary continuation drivers.
      if(store.isReservedReviewReworkHandoff(handoffId)) return;
      let assignedError = null;
      try { await assignedTaskControl?.captureCompletedHandoff(handoffId); } catch (error) { assignedError = error; }
      let discoveryCapture = null;
      try { discoveryCapture = agentDiscoveryProposals?.captureTerminalReview?.(handoffId) ?? null; } catch { /* Invalid or stale reviewer result remains visibly unaccepted. */ }
      let continuationError = null;
      try { await ceoAutomation?.onTerminal(handoffId); } catch (error) { continuationError = error; }
      try { await processGoalWorkflowChange(handoffId, terminalEvidence); } catch (error) { continuationError ??= error; }
      try { agentDiscoveryProposals?.onCeoTerminal?.(handoffId); } catch (error) { continuationError ??= error; }
      try {
        if (discoveryCapture?.sourceWorkflowRootHandoffId) {
          await goalWorkflowContinuation?.advance?.(discoveryCapture.sourceWorkflowRootHandoffId);
        }
      } catch (error) { continuationError ??= error; }
      if (assignedError) throw assignedError;
      if (continuationError) throw continuationError;
    },
    contextGovernance,
    scopedRunners,
    resolveExecutionModel: extensionProduct.resolveExecutionModel,
    resolveExecutionRoute: extensionProduct.resolveExecutionRoute,
    resolveAdditionalAgentContext,
    getGoalWorkflowDecisionContext: (input) => goalWorkflowContinuation?.getDecisionContextForTask(input) ?? null,
    assertManualFileExecutionReady: (handoffId) => goalWorkflow.assertManualFileExecutionReady(handoffId, extensionProduct.readVerifiedWorkflowRunReports),
    getGoalWorkflowTaskContext: (input) => goalWorkflow.getTaskContextForPrompt(input, extensionProduct.readVerifiedWorkflowRunReports),
    invokeOwnerAction(method, args) {
      const ownerMethods = new Set(['listArchiveMaintenanceProposals', 'getArchiveMaintenanceOwnerView', 'reviewArchiveMaintenanceByOwner', 'prepareArchiveMaintenanceWriteGrant',
        'createArchiveMaintenanceReviewHandoff', 'recordArchiveMaintenanceIndependentReview', 'applyArchiveMaintenanceProposal',
        'reconcileArchiveMaintenanceProposal', 'recoverArchiveMaintenanceProposal', 'attachContextArchiveProposal',
        'getSessionGovernanceOverview', 'listSessionHistoryReadGrants', 'issueSessionHistoryReadGrant', 'revokeSessionHistoryReadGrant', 'scanRequiredArchiveMaintenanceQueue',
        'dispatchRequiredArchiveMaintenance', 'listArchiveRoutineWriterPolicies', 'issueArchiveRoutineWriterPolicy', 'revokeArchiveRoutineWriterPolicy',
        'getTaskDelegationBudget', 'issueTaskDelegationBudget', 'revokeTaskDelegationBudget', 'prepareCeoScheduleIntake',
        'getCeoControlledPatrolState', 'configureCeoLifecyclePatrol', 'previewCeoControlledPatrolGrant', 'issueCeoControlledPatrolGrant', 'revokeCeoControlledPatrolGrant',
        'closeCeoControlledBlockedOccurrence', 'closeCeoControlledUnstartedOccurrence', 'resumeCeoControlledPendingOccurrence', 'createCeoControlledSchedule',
        'previewPublicTopicSearchAuthorization', 'issuePublicTopicSearchAuthorization', 'revokePublicTopicSearchAuthorization', 'getPublicTopicSearchAuthorizations',
        'listAgentDiscoveryProposals', 'previewAgentDiscoveryContext', 'approveAgentDiscoveryContext', 'revokeAgentDiscoveryContext', 'bindAgentDiscoveryProposalSearchApproval', 'searchAgentDiscoveryProposalOnce', 'captureCompletedAgentDiscoveryReview',
        'getNativeTextAuthorizationPreview', 'issueNativeTextAuthorization', 'getNativeTextAuthorization', 'getTaskMemoryManifest', 'inspectTaskMemorySource', 'revokeNativeTextAuthorization', 'inspectTaskDeliverables', 'inspectGoalWorkflowDeliveryFile',
        'listManagedSessionReuseCandidates', 'previewManagedSessionReuse', 'issueManagedSessionHistoryGrant',
        'chooseManagedSessionForHandoff', 'getManagedSessionReuseChoice', 'revokeManagedSessionHistoryGrant',
        'previewUndispatchedNativeRetry', 'prepareUndispatchedNativeRetry', 'listUndispatchedNativeRetryHistory',
        'updateGoalWorkflow', 'getGoalWorkflowContinuation', 'recordGoalWorkflowDeliveryAcceptance', 'previewGoalWorkflowContinuation', 'issueGoalWorkflowContinuation', 'pauseGoalWorkflowContinuation',
        'resumeGoalWorkflowContinuation', 'cancelGoalWorkflowContinuation', 'answerGoalWorkflowDecision',
        'previewFailedGoalWorkflowReview', 'approveFailedGoalWorkflowReview', 'startFailedGoalWorkflowReview',
        'listAssignedTaskControls', 'previewAssignedTaskControl', 'issueAssignedTaskControl', 'revokeAssignedTaskControl',
        'listTaskModelRequestReceipts', 'getVerifiedHandoffSession', 'inspectTaskRecoverySession', 'inspectTaskContinuation', 'approveTaskContinuation', 'continueTaskContinuation', 'cancelTaskContinuation',
        'previewAgentRetirement', 'retireAgent', 'previewAgentReactivation', 'reactivateAgent', 'getAgentLifecycleReceipt', 'listAgentProfileVersions', 'getAgentProfileVersion', 'createCeoSchedule', 'disableCeoSchedule',
        'chooseExecutionProjectRoot', 'previewExecutionPermissionApproval', 'approveExecutionPermissionRequest', 'revokeExecutionPermissionGrant',
        'listPublicSkillSources', 'previewPublicSkillSource',
        'registerAgentTemplate', 'listAgentTemplates', 'listAgentTemplateVersions', 'getAgentTemplate', 'previewAgentTemplate',
        'listStaffingProposals', 'previewStaffingProposal', 'confirmStaffingProposalDraft', 'getAgentCreateReceipt', 'getHandoffCreateReceipt',
        'getImportedDocumentLibrary', 'configureImportedDocumentOcr', 'previewImportedDocument', 'cancelImportedDocumentPreview', 'confirmImportedDocument', 'listImportedDocuments', 'searchImportedDocuments', 'readImportedDocument', 'readImportedDocumentSource', 'getMobileSharingPreview',
        'getGenericArchiveState', 'previewGenericArchiveFile', 'saveGenericArchivePreference', 'recordGenericArchiveUsage', 'createPersonalArchive',
        'getPersonalArchiveCreateReceipt', 'acknowledgePersonalArchiveCreateReceipt']);
      for (const method of ['getSemanticSearchStatus', 'configureSemanticSearchModel', 'indexSemanticDocuments', 'searchSemanticDocuments', 'cancelSemanticOperation']) ownerMethods.add(method);
      for (const method of ['getTaskWorkspaceBinding', 'inspectTaskWorkspaceBinding', 'previewTaskWorkspaceBinding', 'bindTaskWorkspace']) ownerMethods.add(method);
      ownerMethods.add('cardArchivePassages');
      for (const method of ['checkArchiveStructure', 'previewArchiveConnection', 'syncArchiveCards']) ownerMethods.add(method);
      for (const method of Object.keys(archiveHealthActions)) ownerMethods.add(method);
      for (const method of Object.keys(archiveBatchActions)) ownerMethods.add(method);
      for (const method of Object.keys(taskAttentionClosures)) ownerMethods.add(method);
      for (const method of [...Object.keys(ceoGoalPlanning), ...Object.keys(projectWorkspace.actions), ...Object.keys(githubUpgradeActions), ...Object.keys(githubProjectActions), ...Object.keys(operationsWorkspaceActions), ...Object.keys(archiveRecovery.actions), ...Object.keys(videoTaskWorkspace.actions)]) ownerMethods.add(method);
      for (const method of ['listArchivedCards', 'setCardArchived', 'listArchivedTasks', 'readArchivedTask', 'changeTaskArchive']) ownerMethods.add(method);
      for (const method of ['listReferenceSuggestions', 'createReferenceSuggestion', 'recordReferenceSuggestionFeedback', 'listReferenceSuggestionFeedback']) ownerMethods.add(method);
      if (!Array.isArray(args)) throw new Error('owner-product-action-invalid');
      for(const name of Object.keys(reworkActions)) ownerMethods.add(name);
      const action = actions[method];
      if (typeof action !== 'function') throw new Error('unknown-product-action');
      return ownerMethods.has(method) ? archiveIdentity.run({ kind: 'owner', actorId: LOCAL_OWNER_PRINCIPAL }, () => action(...args)) : action(...args);
    },
    actions,
    closeRecoveredRework,
    getPendingRecoveredReworkOperations: reworkActivation.pendingOperations,
    attachRecoveredReworkRunner(runner) {
      if(recoveredReworkRunner || !runner || ['runClaimed','abortReceipt','close','allowsGovernanceToolExecution','resolveAgentContext'].some(name=>typeof runner[name]!=='function')) throw new Error('rework-host-runner-invalid');
      recoveredReworkRunner=runner;
    },
    attachExecutor(executor) {
      attachedExecutor = executor;
      extensionProduct.attachExecutor?.(executor);
    },
    async close() {
      const failures = [];
      const closePart = async (cleanup) => { try { await cleanup(); } catch (error) { failures.push(error); } };
      await closePart(closeRecoveredRework);
      executionProjectRootSelections.clear();
      executionProjectDirectoryPicker = null;
      archiveWorkspace.setDirectoryPicker(null);
      await closePart(() => archiveHealth.close());
      await closePart(() => archiveBatch.close());
      await closePart(() => archiveRecovery.close());
      await closePart(() => videoTaskWorkspace.close());
      await closePart(() => ceoLifecyclePatrol.dispose());
      await closePart(() => ceoScheduleIntake.dispose());
      await closePart(() => extensionProduct.close?.());
      if (failures.length) throw failures[0];
    },
  };
}

export function invokeDesktopProductAction(actions, input) {
  if (!hasExactKeys(input, ['method', 'args']) || typeof input.method !== 'string'
    || !input.method.trim() || input.method.length > 120 || !isPlainArgs(input.args) || input.args.length > 2) {
    throw new Error('invalid-product-action-request');
  }
  const action = Object.hasOwn(actions, input.method) ? actions[input.method] : null;
  if (typeof action !== 'function') throw new Error('unknown-product-action');
  return action(...input.args);
}

export async function formTeamForUnassignedTarget(store, target) {
  const teamFormation = proposeProjectTeam(store, target.goal, target.id);
  return teamFormation ? { ...store.getUnassignedTarget(target.id), teamFormation } : target;
}
