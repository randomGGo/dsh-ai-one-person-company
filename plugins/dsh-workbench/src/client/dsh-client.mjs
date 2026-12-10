import React from 'react';
import workbenchCss from './workbench.css';
import interfaceCss from './interface.css';
import desktopSettingsCss from './desktop-settings.css';
import cardRunHistoryCss from './card-run-history.css';
import archiveWorkspaceCss from './archive-workspace.css';
import archiveBatchCss from './archive-batch-panel.css';
import releaseCenterCss from './release-center.css';
import ceoControlledPatrolCss from './CeoControlledPatrolPanel.css';
import assignmentDeskCss from './assignment-desk.css';
import archivePersonalIntakeCss from './archive-personal-intake.css';
import updateToastCss from './update-toast.css';
import videoEditingCss from './video-editing-page.css';
import taskMemoryManifestCss from './TaskMemoryManifest.css';
import { TYPERT_REMOTE } from './remote.mjs';
import { callRemote } from './actions.mjs';
import { createActionableUpdateNoticeController } from './update-toast.mjs';
import { Workbench } from './Workbench.jsx';
import { WorkbenchBuildGate } from './WorkbenchBuildGate.jsx';
import { workbenchPageEndpoint } from '../shared/workbench-page-endpoints.mjs';
import { PANEL_ID } from '../shared/contracts.mjs';
import { ACTIVE_PROJECT_NAME } from '../shared/default-organization.mjs';
import { createDouyinProductActionAdapter } from './douyin-product-action-adapter.mjs';

export const inject = ['remote', 'slots', 'layout', 'locale'];
const clientBuildTime = typeof __WORKBENCH_BUILT_AT__ === 'undefined' ? null : __WORKBENCH_BUILT_AT__;
const UPDATE_NOTICE_EVENT = 'dsh-workbench:open-release-center';

function WorkbenchWithReleaseDiscovery({ adapter, updateNotice }) {
  const releaseDiscovery = React.useSyncExternalStore(
    updateNotice.subscribeDiscovery,
    updateNotice.getDiscoverySnapshot,
    updateNotice.getDiscoverySnapshot,
  );
  return React.createElement(Workbench, { adapter, releaseDiscovery, automaticDiscovery: true });
}

