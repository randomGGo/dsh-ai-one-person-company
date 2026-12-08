import * as z from 'zod';
import { workbenchPageEndpoint } from '../shared/workbench-page-endpoints.mjs';
import { validPersonalArchiveInput } from '../shared/personal-archive.mjs';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';
import { agentInput, cardInput, cardLinkInput, createReviewRequestInput, decideReviewRequestInput, executionPermissionRequestInput, handoffInput, id, independentReviewInput, metricInput, modelTrialConditionConfirmationInput, modelTrialConditionRevocationInput, modelTrialPreparationInput, modelTrialRunInput, longTermModelContractDraftInput, positionInput, projectProgressInput, publicTopicSearchInput, queryFollowupInput, skillInput, syntheticArchiveDrillConfirmationInput, syntheticArchiveDrillReviewInput, syntheticOfflineTrialInput, syntheticReadGrantIssueInput, syntheticReadInput, syntheticReadRevokeInput, topicExplorationInput, unassignedTargetCardInput, unassignedTargetInput, updateAgentInput, updatePositionInput, updateSkillInput } from './schemas.mjs';

const anyObject = () => z.record(z.string(), z.unknown());
const jsonResult = (symbol) => ({ mode: 'strict', typeSymbol: `@local/dsh-workbench/types#${symbol}`, create: anyObject, jsonSchema: { type: 'object', additionalProperties: true } });
const stringArg = { mode: 'strict', typeSymbol: '@local/dsh-workbench/types#Id', create: id, jsonSchema: { type: 'string', minLength: 1, maxLength: 80 } };
const objectArg = (symbol, schema) => ({ mode: 'strict', typeSymbol: `@local/dsh-workbench/types#${symbol}`, create: schema, jsonSchema: { type: 'object', additionalProperties: true } });

const instanceCodec = { mode: 'strict', typeSymbol: '@local/dsh-workbench/types#HostInstanceId',
  create: () => z.string().uuid(), jsonSchema: { type: 'string', format: 'uuid' } };

const productActionInput = () => z.object({
  method: z.string().min(1).max(100),
  args: z.array(z.unknown()).max(3),
}).strict();
const genericArchiveFileInput = () => z.object({ path: z.string().min(1).max(240) }).strict();
const genericArchivePreferenceInput = () => z.object({ preference: z.string().max(600) }).strict();
const genericArchiveUsageInput = () => z.object({ handoffId: z.string().min(1).max(120), source: z.enum(['manual', 'ceo']) }).strict();
const personalArchiveInput = () => z.record(z.string(), z.unknown()).refine(input => validPersonalArchiveInput(input));
const executionConcurrencyInput = () => z.object({ maxConcurrent: z.number().int().min(1) }).strict();
const workspaceRefreshInput = () => z.object({ revision: z.string().uuid() }).strict();
const updateMaintenanceInput = () => z.object({ operationId: z.string().uuid() }).strict();
const updateChannelInput = () => z.object({ channel: z.enum(['stable', 'test']) }).strict();
const offlineUpdateInput = () => z.object({
  fileName: z.string().min(5).max(184).regex(/^[A-Za-z0-9._-]+\.zip$/i),
  bytesBase64: z.string().min(1).max(45 * 1024 * 1024),
}).strict();

