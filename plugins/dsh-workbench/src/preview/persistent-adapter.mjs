export function createPersistentPreviewAdapter(fixtureAdapter, { githubTrial = false, operationsTrial = false } = {}) {
  const persistent = new Set([
    'getWorkspace', 'getCard', 'listCardLinks', 'listMetricHistory', 'saveCard', 'saveMetric', 'deleteCard',
    'createAgent', 'updateAgent', 'deleteAgent', 'saveProjectProgress', 'createHandoff', 'getHandoffCreateReceipt', 'saveUnassignedTarget', 'updateUnassignedTargetCard', 'addCardLink', 'removeCardLink',
    'createReviewRequest', 'decideReviewRequest', 'createExecutionPermissionRequest',
    'createAssistantTask', 'generateAssistantProfile', 'getArchiveLocation', 'getArchiveOverview', 'createArchiveLocation', 'bindArchiveLocation',
    'listArchiveEntries', 'searchArchiveEntries', 'previewArchiveEntry', 'readArchiveDocument', 'listCardArchiveLinks', 'saveCardArchiveLink', 'removeCardArchiveLink', 'cardArchivePassages', 'chooseArchiveDirectory', 'previewArchiveConnection', 'syncArchiveCards', 'listArchiveCardSources',
    'checkTaskReadScope',
    'getAssistantModelInfo',
    'runPreviewArchiveSummarySample',
    'refreshPreviewArchiveSummary',
    'runProjectPilotResult',
    'getGoalWorkflow', 'getGoalWorkflowSuggestion', 'updateGoalWorkflow',
    'getLocalTextExecutionInfo', 'startLocalTextExecution', 'refreshLocalTextExecution',
    'listLocalTextModels', 'getAgentLocalTextModel', 'setAgentLocalTextModel',
    'createArchiveMaintenanceProposal', 'getArchiveMaintenanceSummary', 'getArchiveMaintenanceOwnerView',
    'reconcileArchiveMaintenanceProposal', 'applyArchiveMaintenanceProposal', 'recoverArchiveMaintenanceProposal', 'listArchiveMaintenanceProposals',
    'createUnassignedTargetHandoff',
    'getProjectDouyin', 'setProjectDouyinEnabled', 'refreshProjectDouyin',
    'getDouyinObservationState', 'listDouyinObservationSnapshots', 'listDouyinObservationDrafts', 'listDouyinTrialRecords', 'getDouyinHandoffEvidence',
    'openDouyinLogin', 'probeDouyinAccount', 'bindDouyinAccount', 'clearDouyinAccountBinding', 'enableDouyinTracking',
    'disableDouyinTracking', 'setDouyinSelectedWork', 'syncDouyinObservation', 'syncDouyinObservationIfDue',
    'importDouyinObservation',
    'getOperatingPreferences', 'saveOperatingPreference',
    'listOperatingProjects', 'createOperatingProject', 'addOperatingProjectCapability', 'setOperatingCapabilityVersion',
    'listOperatingSourceAttention', 'listOperationsAttentionVisibility', 'setOperationsAttentionVisibility',
    'getGitHubProjectBinding', 'bindGitHubProject', 'setGitHubProjectStatus', 'setGitHubTrafficPermission',
    'refreshGitHubProject', 'getGitHubProjectObservations', 'listGitHubProjectHistory', 'listGitHubProjectSources',
    'getHandoff', 'listGitHubUpgradeReleases', 'refreshGitHubUpgradeRelease', 'createGitHubUpgradeHandoff',
    'getGitHubUpgradeChecklist', 'saveGitHubUpgradeCheck', 'decideGitHubUpgradeChecklist',
    'listReferenceSuggestions', 'createReferenceSuggestion', 'recordReferenceSuggestionFeedback', 'listReferenceSuggestionFeedback',
    'createDouyinVideoHandoffDraft', 'createDouyinVideoTrialRecord', 'updateDouyinVideoHandoffDraft', 'createDouyinDraftHandoff',
  ]);
  if (operationsTrial) for (const action of [
    'registerAgentTemplate', 'listAgentTemplates', 'listAgentTemplateVersions', 'getAgentTemplate', 'previewAgentTemplate',
    'listAgentProfileVersions', 'getAgentProfileVersion', 'syncTaskAttentionRecords', 'listTaskAttentionRecords',
  ]) persistent.add(action);
  return new Proxy(fixtureAdapter, {
    get(target, property) {
      if (property === 'persistentPreview') return true;
      if (property === 'githubTrial') return githubTrial === true;
      if (property === 'operationsTrial') return operationsTrial === true;
      if (typeof property !== 'string' || !persistent.has(property)) return Reflect.get(target, property);
      return async (...args) => {
        const response = await fetch(`/__preview-api/${property}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `preview-api-${response.status}`);
        if (property !== 'getWorkspace') return result.value;
        const simulation = await target.getWorkspace();
        return { ...simulation, ...result.value };
      };
    },
  });
}
