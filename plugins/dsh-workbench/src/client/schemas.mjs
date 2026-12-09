import * as z from 'zod';
import { EXECUTION_PERMISSION_SIDE_EFFECTS, EXECUTION_PERMISSION_TOOLS, prepareExecutionPermissionScope } from '../shared/execution-permissions.mjs';
import { MODEL_TRIAL_PROMPT_ID } from '../shared/model-trial.mjs';
import { SYNTHETIC_OFFLINE_CONTRACT_ID, SYNTHETIC_OFFLINE_PROVIDER_ID } from '../shared/synthetic-offline-trial.mjs';

export const id = () => z.string().min(1).max(80);
export const goal = () => z.string().trim().min(1).max(500);
const agentProfileFields = () => ({
  deliverables: z.string().max(2000).optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(),
  cardIds: z.array(id()).max(500).optional(),
  archiveGrants: z.array(z.strictObject({
    path: z.string().max(300),
    archiveBindingId: z.string().max(120).nullable().optional(),
    operations: z.array(z.enum(['read', 'create', 'update', 'delete'])).max(4),
  })).max(100).optional(),
  instructions: z.string().max(20000).optional(),
  templateSource: z.strictObject({
    templateId: z.string().max(80).regex(/^(builtin|local):[a-z0-9]+(?:-[a-z0-9]+)*$/),
    version: z.number().int().min(1).max(1000000),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  }).nullable().optional(),
});
const agentOrganizationFields = () => ({ positionId: id().nullable().optional(), skillIds: z.array(id()).max(12).optional() });
export const positionInput = () => z.strictObject({ name: z.string().trim().min(1).max(80), description: z.string().max(600).optional(), isTemplate: z.boolean().optional() });
export const updatePositionInput = () => z.strictObject({ id: id(), ...positionInput().shape });
export const skillInput = () => z.strictObject({ name: z.string().trim().min(1).max(80), description: z.string().max(600).optional(),
  isTemplate: z.boolean().optional(), catalog: z.strictObject({
    status: z.enum(['active', 'disabled']), sourceKind: z.enum(['manual', 'sample', 'reference', 'unknown']),
    sourceUrl: z.string().max(2048).optional(), version: z.string().max(160).optional(), fingerprint: z.string().max(64).optional(),
    license: z.string().max(512).optional(), applicability: z.string().max(600).optional(), requirements: z.string().max(600).optional(),
  }).optional() });