export async function apply(ctx) {
  const unmountRemote = await ctx.remote.$mount(TYPERT_REMOTE);
  const style = document.createElement('style');
  style.dataset.dshWorkbench = '';
  style.textContent = [workbenchCss, archiveWorkspaceCss, archiveBatchCss, releaseCenterCss, ceoControlledPatrolCss, interfaceCss, desktopSettingsCss, cardRunHistoryCss, assignmentDeskCss, archivePersonalIntakeCss, updateToastCss, videoEditingCss, taskMemoryManifestCss].join('\n');
  document.head.append(style);
  ctx.effect(() => ctx.locale.register('dsh-workbench.update-notice', {
    en: { title: 'AI Workbench update available', stable: 'Stable version', test: 'Test version', open: 'View update', dismiss: 'Dismiss update reminder' },
    zh: { title: 'AI 一人公司有可用更新', stable: '可更新至稳定版', test: '可更新至测试版', open: '查看更新', dismiss: '关闭更新提醒' },
  }), 'dsh-workbench: update notice translations');
  let stopUpdateObservation = () => {};
  const panelFiber = ctx.inject(['remote.workbench', 'remote.workbenchUpdate', 'slots', 'layout', 'locale'], (scope) => {
    const readUpdateState = () => callRemote(() => scope.remote.workbench.getUpdateState());
    const updateNotice = createActionableUpdateNoticeController();
    const t = scope.locale.bind('dsh-workbench.update-notice');
    let pendingReleaseOpen = false;
    scope.slots.inject('shell.overlay', () => scope.slots.register({
      name: 'shell.overlay', id: 'dsh-workbench-update-notice', order: 60,
    }, UpdateNotice));
    function UpdateNotice() {
      const notice = React.useSyncExternalStore(updateNotice.subscribe, updateNotice.getSnapshot, updateNotice.getSnapshot);
      if (!notice) return null;
      const openReleaseCenter = () => {
        pendingReleaseOpen = true;
        try {
          scope.layout.selectPanel(PANEL_ID);
        } catch {
          pendingReleaseOpen = false;
          return;
        }
        updateNotice.dismiss();
        window.dispatchEvent(new CustomEvent(UPDATE_NOTICE_EVENT));
      };
      return React.createElement('aside', {
        className: 'dsh-workbench-update-toast',
        'data-workbench-update-toast': '',
        role: 'status',
        'aria-live': 'polite',
        'aria-label': t('title'),
      }, React.createElement('div', { className: 'dsh-workbench-update-toast-copy' },
        React.createElement('strong', null, t('title')),
        React.createElement('span', null, `${t(notice.channel)} ${notice.version}`),
      ), React.createElement('button', {
        className: 'dsh-workbench-update-toast-dismiss',
        type: 'button',
        'aria-label': t('dismiss'),
        onClick: () => updateNotice.dismiss(),
      }, '×'), React.createElement('button', {
        className: 'button dsh-workbench-update-toast-open',
        type: 'button',
        onClick: openReleaseCenter,
      }, t('open')));
    }
    const observeUpdateState = (state) => {
      if (active) updateNotice.observe(state);
      return state;
    };
    const discoverUpdate = async () => {
      if (!active || document.visibilityState === 'hidden' || pendingRead) return pendingRead;
      const startedAt = Date.now();
      pendingRead = readUpdateState().then((state) => {
        if (!active || document.visibilityState === 'hidden' || typeof state?.hostInstanceId !== 'string') return null;
        return callRemote(() => scope.remote.workbench[workbenchPageEndpoint('checkForUpdateMetadata')](state.hostInstanceId));
      }).then((state) => {
        if (active && state) {
          hasSuccessfulDiscovery = true;
          startupRetries.forEach(clearTimeout);
          updateNotice.observeAutomatic(state, startedAt);
        }
        return state;
      }).catch(() => null).finally(() => { pendingRead = null; });
      return pendingRead;
    };
    let active = true;
    let pendingRead = null;
    let hasSuccessfulDiscovery = false;
    void discoverUpdate();
    const timer = setInterval(discoverUpdate, 5 * 60 * 1000);
    const startupRetries = [1200, 3500, 8000].map((delay) => setTimeout(() => {
      if (active && !hasSuccessfulDiscovery) void discoverUpdate();
    }, delay));
    const onVisibility = () => { if (document.visibilityState === 'visible') void discoverUpdate(); };
    window.addEventListener('focus', discoverUpdate);
    document.addEventListener('visibilitychange', onVisibility);
    stopUpdateObservation = () => {
      active = false;
      clearInterval(timer);
      startupRetries.forEach(clearTimeout);
      window.removeEventListener('focus', discoverUpdate);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    const liveUpdate = {
      getStatus: () => callRemote(() => scope.remote.workbenchUpdate.getStatus()),
      applyStagedUpdate: (digest) => callRemote(() => scope.remote.workbenchUpdate.applyStagedUpdate(digest)),
      recoverUpdate: () => callRemote(() => scope.remote.workbenchUpdate.recoverUpdate()),
    };
    scope.slots.inject('main', () => scope.slots.register({ name: 'main', key: PANEL_ID }, WorkbenchPanel));
    scope.slots.inject('sidebar.panellist', () => scope.slots.register({
      name: 'sidebar.panellist', id: PANEL_ID, order: 60, label: ACTIVE_PROJECT_NAME,
    }, PanelIcon));

    function WorkbenchPanel({ renderFactorySlot } = {}) {
      return React.createElement(WorkbenchBuildGate, { clientBuildTime, readUpdateState, liveUpdate }, (withHost) => React.createElement(ConnectedWorkbench, { withHost, renderFactorySlot }));
    }

    function ConnectedWorkbench({ withHost, renderFactorySlot }) {
      const callPage = (method, ...args) => withHost((hostInstanceId) =>
        callRemote(() => scope.remote.workbench[workbenchPageEndpoint(method)](...args, hostInstanceId)));
      const productAction = (method, ...args) => callPage('invokeProductAction', { method, args }).then(({ value }) => value);
      const navigation = scope.get('uiWorkspace');
      const addClientReadDeadline = (metadata, requestStartedAt) => {
        const grant = metadata?.grant;
        if (!grant || !Number.isFinite(grant.remainingMs) || grant.remainingMs < 0) return metadata;
        return { ...metadata, grant: { ...grant, clientMonotonicDeadline: requestStartedAt + grant.remainingMs } };
      };
      const readWorkspace = async (revision, overview = false, detailCardId, detailHandoffIds, includeCatalog = true, knownOverview) => {
        const requestStartedAt = performance.now();
        const hasScope = overview || detailCardId !== undefined;
        const readFull = () => revision && !hasScope
          ? callPage('getWorkspaceRefresh', { revision }) : callPage('getWorkspace');
        let workspace;
        if (hasScope) {
          try {
            const scope = { includeModelTrial: false, ...(!includeCatalog ? { includeOrganizationCatalog: false } : {}),
              ...(revision ? { revision } : {}) };
            const readScoped = (options) => productAction(
              overview ? 'getWorkspaceOverview' : detailHandoffIds ? 'getWorkspaceTaskHistory' : 'getWorkspaceDetail',
              ...(overview ? [] : [detailCardId]), ...(detailHandoffIds ? [detailHandoffIds] : []), options,
            );
            const overviewHandoffsRevision = (overview || detailHandoffIds) && Array.isArray(knownOverview?.overviewHandoffs)
              ? knownOverview.overviewHandoffsRevision : undefined;
            const previewSummaries = overview || detailHandoffIds !== undefined;
            const options = { ...scope, ...(overviewHandoffsRevision ? { overviewHandoffsRevision } : {}),
              ...(previewSummaries ? { previewOverviewResultSummaries: true } : {}) };
            workspace = await readScoped(options).catch((error) => {
              if (previewSummaries && error.code === 'gateway/internal' && error.message === 'invalid-workspace-revision') {
                return readScoped(scope);
              }
              throw error;
            });
            if (workspace?.overviewHandoffsReused === true) {
              if (overviewHandoffsRevision && workspace.overviewHandoffsRevision === overviewHandoffsRevision) {
                const { overviewHandoffsReused, ...fresh } = workspace;
                workspace = { ...fresh, overviewHandoffs: knownOverview.overviewHandoffs };
              } else {
                const { revision: _revision, ...fullScope } = scope;
                workspace = await readScoped({ ...fullScope, previewOverviewResultSummaries: true });
              }
            }
          } catch (error) {
            if (error.code !== 'gateway/internal' || error.message !== 'unknown-product-action') throw error;
            workspace = await readFull();
          }
        } else workspace = await readFull();
        if (workspace?.unchanged === true) return workspace;
        return { ...workspace, syntheticRead: addClientReadDeadline(workspace?.syntheticRead, requestStartedAt) };
      };
      const adapter = {
        getWorkspace: () => readWorkspace(),
        getWorkspaceRefresh: (revision) => readWorkspace(revision),
        scopedOrganizationCatalog: true,
        getOrganizationCatalog: () => productAction('getOrganizationCatalog'),
        getModelTrialState: () => productAction('getModelTrialState'),
        getWorkspaceOverview: (revision, includeCatalog, knownOverview) =>
          readWorkspace(revision, true, undefined, undefined, includeCatalog, knownOverview),
          getOverviewResultSummaries: (revision) => productAction('getOverviewResultSummaries', revision),
        getWorkspaceDetail: (cardId, revision, includeCatalog) => readWorkspace(revision, false, cardId, undefined, includeCatalog),
        getWorkspaceTaskHistory: (cardId, handoffIds, revision, includeCatalog, knownOverview) =>
          readWorkspace(revision, false, cardId, handoffIds, includeCatalog, knownOverview),
        getGenericArchiveState: () => callPage('getGenericArchiveState'),
        previewGenericArchiveFile: (input) => callPage('previewGenericArchiveFile', input),
        saveGenericArchivePreference: (input) => callPage('saveGenericArchivePreference', input),
        recordGenericArchiveUsage: (input) => callPage('recordGenericArchiveUsage', input),
        createPersonalArchive: (input, requestId) => requestId
          ? productAction('createPersonalArchive', input, requestId) : callPage('createPersonalArchive', input),
        getPersonalArchiveCreateReceipt: (...args) => productAction('getPersonalArchiveCreateReceipt', ...args),
        acknowledgePersonalArchiveCreateReceipt: (requestId) => productAction('acknowledgePersonalArchiveCreateReceipt', requestId),
        getTaskHistoryEntry: (handoffId) => productAction('getTaskHistoryEntry', handoffId),
        getUpdateState: () => readUpdateState().then(observeUpdateState),
        takeReleaseOpenRequest: () => {
          const requested = pendingReleaseOpen;
          pendingReleaseOpen = false;
          return requested;
        },
        openVersionQueryConversation: typeof navigation?.openSession === 'function' ? async (recovery) => {
          const signal = scope.layout.beginNavigation();
          let sessionId;
          try {
            ({ sessionId } = await productAction('createVersionQueryConversation', ...(recovery ? [recovery] : [])));
            if (signal.aborted) return;
            await productAction('enableVersionQueryConversation', sessionId);
          } catch (error) {
            if (signal.aborted) return;
            if (sessionId) throw new Error('version-query-enable-failed', { cause: error });
            throw error;
          }
          if (signal.aborted) return;
          navigation.openSession(sessionId);
          const binding = scope.get('sessions')?.binding(sessionId);
          if (binding) scope.get('conversation')?.input?.requestDraftInitialization(binding, {
            prompt: '请查询 AI 一人公司版本和可用更新。', whenDraftExists: 'keep',
          });
        } : undefined,
        openHandoffSession: typeof navigation?.openSession === 'function' ? async (handoffId) => {
          const signal = scope.layout.beginNavigation();
          const binding = await productAction('getVerifiedHandoffSession', { handoffId });
          if (signal.aborted) return;
          const sessionId = binding?.sessionId;
          if (binding?.handoffId !== handoffId || typeof sessionId !== 'string' || !sessionId || sessionId.startsWith('synthetic-')) {
            throw new Error('handoff-session-unavailable');
          }
          navigation.openSession(sessionId);
          return { handoffId, sessionId };
        } : undefined,
        liveUpdate,
        getReleasePackageEvidence: () => callRemote(() => scope.remote.workbench.getReleasePackageEvidence()),
        setUpdateChannel: (input) => callPage('setUpdateChannel', input),
        checkForUpdateMetadata: () => callPage('checkForUpdateMetadata').then(observeUpdateState),
        refreshUpdateMetadata: () => callPage('refreshUpdateMetadata').then(observeUpdateState),
        checkForUpdates: () => callPage('checkForUpdates'),
        verifyImportedUpdatePackage: (input) => callPage('verifyImportedUpdatePackage', input),
        importOfflineUpdatePackage: (input) => callPage('importOfflineUpdatePackage', input),
        setExecutionConcurrency: (input) => callPage('setExecutionConcurrency', input),
        getMobileSharingPreview: () => productAction('getMobileSharingPreview'),
        getGoalWorkflow: (handoffId) => productAction('getGoalWorkflow', handoffId),
        inspectGoalWorkflowDeliveryFile: (input) => productAction('inspectGoalWorkflowDeliveryFile', input),
        getGoalWorkflowSuggestion: (handoffId) => productAction('getGoalWorkflowSuggestion', handoffId),
        updateGoalWorkflow: (input) => productAction('updateGoalWorkflow', input),
        recordGoalWorkflowDeliveryAcceptance: (input) => productAction('recordGoalWorkflowDeliveryAcceptance', input),
        getGoalWorkflowContinuation: (handoffId) => productAction('getGoalWorkflowContinuation', handoffId),
        answerGoalWorkflowDecision: (input) => productAction('answerGoalWorkflowDecision', input),
        revokeOsActionProposal: (input) => productAction('revokeOsActionProposal', input),
        getOsExecutionLocalReceipt: (handoffId) => productAction('getOsExecutionLocalReceipt', handoffId),
        previewGoalWorkflowContinuation: (input) => productAction('previewGoalWorkflowContinuation', input),
        getRecoveredReviewReworkState: (input) => productAction('getRecoveredReviewReworkState', input),
        getRecoveredReviewReworkStates: (input) => productAction('getRecoveredReviewReworkStates', input),
        previewRecoveredReviewRework: (input) => productAction('previewRecoveredReviewRework', input),
        approveRecoveredReviewRework: (input) => productAction('approveRecoveredReviewRework', input),
        reserveRecoveredReviewRework: (input) => productAction('reserveRecoveredReviewRework', input),
        previewRecoveredReviewReworkActivation: (input) => productAction('previewRecoveredReviewReworkActivation', input),
        activateRecoveredReviewRework: (input) => productAction('activateRecoveredReviewRework', input),
        revokeRecoveredReviewRework: (input) => productAction('revokeRecoveredReviewRework', input),
        previewFailedGoalWorkflowReview: (input) => productAction('previewFailedGoalWorkflowReview', input),
        approveFailedGoalWorkflowReview: (input) => productAction('approveFailedGoalWorkflowReview', input),
        startFailedGoalWorkflowReview: (input) => productAction('startFailedGoalWorkflowReview', input),
        issueGoalWorkflowContinuation: (input) => productAction('issueGoalWorkflowContinuation', input),
        getCeoProjectWorkspace: (input) => productAction('getCeoProjectWorkspace', input),
        approveCeoProjectWorkspace: (input) => productAction('approveCeoProjectWorkspace', input),
        revokeCeoProjectWorkspace: (input) => productAction('revokeCeoProjectWorkspace', input),
        pauseGoalWorkflowContinuation: (handoffId) => productAction('pauseGoalWorkflowContinuation', handoffId),
        resumeGoalWorkflowContinuation: (handoffId) => productAction('resumeGoalWorkflowContinuation', handoffId),
        cancelGoalWorkflowContinuation: (handoffId) => productAction('cancelGoalWorkflowContinuation', handoffId),
        listAssignedTaskControls: (handoffId) => productAction('listAssignedTaskControls', handoffId),
        previewAssignedTaskControl: (input) => productAction('previewAssignedTaskControl', input),
        issueAssignedTaskControl: (input) => productAction('issueAssignedTaskControl', input),
        revokeAssignedTaskControl: (input) => productAction('revokeAssignedTaskControl', input),
        createGoalWorkflowCollectionHandoff: (input) => productAction('createGoalWorkflowCollectionHandoff', input),
        getContextGovernance: (handoffId) => productAction('getContextGovernance', handoffId),
        getSemanticSearchStatus: () => productAction('getSemanticSearchStatus'),
        configureSemanticSearchModel: (directory) => productAction('configureSemanticSearchModel', directory),
        indexSemanticDocuments: (input) => productAction('indexSemanticDocuments', input),
        searchSemanticDocuments: (input) => productAction('searchSemanticDocuments', input),
        cancelSemanticOperation: (operationId) => productAction('cancelSemanticOperation', operationId),
        getSessionGovernanceEvents: (handoffId) => productAction('getSessionGovernanceEvents', handoffId),
        getSessionGovernanceOverview: (handoffId) => productAction('getSessionGovernanceOverview', handoffId),
        listSessionHistoryReadGrants: (eventId) => productAction('listSessionHistoryReadGrants', eventId),
        issueSessionHistoryReadGrant: (input) => productAction('issueSessionHistoryReadGrant', input),
        revokeSessionHistoryReadGrant: (input) => productAction('revokeSessionHistoryReadGrant', input),
        scanRequiredArchiveMaintenanceQueue: () => productAction('scanRequiredArchiveMaintenanceQueue'),
        dispatchRequiredArchiveMaintenance: (input) => productAction('dispatchRequiredArchiveMaintenance', input),
        listArchiveRoutineWriterPolicies: (input) => productAction('listArchiveRoutineWriterPolicies', input),
        issueArchiveRoutineWriterPolicy: (input) => productAction('issueArchiveRoutineWriterPolicy', input),
        revokeArchiveRoutineWriterPolicy: (input) => productAction('revokeArchiveRoutineWriterPolicy', input),
        saveContextCheckpoint: (input) => productAction('saveContextCheckpoint', input),
        prepareContextRotation: (input) => productAction('prepareContextRotation', input),
        readContextResumePacket: (input) => productAction('readContextResumePacket', input),
        getExecutionPlatformPreflight: (input = {}) => productAction('getExecutionPlatformPreflight', input),
        getTaskDelegationBudget: (handoffId) => productAction('getTaskDelegationBudget', handoffId),
        getTaskDelegationBudgetOverview: (handoffId) => productAction('getTaskDelegationBudget', handoffId, true),
        issueTaskDelegationBudget: (input) => productAction('issueTaskDelegationBudget', input),
        revokeTaskDelegationBudget: (input) => productAction('revokeTaskDelegationBudget', input),
        getNativeTextAuthorizationPreview: (input) => productAction('getNativeTextAuthorizationPreview', input),
        issueNativeTextAuthorization: (input) => productAction('issueNativeTextAuthorization', input),
        getNativeTextAuthorization: (handoffId) => productAction('getNativeTextAuthorization', handoffId),
        getTaskMemoryManifest: (handoffId) => productAction('getTaskMemoryManifest', handoffId),
        inspectTaskMemorySource: (input) => productAction('inspectTaskMemorySource', input),
        getTaskWorkspaceBinding: (handoffId) => productAction('getTaskWorkspaceBinding', handoffId),
        inspectTaskWorkspaceBinding: (handoffId) => productAction('inspectTaskWorkspaceBinding', handoffId),
        previewTaskWorkspaceBinding: (input) => productAction('previewTaskWorkspaceBinding', input),
        bindTaskWorkspace: (input) => productAction('bindTaskWorkspace', input),
        inspectTaskDeliverables: (...args) => productAction('inspectTaskDeliverables', ...args),
        listManagedSessionReuseCandidates: (handoffId) => productAction('listManagedSessionReuseCandidates', handoffId),
        previewManagedSessionReuse: (input) => productAction('previewManagedSessionReuse', input),
        issueManagedSessionHistoryGrant: (input) => productAction('issueManagedSessionHistoryGrant', input),
        chooseManagedSessionForHandoff: (input) => productAction('chooseManagedSessionForHandoff', input),
        ...(renderFactorySlot && { renderDshWorkspacePicker: props => renderFactorySlot('workspace.picker', props) }),
        getManagedSessionReuseChoice: (handoffId) => productAction('getManagedSessionReuseChoice', handoffId),
        previewUndispatchedNativeRetry: (handoffId) => productAction('previewUndispatchedNativeRetry', handoffId),
        prepareUndispatchedNativeRetry: (input) => productAction('prepareUndispatchedNativeRetry', input),
        listUndispatchedNativeRetryHistory: (handoffId) => productAction('listUndispatchedNativeRetryHistory', handoffId),
        revokeManagedSessionHistoryGrant: (input) => productAction('revokeManagedSessionHistoryGrant', input),
        revokeNativeTextAuthorization: (input) => productAction('revokeNativeTextAuthorization', input),
        inspectTaskRecoverySession: (handoffId) => productAction('inspectTaskRecoverySession', handoffId),
        listTaskModelRequestReceipts: (input) => productAction('listTaskModelRequestReceipts', input),
        inspectTaskContinuation: (handoffId) => productAction('inspectTaskContinuation', { handoffId }),
        approveTaskContinuation: (input) => productAction('approveTaskContinuation', input),
        continueTaskContinuation: (receiptId) => productAction('continueTaskContinuation', { receiptId }),
        cancelTaskContinuation: (receiptId) => productAction('cancelTaskContinuation', { receiptId }),
        listAgentSessionUsages: (agentId) => agentId === undefined
          ? productAction('listAgentSessionUsages')
          : productAction('listAgentSessionUsages', agentId),
        createUnassignedTargetHandoff: (input) => productAction('createUnassignedTargetHandoff', input),
        createUnassignedTargetAttributionHandoff: (input) => productAction('createUnassignedTargetAttributionHandoff', input),
        saveCeoPlanningTarget: (input) => productAction('saveCeoPlanningTarget', input),
        saveProjectCeoTarget: (input) => productAction('saveProjectCeoTarget', input),
        approveCeoOperatingCapability: (input) => productAction('approveCeoOperatingCapability', input),
        getCeoGoalPlan: (input) => productAction('getCeoGoalPlan', input),
        beginCeoGoal: (input) => productAction('beginCeoGoal', input),
        declineCeoGoalDecision: (input) => productAction('declineCeoGoalDecision', input),
        prepareCeoGoalPlan: (input) => productAction('prepareCeoGoalPlan', input),
        applyCeoGoalPlan: (input) => productAction('applyCeoGoalPlan', input),
        getCeoManualPatrol: () => productAction('getCeoManualPatrol'),
        runCeoManualPatrol: () => productAction('runCeoManualPatrol'),
        createCeoManualReviewHandoff: () => productAction('createCeoManualReviewHandoff'),
        prepareCeoScheduleIntake: () => productAction('prepareCeoScheduleIntake'),
        createCeoSchedule: (input) => productAction('createCeoSchedule', input),
        disableCeoSchedule: () => productAction('disableCeoSchedule'),
        getCeoControlledPatrolState: () => productAction('getCeoControlledPatrolState'),
        configureCeoLifecyclePatrol: (input) => productAction('configureCeoLifecyclePatrol', input),
        previewCeoControlledPatrolGrant: (input) => productAction('previewCeoControlledPatrolGrant', input),
        issueCeoControlledPatrolGrant: (input) => productAction('issueCeoControlledPatrolGrant', input),
        revokeCeoControlledPatrolGrant: (input) => productAction('revokeCeoControlledPatrolGrant', input),
        closeCeoControlledBlockedOccurrence: (input) => productAction('closeCeoControlledBlockedOccurrence', input),
        closeCeoControlledUnstartedOccurrence: (input) => productAction('closeCeoControlledUnstartedOccurrence', input),
        resumeCeoControlledPendingOccurrence: (input) => productAction('resumeCeoControlledPendingOccurrence', input),
        createCeoControlledSchedule: (input) => productAction('createCeoControlledSchedule', input),
        createTopicCandidateHandoff: (input) => productAction('createTopicCandidateHandoff', input),
        previewAgentRetirement: (agentId) => productAction('previewAgentRetirement', agentId),
        retireAgent: (input) => productAction('retireAgent', input),
        previewAgentReactivation: (agentId) => productAction('previewAgentReactivation', agentId),
        reactivateAgent: (input) => productAction('reactivateAgent', input),
        getAgentLifecycleReceipt: (kind, input) => productAction('getAgentLifecycleReceipt', kind, input),
        registerAgentTemplate: (input) => productAction('registerAgentTemplate', input),
        listAgentTemplates: (input = {}) => productAction('listAgentTemplates', input),
        listAgentTemplateVersions: (input) => productAction('listAgentTemplateVersions', input),
        getAgentTemplate: (input) => productAction('getAgentTemplate', input),
        previewAgentTemplate: (input) => productAction('previewAgentTemplate', input),
        getAgentCreateReceipt: (input) => productAction('getAgentCreateReceipt', input),
        getHandoffCreateReceipt: (input) => productAction('getHandoffCreateReceipt', input),
        getCeoGoalReadiness: () => productAction('getCeoGoalReadiness'),
        getOperatingPreferences: () => productAction('getOperatingPreferences'),
        saveOperatingPreference: (input) => productAction('saveOperatingPreference', input),
        listOperatingProjects: () => productAction('listOperatingProjects'),
        createOperatingProject: (input) => productAction('createOperatingProject', input),
        setOperatingCapabilityVersion: (input) => productAction('setOperatingCapabilityVersion', input),
        addOperatingProjectCapability: (input) => productAction('addOperatingProjectCapability', input),
        listOperatingSourceAttention: () => productAction('listOperatingSourceAttention'),
        listOperationsAttentionVisibility: () => productAction('listOperationsAttentionVisibility'),
        setOperationsAttentionVisibility: (input) => productAction('setOperationsAttentionVisibility', input),
        syncTaskAttentionRecords: (input) => productAction('syncTaskAttentionRecords', input),
        listTaskAttentionRecords: (input) => productAction('listTaskAttentionRecords', input),
        videoEditing: Object.freeze({
          ensureProjectVideoTeam: (input) => productAction('ensureVideoTaskTeam', input),
          selectOutputDirectory: (input) => productAction('selectVideoTaskOutputDirectory', input),
          preparePaths: (input) => productAction('prepareVideoTaskPaths', input),
          getTaskState: (input) => productAction('getVideoTaskState', input),
          openArtifact: (input) => productAction('openVideoTaskArtifact', input),
          renderVideo: (input) => productAction('renderVideoTask', input),
        }),
        readArchiveRecoveryConflict: (input) => productAction('readArchiveRecoveryConflict', input),
        listArchiveRecoveryEvidence: (input) => productAction('listArchiveRecoveryEvidence', input),
        readArchiveRecoveryEvidenceTask: (input) => productAction('readArchiveRecoveryEvidenceTask', input),
        reviewArchiveRecoveryTaskEvidence: (input) => productAction('reviewArchiveRecoveryTaskEvidence', input),
        decideArchiveRecoveryTaskEvidence: (input) => productAction('decideArchiveRecoveryTaskEvidence', input),
        prepareArchiveRecoveryTaskContinuation: (input) => productAction('prepareArchiveRecoveryTaskContinuation', input),
        getArchiveRecoveryState: (input) => productAction('getArchiveRecoveryState', input),
        backupArchiveRecovery: (input) => productAction('backupArchiveRecovery', input),
        registerArchiveRecoveryAttachment: (input) => productAction('registerArchiveRecoveryAttachment', input),
        unregisterArchiveRecoveryAttachment: (input) => productAction('unregisterArchiveRecoveryAttachment', input),
        verifyArchiveRecoveryAttachment: (input) => productAction('verifyArchiveRecoveryAttachment', input),
        setArchiveRecoveryAutoUpdate: (input) => productAction('setArchiveRecoveryAutoUpdate', input),
        restoreArchiveRecovery: (input) => productAction('restoreArchiveRecovery', input),
        getGitHubProjectBinding: (input) => productAction('getGitHubProjectBinding', input),
        bindGitHubProject: (input) => productAction('bindGitHubProject', input),
        setGitHubProjectStatus: (input) => productAction('setGitHubProjectStatus', input),
        setGitHubTrafficPermission: (input) => productAction('setGitHubTrafficPermission', input),
        refreshGitHubProject: (input) => productAction('refreshGitHubProject', input),
        getGitHubProjectObservations: (input) => productAction('getGitHubProjectObservations', input),
        listGitHubProjectHistory: (input) => productAction('listGitHubProjectHistory', input),
        listGitHubProjectSources: (input) => productAction('listGitHubProjectSources', input),
        listGitHubUpgradeReleases: () => productAction('listGitHubUpgradeReleases'),
        refreshGitHubUpgradeRelease: () => productAction('refreshGitHubUpgradeRelease'),
        createGitHubUpgradeHandoff: (input) => productAction('createGitHubUpgradeHandoff', input),
        getGitHubUpgradeChecklist: (input) => productAction('getGitHubUpgradeChecklist', input),
        saveGitHubUpgradeCheck: (input) => productAction('saveGitHubUpgradeCheck', input),
        decideGitHubUpgradeChecklist: (input) => productAction('decideGitHubUpgradeChecklist', input),
        listStaffingProposals: (input) => productAction('listStaffingProposals', input),
        previewStaffingProposal: (input) => productAction('previewStaffingProposal', input),
        confirmStaffingProposalDraft: (input) => productAction('confirmStaffingProposalDraft', input),
        listAgentProfileVersions: (agentId) => productAction('listAgentProfileVersions', agentId),
        getAgentProfileVersion: (input) => productAction('getAgentProfileVersion', input),
        deleteAgent: (agentId) => productAction('deleteAgent', agentId),
        deleteCard: (cardId) => productAction('deleteCard', cardId),
        listArchivedTasks: () => productAction('listArchivedTasks'),
        readArchivedTask: (input) => productAction('readArchivedTask', input),
        changeTaskArchive: (input) => productAction('changeTaskArchive', input),
        listArchivedCards: () => productAction('listArchivedCards'),
        setCardArchived: (input) => productAction('setCardArchived', input),
        getArchiveLocation: () => productAction('getArchiveLocation'),
        getArchiveOverview: () => productAction('getArchiveOverview'),
        checkArchiveStructure: (bindingId) => productAction('checkArchiveStructure', bindingId),
        previewArchiveConnection: (bindingId) => productAction('previewArchiveConnection', bindingId),
        getArchiveHealthState: () => productAction('getArchiveHealthState'),
        setArchiveHealthPolicy: (input) => productAction('setArchiveHealthPolicy', input),
        runArchiveHealthCheck: (bindingId) => productAction('runArchiveHealthCheck', bindingId),
        getArchiveBatchState: (bindingId) => productAction('getArchiveBatchState', bindingId),
        previewArchiveBatch: (input) => productAction('previewArchiveBatch', input),
        previewArchiveBatchRecovery: (input) => productAction('previewArchiveBatchRecovery', input),
        applyArchiveBatch: (input) => productAction('applyArchiveBatch', input),
        recoverArchiveBatch: (input) => productAction('recoverArchiveBatch', input),
        createArchiveLocation: () => productAction('createArchiveLocation'),
        bindArchiveLocation: (input, options) => productAction('bindArchiveLocation', input, options),
        chooseArchiveDirectory: () => productAction('chooseArchiveDirectory'),
        listArchiveEntries: (relativePath, bindingId) => bindingId
          ? productAction('listArchiveEntries', relativePath, bindingId) : productAction('listArchiveEntries', relativePath),
        searchArchiveEntries: (query, options) => options === undefined
          ? productAction('searchArchiveEntries', query)
          : productAction('searchArchiveEntries', query, options),
        previewArchiveEntry: (relativePath, bindingId) => bindingId
          ? productAction('previewArchiveEntry', relativePath, bindingId) : productAction('previewArchiveEntry', relativePath),
        listCardArchiveLinks: (cardId) => productAction('listCardArchiveLinks', cardId),
        cardArchivePassages: (cardId, input) => productAction('cardArchivePassages', cardId, input),
        saveCardArchiveLink: (cardId, relativePath, bindingId) => bindingId
          ? productAction('saveCardArchiveLink', cardId, relativePath, bindingId) : productAction('saveCardArchiveLink', cardId, relativePath),
        removeCardArchiveLink: (cardId, relativePath, bindingId) => bindingId
          ? productAction('removeCardArchiveLink', cardId, relativePath, bindingId) : productAction('removeCardArchiveLink', cardId, relativePath),
        syncArchiveCards: (bindingId, digest) => productAction('syncArchiveCards', bindingId, digest),
        listArchiveCardSources: (cardId, bindingId) => bindingId
          ? productAction('listArchiveCardSources', cardId, bindingId) : productAction('listArchiveCardSources', cardId),
        getImportedDocumentLibrary: () => productAction('getImportedDocumentLibrary'),
        configureImportedDocumentOcr: (input) => productAction('configureImportedDocumentOcr', input),
        previewImportedDocument: (input) => productAction('previewImportedDocument', input),
        cancelImportedDocumentPreview: (operationId) => productAction('cancelImportedDocumentPreview', operationId),
        confirmImportedDocument: (previewToken) => productAction('confirmImportedDocument', previewToken),
        listImportedDocuments: () => productAction('listImportedDocuments'),
        searchImportedDocuments: (query) => productAction('searchImportedDocuments', query),
        readImportedDocument: (id) => productAction('readImportedDocument', id),
        readImportedDocumentSource: (input) => productAction('readImportedDocumentSource', input),
        createAssistantTask: (input) => productAction('createAssistantTask', input),
        generateAssistantProfile: (input) => productAction('generateAssistantProfile', input),
        getAssistantModelInfo: () => productAction('getAssistantModelInfo'),
        listLocalTextModels: () => productAction('listLocalTextModels'),
        getAgentLocalTextModel: (agentId) => productAction('getAgentLocalTextModel', agentId),
        setAgentLocalTextModel: (input) => productAction('setAgentLocalTextModel', input),
        listDshAgentModels: () => productAction('listDshAgentModels'),
        getDshAgentModel: (agentId) => productAction('getDshAgentModel', agentId),
        setDshAgentModel: (input) => productAction('setDshAgentModel', input),
        getLocalTextExecutionInfo: (handoffId) => productAction('getLocalTextExecutionInfo', handoffId),
        startLocalTextExecution: (input) => productAction('startLocalTextExecution', input),
        refreshLocalTextExecution: (input) => productAction('refreshLocalTextExecution', input),
        listArchiveMaintenanceProposals: (handoffId) => productAction('listArchiveMaintenanceProposals', handoffId),
        getArchiveMaintenanceOwnerView: (input) => productAction('getArchiveMaintenanceOwnerView', input),
        reviewArchiveMaintenanceByOwner: (input) => productAction('reviewArchiveMaintenanceByOwner', input),
        prepareArchiveMaintenanceWriteGrant: (input) => productAction('prepareArchiveMaintenanceWriteGrant', input),
        createArchiveMaintenanceReviewHandoff: (input) => productAction('createArchiveMaintenanceReviewHandoff', input),
        recordArchiveMaintenanceIndependentReview: (input) => productAction('recordArchiveMaintenanceIndependentReview', input),
        attachContextArchiveProposal: (input) => productAction('attachContextArchiveProposal', input),
        reconcileArchiveMaintenanceProposal: (id) => productAction('reconcileArchiveMaintenanceProposal', id),
        applyArchiveMaintenanceProposal: (input) => productAction('applyArchiveMaintenanceProposal', input),
        recoverArchiveMaintenanceProposal: (input) => productAction('recoverArchiveMaintenanceProposal', input),
        ...createDouyinProductActionAdapter(productAction),
        listReferenceSuggestions: (input) => productAction('listReferenceSuggestions', input),
        createReferenceSuggestion: (input) => productAction('createReferenceSuggestion', input),
        recordReferenceSuggestionFeedback: (input) => productAction('recordReferenceSuggestionFeedback', input),
        listReferenceSuggestionFeedback: (input) => productAction('listReferenceSuggestionFeedback', input),
        saveProjectProgress: (input) => callPage('saveProjectProgress', input),
        exploreTopic: (input) => callPage('exploreTopic', input),
        searchPublicTopicOnce: (input) => callPage('searchPublicTopicOnce', input),
        previewPublicTopicSearchAuthorization: (input) => productAction('previewPublicTopicSearchAuthorization', input),
        issuePublicTopicSearchAuthorization: (input) => productAction('issuePublicTopicSearchAuthorization', input),
        revokePublicTopicSearchAuthorization: (input) => productAction('revokePublicTopicSearchAuthorization', input),
        getPublicTopicSearchAuthorizations: () => productAction('getPublicTopicSearchAuthorizations'),
        listAgentDiscoveryProposals: () => productAction('listAgentDiscoveryProposals'),
        previewAgentDiscoveryContext: (input) => productAction('previewAgentDiscoveryContext', input),
        approveAgentDiscoveryContext: (input) => productAction('approveAgentDiscoveryContext', input),
        revokeAgentDiscoveryContext: (input) => productAction('revokeAgentDiscoveryContext', input),
        bindAgentDiscoveryProposalSearchApproval: (input) => productAction('bindAgentDiscoveryProposalSearchApproval', input),
        searchAgentDiscoveryProposalOnce: (input) => productAction('searchAgentDiscoveryProposalOnce', input),
        captureCompletedAgentDiscoveryReview: (input) => productAction('captureCompletedAgentDiscoveryReview', input),
        prepareModelTrial: (input) => callPage('prepareModelTrial', input),
        saveLongTermModelContractDraft: (input) => callPage('saveLongTermModelContractDraft', input),
        confirmModelTrialConditions: (input) => callPage('confirmModelTrialConditions', input),
        revokeModelTrialConditionConfirmation: (input) => callPage('revokeModelTrialConditionConfirmation', input),
        runPreparedModelTrialOnce: (input) => callPage('runPreparedModelTrialOnce', input),
        reconcileModelTrialAttempt: (input) => callPage('reconcileModelTrialAttempt', input),
        runSyntheticOfflineTrial: (input) => callPage('runSyntheticOfflineTrial', input),
        startSyntheticArchiveDrill: () => callPage('startSyntheticArchiveDrill'),
        reviewSyntheticArchiveDrill: (input) => callPage('reviewSyntheticArchiveDrill', input),
        confirmSyntheticArchiveDrill: (input) => callPage('confirmSyntheticArchiveDrill', input),
        rollbackSyntheticArchiveDrill: (input) => callPage('rollbackSyntheticArchiveDrill', input),
        issueSyntheticReadGrant: (input) => {
          const requestStartedAt = performance.now();
          return callPage('issueSyntheticReadGrant', input)
            .then((state) => addClientReadDeadline(state, requestStartedAt));
        },
        readSyntheticResource: (input) => callPage('readSyntheticResource', input),
        revokeSyntheticReadGrant: (input) => callPage('revokeSyntheticReadGrant', input),
        createExecutionPermissionRequest: (input) => callPage('createExecutionPermissionRequest', input),
        getExecutionPermissionRequest: (handoffId, permissionRequestId) => productAction('getExecutionPermissionRequest', handoffId, permissionRequestId),
        chooseExecutionProjectRoot: (input) => productAction('chooseExecutionProjectRoot', input),
        previewExecutionPermissionApproval: (input) => productAction('previewExecutionPermissionApproval', input),
        approveExecutionPermissionRequest: (input) => productAction('approveExecutionPermissionRequest', input),
        revokeExecutionPermissionGrant: (input) => productAction('revokeExecutionPermissionGrant', input),
        createReviewRequest: (input) => callPage('createReviewRequest', input),
        decideReviewRequest: (input) => callPage('decideReviewRequest', input),
        submitIndependentReview: (input) => callPage('submitIndependentReview', input),
        getCard: (id) => callPage('getCard', id),
        listCardLinks: (id) => callPage('listCardLinks', id),
        listMetricHistory: (cardId, metricId) => callPage('listMetricHistory', cardId, metricId).then((result) => result.items),
        addCardLink: (input) => callPage('addCardLink', input),
        removeCardLink: (input) => callPage('removeCardLink', input),
        saveCard: (value) => callPage('saveCard', value),
        saveMetric: (value) => callPage('saveMetric', value),
        createAgent: ({ ceoStaffing, ...input }) => {
          if (!ceoStaffing) return callPage('createAgent', input);
          const { targetId, handoffId, proposalDigest, projectName } = ceoStaffing;
          return productAction('createCeoStaffingAgent', { targetId, handoffId, proposalDigest, projectName, input });
        },
        updateAgent: (value) => callPage('updateAgent', value),
        createPosition: (value) => callPage('createPosition', value),
        updatePosition: (value) => callPage('updatePosition', value),
        createSkill: (value) => callPage('createSkill', value),
        listPublicSkillSources: () => productAction('listPublicSkillSources'),
        previewPublicSkillSource: (url) => productAction('previewPublicSkillSource', { url }),
        updateSkill: (value) => callPage('updateSkill', value),
        createHandoff: (value) => callPage('createHandoff', value),
        createQueryFollowup: (value) => callPage('createQueryFollowup', value),
        saveUnassignedTarget: (value) => callPage('saveUnassignedTarget', value),
        updateUnassignedTargetCard: (value) => callPage('updateUnassignedTargetCard', value),
        executeHandoff: (id) => callPage('executeHandoff', id),
        cancelQueuedHandoff: (id) => callPage('cancelQueuedHandoff', id),
        refreshHandoff: (id) => callPage('refreshHandoff', id),
        getHandoff: (id) => callPage('getHandoff', id),
      };
      return React.createElement(WorkbenchWithReleaseDiscovery, { adapter, updateNotice });
    }
  });

  ctx.effect(() => async () => {
    stopUpdateObservation();
    await panelFiber.dispose();
    await unmountRemote();
    style.remove();
  }, 'dsh-workbench.client');
}

function PanelIcon({ size = 18, active = false }) {
  return React.createElement('span', {
    'aria-hidden': true,
    style: { display: 'grid', placeItems: 'center', width: size, height: size, color: active ? '#8ed5d1' : 'currentColor', fontSize: Math.max(12, size - 3), fontWeight: 800 },
  }, '工');
}