const workbenchMethods = Object.fromEntries([
    ['getWorkspace', [], 'Workspace'],
    ['getWorkspaceRefresh', [{ name: 'input', source: 'json', codec: objectArg('WorkspaceRefreshInput', workspaceRefreshInput), strictCodec: objectArg('WorkspaceRefreshInput', workspaceRefreshInput) }], 'WorkspaceRefresh'],
    ['getUpdateState', [], 'UpdateState'],
    ['getReleasePackageEvidence', [], 'ReleasePackageEvidence'],
    ...['beginUpdateMaintenance', 'endUpdateMaintenance'].map((name) => {
      const codec = objectArg('UpdateMaintenanceInput', updateMaintenanceInput);
      return [name, [{ name: 'input', source: 'json', codec, strictCodec: codec }], 'UpdateMaintenanceState'];
    }),
    ['updateQueueCheckpoint', (() => {
      const codec = objectArg('UpdateQueueCheckpointInput', () => z.object({
        operationId: z.string().uuid(), state: z.enum(['plan', 'park', 'resume']),
      }).strict());
      return [{ name: 'input', source: 'json', codec, strictCodec: codec }];
    })(), 'UpdateQueueCheckpoint'],
    ['setUpdateChannel', [{ name: 'input', source: 'json', codec: objectArg('UpdateChannelInput', updateChannelInput), strictCodec: objectArg('UpdateChannelInput', updateChannelInput) }], 'UpdateState'],
    ['checkForUpdateMetadata', [], 'UpdateState'],
    ['refreshUpdateMetadata', [], 'UpdateState'],
    ['checkForUpdates', [], 'UpdateState'],
    ['verifyImportedUpdatePackage', (() => {
      const codec = objectArg('ImportedUpdateSourceInput', () => z.object({ expectedArchiveDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).strict());
      return [{ name: 'input', source: 'json', codec, strictCodec: codec }];
    })(), 'UpdateState'],
    ['importOfflineUpdatePackage', [{ name: 'input', source: 'json', codec: objectArg('OfflineUpdateInput', offlineUpdateInput), strictCodec: objectArg('OfflineUpdateInput', offlineUpdateInput) }], 'UpdateState'],
    ['setExecutionConcurrency', [{ name: 'input', source: 'json', codec: objectArg('ExecutionConcurrencyInput', executionConcurrencyInput), strictCodec: objectArg('ExecutionConcurrencyInput', executionConcurrencyInput) }], 'ExecutionSettings'],
    ['invokeProductAction', [{ name: 'input', source: 'json', codec: objectArg('ProductActionInput', productActionInput), strictCodec: objectArg('ProductActionInput', productActionInput) }], 'ProductActionResult'],
    ['getGenericArchiveState', [], 'GenericArchiveState'],
    ['previewGenericArchiveFile', [{ name: 'input', source: 'json', codec: objectArg('GenericArchiveFileInput', genericArchiveFileInput), strictCodec: objectArg('GenericArchiveFileInput', genericArchiveFileInput) }], 'GenericArchiveFilePreview'],
    ['saveGenericArchivePreference', [{ name: 'input', source: 'json', codec: objectArg('GenericArchivePreferenceInput', genericArchivePreferenceInput), strictCodec: objectArg('GenericArchivePreferenceInput', genericArchivePreferenceInput) }], 'GenericArchivePreferenceSave'],
    ['recordGenericArchiveUsage', [{ name: 'input', source: 'json', codec: objectArg('GenericArchiveUsageInput', genericArchiveUsageInput), strictCodec: objectArg('GenericArchiveUsageInput', genericArchiveUsageInput) }], 'GenericArchiveUsageReceipt'],
    ['createPersonalArchive', [{ name: 'input', source: 'json', codec: objectArg('PersonalArchiveInput', personalArchiveInput), strictCodec: objectArg('PersonalArchiveInput', personalArchiveInput) }], 'PersonalArchiveLocation'],
    ['saveProjectProgress', [{ name: 'input', source: 'json', codec: objectArg('ProjectProgressInput', projectProgressInput), strictCodec: objectArg('ProjectProgressInput', projectProgressInput) }], 'ProjectProgress'],
    ['exploreTopic', [{ name: 'input', source: 'json', codec: objectArg('TopicExplorationInput', topicExplorationInput), strictCodec: objectArg('TopicExplorationInput', topicExplorationInput) }], 'TopicExplorationReceipt'],
    ['searchPublicTopicOnce', [{ name: 'input', source: 'json', codec: objectArg('PublicTopicSearchInput', publicTopicSearchInput), strictCodec: objectArg('PublicTopicSearchInput', publicTopicSearchInput) }], 'TopicExplorationReceipt'],
    ['prepareModelTrial', [{ name: 'input', source: 'json', codec: objectArg('ModelTrialPreparationInput', modelTrialPreparationInput), strictCodec: objectArg('ModelTrialPreparationInput', modelTrialPreparationInput) }], 'ModelTrialPreparation'],
    ['saveLongTermModelContractDraft', [{ name: 'input', source: 'json', codec: objectArg('LongTermModelContractDraftInput', longTermModelContractDraftInput), strictCodec: objectArg('LongTermModelContractDraftInput', longTermModelContractDraftInput) }], 'LongTermModelContractDraft'],
    ['confirmModelTrialConditions', [{ name: 'input', source: 'json', codec: objectArg('ModelTrialConditionConfirmationInput', modelTrialConditionConfirmationInput), strictCodec: objectArg('ModelTrialConditionConfirmationInput', modelTrialConditionConfirmationInput) }], 'ModelTrialConditionConfirmation'],
    ['revokeModelTrialConditionConfirmation', [{ name: 'input', source: 'json', codec: objectArg('ModelTrialConditionRevocationInput', modelTrialConditionRevocationInput), strictCodec: objectArg('ModelTrialConditionRevocationInput', modelTrialConditionRevocationInput) }], 'ModelTrialConditionConfirmation'],
    ['runPreparedModelTrialOnce', [{ name: 'input', source: 'json', codec: objectArg('ModelTrialRunInput', modelTrialRunInput), strictCodec: objectArg('ModelTrialRunInput', modelTrialRunInput) }], 'ModelTrialAttempt'],
    ['reconcileModelTrialAttempt', [{ name: 'input', source: 'json', codec: objectArg('ModelTrialReconcileInput', modelTrialRunInput), strictCodec: objectArg('ModelTrialReconcileInput', modelTrialRunInput) }], 'ModelTrialAttempt'],
    ['runSyntheticOfflineTrial', [{ name: 'input', source: 'json', codec: objectArg('SyntheticOfflineTrialInput', syntheticOfflineTrialInput), strictCodec: objectArg('SyntheticOfflineTrialInput', syntheticOfflineTrialInput) }], 'SyntheticOfflineTrial'],
    ['startSyntheticArchiveDrill', [], 'SyntheticArchiveDrill'],
    ['reviewSyntheticArchiveDrill', [{ name: 'input', source: 'json', codec: objectArg('SyntheticArchiveDrillReviewInput', syntheticArchiveDrillReviewInput), strictCodec: objectArg('SyntheticArchiveDrillReviewInput', syntheticArchiveDrillReviewInput) }], 'SyntheticArchiveDrill'],
    ['confirmSyntheticArchiveDrill', [{ name: 'input', source: 'json', codec: objectArg('SyntheticArchiveDrillConfirmationInput', syntheticArchiveDrillConfirmationInput), strictCodec: objectArg('SyntheticArchiveDrillConfirmationInput', syntheticArchiveDrillConfirmationInput) }], 'SyntheticArchiveDrill'],
    ['rollbackSyntheticArchiveDrill', [{ name: 'input', source: 'json', codec: objectArg('SyntheticArchiveDrillConfirmationInput', syntheticArchiveDrillConfirmationInput), strictCodec: objectArg('SyntheticArchiveDrillConfirmationInput', syntheticArchiveDrillConfirmationInput) }], 'SyntheticArchiveDrill'],
    ['issueSyntheticReadGrant', [{ name: 'input', source: 'json', codec: objectArg('SyntheticReadGrantIssueInput', syntheticReadGrantIssueInput), strictCodec: objectArg('SyntheticReadGrantIssueInput', syntheticReadGrantIssueInput) }], 'SyntheticReadState'],
    ['readSyntheticResource', [{ name: 'input', source: 'json', codec: objectArg('SyntheticReadInput', syntheticReadInput), strictCodec: objectArg('SyntheticReadInput', syntheticReadInput) }], 'SyntheticReadReceipt'],
    ['revokeSyntheticReadGrant', [{ name: 'input', source: 'json', codec: objectArg('SyntheticReadRevokeInput', syntheticReadRevokeInput), strictCodec: objectArg('SyntheticReadRevokeInput', syntheticReadRevokeInput) }], 'SyntheticReadGrant'],
    ['createExecutionPermissionRequest', [{ name: 'input', source: 'json', codec: objectArg('ExecutionPermissionRequestInput', executionPermissionRequestInput), strictCodec: objectArg('ExecutionPermissionRequestInput', executionPermissionRequestInput) }], 'ExecutionPermissionRequest'],
    ['createReviewRequest', [{ name: 'input', source: 'json', codec: objectArg('CreateReviewRequestInput', createReviewRequestInput), strictCodec: objectArg('CreateReviewRequestInput', createReviewRequestInput) }], 'ReviewRequest'],
    ['decideReviewRequest', [{ name: 'input', source: 'json', codec: objectArg('DecideReviewRequestInput', decideReviewRequestInput), strictCodec: objectArg('DecideReviewRequestInput', decideReviewRequestInput) }], 'ReviewRequest'],
    ['submitIndependentReview', [{ name: 'input', source: 'json', codec: objectArg('IndependentReviewInput', independentReviewInput), strictCodec: objectArg('IndependentReviewInput', independentReviewInput) }], 'ReviewRequest'],
    ['getCard', [{ name: 'cardId', source: 'json', codec: stringArg, strictCodec: stringArg }], 'Card'],
    ['listCardLinks', [{ name: 'cardId', source: 'json', codec: stringArg, strictCodec: stringArg }], 'CardLinks'],
    ['listMetricHistory', [{ name: 'cardId', source: 'json', codec: stringArg, strictCodec: stringArg }, { name: 'metricId', source: 'json', codec: stringArg, strictCodec: stringArg }], 'MetricHistory'],
    ['addCardLink', [{ name: 'input', source: 'json', codec: objectArg('CardLinkInput', cardLinkInput), strictCodec: objectArg('CardLinkInput', cardLinkInput) }], 'CardLink'],
    ['removeCardLink', [{ name: 'input', source: 'json', codec: objectArg('CardLinkInput', cardLinkInput), strictCodec: objectArg('CardLinkInput', cardLinkInput) }], 'CardLinkRemoval'],
    ['saveCard', [{ name: 'input', source: 'json', codec: objectArg('CardInput', cardInput), strictCodec: objectArg('CardInput', cardInput) }], 'Card'],
    ['saveMetric', [{ name: 'input', source: 'json', codec: objectArg('MetricInput', metricInput), strictCodec: objectArg('MetricInput', metricInput) }], 'Card'],
    ['createAgent', [{ name: 'input', source: 'json', codec: objectArg('AgentInput', agentInput), strictCodec: objectArg('AgentInput', agentInput) }], 'Agent'],
    ['updateAgent', [{ name: 'input', source: 'json', codec: objectArg('UpdateAgentInput', updateAgentInput), strictCodec: objectArg('UpdateAgentInput', updateAgentInput) }], 'Agent'],
    ['createPosition', [{ name: 'input', source: 'json', codec: objectArg('PositionInput', positionInput), strictCodec: objectArg('PositionInput', positionInput) }], 'Position'],
    ['updatePosition', [{ name: 'input', source: 'json', codec: objectArg('UpdatePositionInput', updatePositionInput), strictCodec: objectArg('UpdatePositionInput', updatePositionInput) }], 'Position'],
    ['createSkill', [{ name: 'input', source: 'json', codec: objectArg('SkillInput', skillInput), strictCodec: objectArg('SkillInput', skillInput) }], 'Skill'],
    ['updateSkill', [{ name: 'input', source: 'json', codec: objectArg('UpdateSkillInput', updateSkillInput), strictCodec: objectArg('UpdateSkillInput', updateSkillInput) }], 'Skill'],
    ['createHandoff', [{ name: 'input', source: 'json', codec: objectArg('HandoffInput', handoffInput), strictCodec: objectArg('HandoffInput', handoffInput) }], 'Handoff'],
    ['createQueryFollowup', [{ name: 'input', source: 'json', codec: objectArg('QueryFollowupInput', queryFollowupInput), strictCodec: objectArg('QueryFollowupInput', queryFollowupInput) }], 'Handoff'],
    ['saveUnassignedTarget', [{ name: 'input', source: 'json', codec: objectArg('UnassignedTargetInput', unassignedTargetInput), strictCodec: objectArg('UnassignedTargetInput', unassignedTargetInput) }], 'UnassignedTarget'],
    ['updateUnassignedTargetCard', [{ name: 'input', source: 'json', codec: objectArg('UnassignedTargetCardInput', unassignedTargetCardInput), strictCodec: objectArg('UnassignedTargetCardInput', unassignedTargetCardInput) }], 'UnassignedTarget'],
    ['executeHandoff', [{ name: 'handoffId', source: 'json', codec: stringArg, strictCodec: stringArg }], 'Handoff'],
    ['cancelQueuedHandoff', [{ name: 'handoffId', source: 'json', codec: stringArg, strictCodec: stringArg }], 'Handoff'],
    ['refreshHandoff', [{ name: 'handoffId', source: 'json', codec: stringArg, strictCodec: stringArg }], 'Handoff'],
    ['getHandoff', [{ name: 'handoffId', source: 'json', codec: stringArg, strictCodec: stringArg }], 'Handoff'],
  ].map(([name, parameters, output]) => {
    const endpoint = workbenchPageEndpoint(name);
    if (endpoint !== name) parameters.push({ name: 'hostInstanceId', source: 'json', codec: instanceCodec, strictCodec: instanceCodec });
    return [`workbench/${endpoint}`, {
      service: 'workbenchController', description: `Workbench ${name}`,
      invocation: { kind: 'direct' }, parameters, result: jsonResult(output),
    }];
}));

const liveUpdateStatus = jsonResult('LiveUpdateStatus');
const archiveDigestCodec = { mode: 'strict', typeSymbol: '@local/dsh-workbench/types#ReleaseArchiveDigest',
  create: () => z.string().regex(/^sha256:[a-f0-9]{64}$/), jsonSchema: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' } };

export const TYPERT_REMOTE = createTypertRemoteInfo({
  package: '@local/dsh-workbench',
  methods: {
    ...workbenchMethods,
    'workbenchUpdate/getStatus': { service: 'workbenchUpdate', invocation: { kind: 'direct' }, parameters: [], result: liveUpdateStatus },
    'workbenchUpdate/recoverUpdate': { service: 'workbenchUpdate', invocation: { kind: 'direct' }, parameters: [], result: liveUpdateStatus },
    'workbenchUpdate/applyStagedUpdate': {
      service: 'workbenchUpdate', invocation: { kind: 'direct' }, result: liveUpdateStatus,
      parameters: [{ name: 'expectedArchiveDigest', source: 'json', codec: archiveDigestCodec, strictCodec: archiveDigestCodec }],
    },
  },
}, { strictObject: z.strictObject });