export const updateSkillInput = () => z.strictObject({ id: id(), ...skillInput().shape });
export const agentInput = () => z.strictObject({ requestId: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/).optional(), name: z.string().trim().min(1).max(80), description: z.string().max(600).optional(), projectName: z.string().max(120).nullable().optional(), managerId: id().nullable().optional(), ...agentOrganizationFields(), ...agentProfileFields() });
export const updateAgentInput = () => z.strictObject({ id: id(), name: z.string().trim().min(1).max(80), description: z.string().max(600), projectName: z.string().max(120).nullable().optional(), managerId: id().nullable().optional(), expectedEditRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(), ...agentOrganizationFields(), ...agentProfileFields() });
const cardBaselineInput = () => z.strictObject({
  title: z.string().min(1).max(120), projectName: z.string().max(120).nullable(), groupName: z.string().max(80).nullable(),
  responsibleAgentId: id().nullable(), description: z.string().max(4000), updatedAt: z.string().min(1).max(100),
});
export const cardInput = () => z.strictObject({
  id: id().optional(), title: z.string().trim().min(1).max(120), projectName: z.string().max(120).nullable().optional(),
  groupName: z.string().trim().max(80).nullable().optional(), responsibleAgentId: id().nullable().optional(), description: z.string().max(4000).optional(),
  createOnly: z.literal(true).optional(), expectedBaseline: cardBaselineInput().optional(),
}).superRefine((input, ctx) => {
  const hasExpectedBaseline = Object.hasOwn(input, 'expectedBaseline');
  if (input.createOnly && (!input.id || hasExpectedBaseline)) ctx.addIssue({ code: 'custom', message: 'invalid-card-create-only' });
  if (hasExpectedBaseline && !input.id) ctx.addIssue({ code: 'custom', message: 'invalid-card-expected-baseline' });
});
export const cardLinkInput = () => z.strictObject({ cardId: id(), relatedCardId: id() });
const projectProgressBaseline = () => z.strictObject({
  checkDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  lastProgressDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  lastProgressNote: z.string().max(240),
  businessStatus: z.enum(['normal', 'paused', 'blocked', 'waiting_input']),
  statusReason: z.string().max(400),
});
export const projectProgressInput = () => z.strictObject({
  projectCardId: id().optional(),
  projectName: z.string().min(1).max(120),
  checkDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  lastProgressDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  lastProgressNote: z.string().max(240),
  businessStatus: z.enum(['normal', 'paused', 'blocked', 'waiting_input']),
  statusReason: z.string().max(400),
  baseline: projectProgressBaseline().optional(),
});
export const createReviewRequestInput = () => z.strictObject({
  handoffId: id(),
  risk: z.enum(['ordinary', 'important', 'irreversible', 'outside_scope']),
  rationale: z.string().trim().min(1).max(1000),
  authorizationRef: z.string().trim().min(1).max(240).nullable().optional(),
  escalateRequestId: id().optional(),
  expectedResultDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export const decideReviewRequestInput = () => z.strictObject({ id: id(), decision: z.enum(['accept', 'reject']), reason: z.string().trim().min(1).max(1000) });
export const independentReviewInput = () => z.strictObject({
  id: id(), reviewerId: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/), decision: z.enum(['accept', 'reject']),
  evidence: z.string().trim().min(1).max(1000), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export const publicTopicSearchInput = () => z.strictObject({ topic: z.string().trim().min(1).max(120) });

export const topicExplorationInput = () => z.discriminatedUnion('mode', [
  z.strictObject({ topic: z.string().trim().min(1).max(120), mode: z.literal('synthetic') }),
  z.strictObject({
    topic: z.string().trim().min(1).max(120), mode: z.literal('public_declaration'),
    candidateTitle: z.string().trim().min(1).max(120), sourceTitle: z.string().trim().min(1).max(160),
    sourceUrl: z.string().min(1).max(2048), note: z.string().max(240).optional(),
  }),
]);
export const modelTrialRunInput = () => z.strictObject({ preparationId: id() });
export const modelTrialConditionConfirmationInput = () => z.strictObject({ preparationId: id(), expectedContractContentDigest: z.string().regex(/^[a-f0-9]{64}$/) });
export const modelTrialConditionRevocationInput = () => z.strictObject({ confirmationId: id() });
export const longTermModelContractDraftInput = () => z.strictObject({
  supplierName: z.string().trim().min(1).max(120),
  providerId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/),
  chargePolicy: z.string().trim().min(1).max(600),
  retentionPolicy: z.string().trim().min(1).max(600),
  expectedContentDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
});


export const modelTrialPreparationInput = () => z.strictObject({
  providerId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/),
  modelId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,159}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amountCeiling: z.string().regex(/^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/),
  billingBasis: z.string().trim().min(1).max(400),
});
export const syntheticOfflineTrialInput = () => z.strictObject({
  providerId: z.literal(SYNTHETIC_OFFLINE_PROVIDER_ID),
  contractId: z.literal(SYNTHETIC_OFFLINE_CONTRACT_ID),
  promptId: z.literal(MODEL_TRIAL_PROMPT_ID),
  contractReviewed: z.literal(true),
  realSend: z.literal(false),
});
export const syntheticArchiveDrillReviewInput = () => z.strictObject({ id: id(), proposalDigest: z.string().regex(/^[a-f0-9]{64}$/) });
export const syntheticArchiveDrillConfirmationInput = () => z.strictObject({ id: id(), proposalDigest: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true) });
export const syntheticReadGrantIssueInput = () => z.strictObject({ resourceIds: z.array(id()).min(1).max(2) });
export const syntheticReadInput = () => z.strictObject({ grantId: id(), projectId: id(), resourceId: id(), action: z.literal('read') });
export const syntheticReadRevokeInput = () => z.strictObject({ grantId: id() });
export const executionPermissionRequestInput = () => z.strictObject({
  handoffId: id(),
  tools: z.array(z.enum(EXECUTION_PERMISSION_TOOLS)).min(1).max(8),
  directories: z.array(z.string().min(1).max(180)).max(12),
  domains: z.array(z.string().trim().min(1).max(253)).max(12),
  sideEffects: z.array(z.enum(EXECUTION_PERMISSION_SIDE_EFFECTS)).min(1).max(8),
  terminalCommands: z.array(z.array(z.string().max(1024)).min(1).max(32)).max(12).default([]),
}).superRefine((scope, ctx) => {
  try { prepareExecutionPermissionScope(scope); }
  catch (error) { ctx.addIssue({ code: 'custom', message: error.message }); }
});
export const metricBaselineInput = () => z.strictObject({
  name: z.string().trim().min(1).max(120),
  value: z.number().finite().nullable(),
  unit: z.string().max(40),
  period: z.string().max(120),
  source: z.enum(['manual', 'agent']),
  sourceLabel: z.string().max(120),
  updatedAt: z.string().min(1).max(100),
});
export const metricInput = () => z.strictObject({
  id: id().optional(), cardId: id(), name: z.string().trim().min(1).max(120), value: z.number().finite().nullable(),
  unit: z.string().max(40), period: z.string().max(120), source: z.literal('manual'), sourceLabel: z.string().max(120),
  createOnly: z.literal(true).optional(),
  expectedBaseline: metricBaselineInput().optional(),
}).refine((input) => !input.createOnly || (Boolean(input.id) && !Object.hasOwn(input, 'expectedBaseline')), { message: 'invalid-metric-create-only' });
const handoffIntent = () => z.strictObject({ value: z.enum(['待判断', '记想法', '做调研', '安排执行']), source: z.enum(['suggestion', 'owner']) });
export const handoffInput = () => z.strictObject({ requestId: z.string().uuid(), goal: goal(), cardId: id().nullable(), agentId: id(),
  requireCardAssignee: z.literal(true).optional(), temporaryReason: z.string().trim().min(1).max(240).optional(), query: z.literal(true).optional(),
  queryScope: z.strictObject({ version: z.literal(1), kind: z.literal('question-only') }).optional(), intent: handoffIntent().optional() }).superRefine((input, ctx) => {
  if (input.cardId === null && (input.query !== true || input.queryScope?.version !== 1 || input.queryScope?.kind !== 'question-only' || input.temporaryReason !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'query-question-only-scope-required' });
  }
  if (input.cardId !== null && input.queryScope !== undefined) ctx.addIssue({ code: 'custom', message: 'invalid-handoff-query-scope' });
  if (input.query === true && (input.intent !== undefined || input.temporaryReason !== undefined)) ctx.addIssue({ code: 'custom', message: 'invalid-query-intent' });
  if (input.requireCardAssignee && (input.cardId === null || input.temporaryReason !== undefined)) ctx.addIssue({ code: 'custom', message: 'invalid-handoff-card-assignee-check' });
});
export const queryFollowupInput = () => z.strictObject({ threadId: id(), requestId: z.string().uuid(), goal: goal(),
  expectedParentHandoffId: z.string().uuid().optional() });
export const unassignedTargetInput = () => z.strictObject({ requestId: z.string().uuid(), goal: goal(), intent: handoffIntent().optional() });
export const unassignedTargetCardInput = () => z.strictObject({ targetId: id(), cardId: id().nullable(), expectedCardId: id().nullable() });
