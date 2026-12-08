import path from 'node:path';
import { createHash } from 'node:crypto';
import { createAgentAssistant } from '../preview/agent-assistant.mjs';
import { createConfiguredLocalAssistant } from '../preview/adapters/ollama-local.mjs';
import { createArchiveWorkspace, isArchivePermissionDenied } from './archive-workspace.mjs';
import { createDouyinObservationService } from './douyin-observation.mjs';
import { createLocalTextExecution, LOCAL_TEXT_RUNNER_ID } from '../preview/local-text-execution.mjs';
import { createDshAgentModels } from './dsh-agent-models.mjs';
import { createWorkflowExecutionAuthorizer } from './workflow-execution-authorization.mjs';
import { createWorkspaceBindingService } from './workspace-binding.mjs';
import { createTaskDeliverablesService, MAX_DELIVERY_FILE_PATH } from './task-deliverables.mjs';
import { createArchiveSemanticSearch } from './archive-semantic-search.mjs';
import { createPublicSkillCatalog } from './public-skill-catalog.mjs';
import { createLocalDocumentLibrary } from './local-document-library.mjs';
import { createReferenceSuggestions } from './reference-suggestions.mjs';
import { createGenericArchive } from './generic-archive.mjs';
import { workflowHistoricalFileReports, workflowRunFileEvidence } from '../shared/workflow-run-reproduction.mjs';
import { reviewedDeliveryAttempt } from '../shared/workflow-delivery-acceptance.mjs';

const invalid = (name) => { throw new Error(`invalid-${name}-request`); };
const exactKeys = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  && Reflect.ownKeys(value).every((key) => typeof key === 'string' && names.includes(key)
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'));
const requiredString = (value, max, name) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid(name);
  return value;
};

async function archiveRead(read) {
  try { return await read(); }
  catch (error) {
    if (isArchivePermissionDenied(error)) throw new Error('archive-filesystem-access-denied');
    throw error;
  }
}

function millisecondsUntilNextShanghaiDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const day = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const next = new Date(`${day.year}-${day.month}-${day.day}T16:00:00.000Z`);
  return Math.max(1000, next.getTime() - now.getTime());
}

export async function createDesktopProductExtensions({ store, stateDir, goalWorkflow, workflowDeliverySnapshots, archiveWorkspace: suppliedArchiveWorkspace = null, scopedRunners, getModelCatalog, isOwnerAction, localTextExecutionEnv = process.env, localTextRequestJson, ocrTessdataDir = process.env.WORKBENCH_OCR_TESSDATA_DIR } = {}) {
  if (!store?.db || typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw new Error('desktop-product-extension-dependencies-invalid');
  const workspaceBindings = createWorkspaceBindingService({ store, isOwnerAction });
  const taskDeliverables = createTaskDeliverablesService({ store, resolveWorkspace: workspaceBindings.inspect,
    resolveEvidenceWorkspace: workspaceBindings.inspectEvidenceWorkspace });
  const archiveWorkspace = suppliedArchiveWorkspace ?? createArchiveWorkspace({ store, stateDir, discoveryRoots: [] });
  const genericArchive = createGenericArchive({ store, stateDir, archiveWorkspace, goalWorkflow });
  const referenceSuggestions = createReferenceSuggestions({ store, archiveWorkspace, isOwnerAction });
  const semanticSearch = createArchiveSemanticSearch({ store, archiveWorkspace, isOwnerAction });
  const localDocumentLibrary = createLocalDocumentLibrary({ stateDir, isOwnerAction,
    tessdataDir: path.isAbsolute(ocrTessdataDir ?? '') ? ocrTessdataDir : null });
  const authorizeWorkflowExecution = createWorkflowExecutionAuthorizer({ store, getGoalWorkflow: () => goalWorkflow });

  let localTextExecution = null;
  let localTextConfigError = null;
  let localTextCandidate = null;
  try {
    localTextCandidate = createLocalTextExecution({ store, env: localTextExecutionEnv, authorizeWorkflowExecution,
      ...(localTextRequestJson ? { requestJson: localTextRequestJson } : {}) });
    if (localTextCandidate.runner) {
      if (!scopedRunners || typeof scopedRunners !== 'object' || Object.hasOwn(scopedRunners, LOCAL_TEXT_RUNNER_ID)) throw new Error('local-text-scoped-runner-registry-invalid');
      scopedRunners[LOCAL_TEXT_RUNNER_ID] = localTextCandidate.runner;
    }
    localTextExecution = localTextCandidate;
  } catch (error) {
    localTextConfigError = error instanceof Error ? error.message : String(error);
    await localTextCandidate?.close();
    localTextExecution = null;
  }
  const priorExecutionProof = store.executionScopeProofAdapter ?? null;
  if (localTextExecution?.runner) {
    store.executionScopeProofAdapter = {
      selectPermissionRequestId(input) {
        if (localTextExecution.hasRun(input.handoffId)) return localTextExecution.proofAdapter.selectPermissionRequestId(input);
        if (priorExecutionProof) return priorExecutionProof.selectPermissionRequestId(input);
        throw new Error('execution-isolation-unverified');
      },
      proveExecutionScope(evidence) {
        if (localTextExecution.hasRun(evidence.handoffId)) return localTextExecution.proofAdapter.proveExecutionScope(evidence);
        if (priorExecutionProof) return priorExecutionProof.proveExecutionScope(evidence);
        throw new Error('execution-isolation-unverified');
      },
    };
  }

  let modelAdapter = null;
  let modelConfigError = null;
  try { modelAdapter = createConfiguredLocalAssistant(); }
  catch (error) { modelConfigError = error instanceof Error ? error.message : String(error); }
  const assistant = createAgentAssistant({ store, ...(modelAdapter ? { modelAdapter } : {}) });
  const dshAgentModels = typeof getModelCatalog === 'function' ? createDshAgentModels({ store, getModelCatalog }) : null;
  const resolveExecutionModel = (agentId, frozenSelection = undefined) => {
    if (dshAgentModels?.resolveExecutionModel) return dshAgentModels.resolveExecutionModel(agentId, frozenSelection);
    if (frozenSelection !== undefined) {
      if (frozenSelection?.source === 'dsh-default' && frozenSelection.selection === null) return Promise.resolve({ source: 'dsh-default', selection: null });
      return Promise.reject(new Error('dsh-model-catalog-unavailable'));
    }
    const selection = store.db.prepare('SELECT provider_id AS provider, model_id AS model FROM workbench_agent_model_selections WHERE agent_id=?').get(agentId);
    return selection ? Promise.reject(new Error('dsh-model-catalog-unavailable')) : Promise.resolve({ source: 'dsh-default', selection: null });
  };
  const resolveExecutionRoute = async (agentId, frozenSelection = undefined) => {
    const selection = await resolveExecutionModel(agentId, frozenSelection);
    if (selection.source === 'agent') return { modelSelection: selection, provider: selection.selection.provider, model: selection.selection.model };
    const catalog = await dshAgentModels?.listDshAgentModels?.();
    const route = catalog?.available === true ? catalog.default : null;
    if (!route || !catalog.groups.some((group) => group.id === route.provider && group.models.some((item) => item.id === route.model))) {
      throw new Error('dsh-default-model-route-unavailable');
    }
    return { modelSelection: selection, provider: route.provider, model: route.model };
  };

  let douyinObservation = null;
  try {
    const { createDouyinBrowserReader } = await import('../preview/douyin-browser.mjs');
    const readers = new Map();
    const reader = Object.assign(({ cardId }) => {
      const scope = typeof cardId === 'string' && cardId.trim() ? cardId.trim() : 'legacy';
      if (!readers.has(scope)) {
        const readerStateDir = scope === 'legacy' ? path.join(stateDir, 'douyin')
          : path.join(stateDir, 'douyin', createHash('sha256').update(scope, 'utf8').digest('hex').slice(0, 24));
        readers.set(scope, createDouyinBrowserReader({ stateDir: readerStateDir }));
      }
      return readers.get(scope);
    }, { closeAll: async () => { await Promise.allSettled([...readers.values()].map((item) => item.close())); readers.clear(); } });
    douyinObservation = createDouyinObservationService({ store, reader });
  } catch {}

  let schedulerTimer = null;
  const schedulerInFlight = new Map();
  let schedulerClosed = false;
  const stopScheduler = () => {
    if (schedulerTimer) clearTimeout(schedulerTimer);
    schedulerTimer = null;
  };
  const scheduleSync = () => {
    stopScheduler();
    if (!douyinObservation || schedulerClosed || !douyinObservation.listAccounts().some((item) => item.trackingEnabled)) return;
    schedulerTimer = setTimeout(() => { for (const binding of douyinObservation.listAccounts()) if (binding.trackingEnabled) void runSync(binding.accountIdentity); }, millisecondsUntilNextShanghaiDay());
    schedulerTimer.unref?.();
  };
  const runSync = (accountIdentity) => {
    if (!douyinObservation || schedulerClosed || !douyinObservation.listAccounts().some((item) => item.accountIdentity === accountIdentity && item.trackingEnabled)) return Promise.resolve(null);
    if (schedulerInFlight.has(accountIdentity)) return schedulerInFlight.get(accountIdentity);
    const current = douyinObservation.syncIfDue(accountIdentity).catch(() => null).finally(() => {
      if (schedulerInFlight.get(accountIdentity) === current) schedulerInFlight.delete(accountIdentity);
      scheduleSync();
    });
    schedulerInFlight.set(accountIdentity, current);
    return current;
  };
  if (douyinObservation) for (const binding of douyinObservation.listAccounts()) if (binding.trackingEnabled) void runSync(binding.accountIdentity);

  const archive = {
    getSemanticSearchStatus: (args) => { if (args.length) invalid('semantic-status'); return semanticSearch.status(); },
    configureSemanticSearchModel: (args) => { if (args.length !== 1) invalid('semantic-model'); return semanticSearch.configure(requiredString(args[0], 2048, 'semantic-model')); },
    indexSemanticDocuments: (args) => { if (args.length !== 1 || !exactKeys(args[0], ['relativePaths', 'operationId'])) invalid('semantic-index'); return semanticSearch.index(args[0].relativePaths, args[0].operationId); },
    searchSemanticDocuments: (args) => { if (args.length !== 1 || !exactKeys(args[0], ['query', 'relativePaths', 'operationId'])) invalid('semantic-search'); return semanticSearch.search(args[0]); },
    cancelSemanticOperation: (args) => { if (args.length > 1) invalid('semantic-cancel'); return semanticSearch.cancelCurrentOwnerOperation(args[0]); },
    getArchiveLocation: (args) => { if (args.length) invalid('get-archive-location'); return archiveWorkspace.getArchiveLocation(); },
    getArchiveOverview: (args) => { if (args.length) invalid('get-archive-overview'); return archiveRead(() => archiveWorkspace.getArchiveOverview()); },
    checkArchiveStructure: (args) => {
      if (isOwnerAction?.() !== true) throw new Error('archive-structure-owner-required');
      if (args.length !== 1) invalid('check-archive-structure');
      return archiveRead(() => archiveWorkspace.checkArchiveStructure(requiredString(args[0], 120, 'archive-binding')));
    },
    previewArchiveConnection: (args) => {
      if (isOwnerAction?.() !== true) throw new Error('archive-connection-owner-required');
      if (args.length !== 1) invalid('preview-archive-connection');
      return archiveRead(() => archiveWorkspace.previewArchiveConnection(requiredString(args[0], 120, 'archive-binding')));
    },
    createArchiveLocation: (args) => { if (args.length) invalid('create-archive-location'); return archiveWorkspace.createArchiveLocation(); },
    chooseArchiveDirectory: (args) => { if (args.length) invalid('choose-archive-directory'); return archiveWorkspace.chooseArchiveDirectory(); },
    bindArchiveLocation: (args) => {
      if (args.length !== 2 || !exactKeys(args[1], ['movedArchive', 'switchArchive'])
        || typeof args[1].movedArchive !== 'boolean' || typeof args[1].switchArchive !== 'boolean') invalid('bind-archive-location');
      return archiveWorkspace.bindArchiveLocation(requiredString(args[0], 2048, 'archive-location'), args[1]);
    },
    listArchiveEntries: (args) => {
      if (args.length > 2 || (args.length && typeof args[0] !== 'string')) invalid('list-archive-entries');
      const bindingId = args.length === 2 ? requiredString(args[1], 120, 'archive-binding') : null;
      return archiveRead(() => archiveWorkspace.listArchiveEntries(args[0] ?? '', bindingId));
    },
    searchArchiveEntries: (args) => {
      if (args.length < 1 || args.length > 2) invalid('search-archive-entries');
      const query = requiredString(args[0], 120, 'archive-search');
      if (args.length === 1) return archiveRead(() => archiveWorkspace.searchArchiveEntries(query));
      if (!exactKeys(args[1], ['searchContent', 'relativePath'])) invalid('search-archive-entries');
      return archiveRead(() => archiveWorkspace.searchArchiveEntries(query, args[1]));
    },
    previewArchiveEntry: (args) => {
      if (args.length < 1 || args.length > 2) invalid('preview-archive-entry');
      const archivePath = requiredString(args[0], 1024, 'archive-path');
      const binding = args.length === 2 ? requiredString(args[1], 120, 'archive-binding') : null;
      return archiveRead(() => archiveWorkspace.previewArchiveEntry(archivePath, binding));
    },
    listCardArchiveLinks: (args) => {
      if (args.length !== 1) invalid('list-card-archive-links');
      return archiveWorkspace.listCardArchiveLinks(requiredString(args[0], 80, 'card-id'));
    },
    cardArchivePassages: (args) => {
      if (isOwnerAction?.() !== true) throw new Error('archive-passage-owner-required');
      if (args.length !== 2) invalid('card-archive-passages');
      return archiveWorkspace.cardArchivePassages(requiredString(args[0], 80, 'card-id'), args[1]);
    },
    saveCardArchiveLink: (args) => {
      if (args.length < 2 || args.length > 3) invalid('save-card-archive-link');
      const bindingId = args.length === 3 ? requiredString(args[2], 120, 'archive-binding') : null;
      return archiveWorkspace.saveCardArchiveLink(requiredString(args[0], 80, 'card-id'), requiredString(args[1], 1024, 'archive-path'), bindingId);
    },
    removeCardArchiveLink: (args) => {
      if (args.length < 2 || args.length > 3) invalid('remove-card-archive-link');
      const bindingId = args.length === 3 ? requiredString(args[2], 120, 'archive-binding') : null;
      return archiveWorkspace.removeCardArchiveLink(requiredString(args[0], 80, 'card-id'), requiredString(args[1], 1024, 'archive-path'), bindingId);
    },
    syncArchiveCards: (args) => {
      if (isOwnerAction?.() !== true) throw new Error('archive-connection-owner-required');
      if (args.length !== 2) throw new Error('archive-connection-preview-required');
      const digest = requiredString(args[1], 64, 'archive-connection-digest');
      if (!/^[a-f0-9]{64}$/.test(digest)) invalid('archive-connection-digest');
      return archiveRead(() => archiveWorkspace.syncArchiveCards(requiredString(args[0], 120, 'archive-binding'), { expectedDigest: digest }));
    },
    listArchiveCardSources: (args) => {
      if (args.length < 1 || args.length > 2) invalid('list-archive-card-sources');
      const bindingId = args.length === 2 ? requiredString(args[1], 120, 'archive-binding') : null;
      return archiveWorkspace.listArchiveCardSources(requiredString(args[0], 80, 'card-id'), bindingId);
    },
    getGenericArchiveState: (args) => { if (args.length) invalid('generic-archive-state'); return genericArchive.getState(); },
    previewGenericArchiveFile: (args) => { if (args.length !== 1) invalid('generic-archive-preview'); return genericArchive.previewFile(args[0]); },
    saveGenericArchivePreference: (args) => { if (args.length !== 1) invalid('generic-archive-preference'); return genericArchive.savePreference(args[0]); },
    recordGenericArchiveUsage: (args) => { if (args.length !== 1) invalid('generic-archive-usage'); return genericArchive.recordUsage(args[0]); },
    createPersonalArchive: (args) => { if (args.length < 1 || args.length > 2) invalid('personal-archive-create'); return genericArchive.createPersonalArchive(...args); },
    getPersonalArchiveCreateReceipt: (args) => { if (args.length > 1) invalid('personal-archive-create-receipt'); return genericArchive.getPersonalArchiveCreateReceipt(args[0]); },
    acknowledgePersonalArchiveCreateReceipt: (args) => { if (args.length !== 1) invalid('personal-archive-create-receipt'); return genericArchive.acknowledgePersonalArchiveCreateReceipt(args[0]); },
  };

  const importedDocuments = {
    getImportedDocumentLibrary: (args) => { if (args.length) invalid('import-library-location'); return localDocumentLibrary.getLocation(); },
    configureImportedDocumentOcr: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['language', 'tessdataDir']) || !['language', 'tessdataDir'].every((key) => Object.hasOwn(args[0], key))
        || !['eng', 'chi_sim'].includes(args[0].language) || args[0].language === 'eng' && args[0].tessdataDir !== null
        || args[0].language === 'chi_sim' && (typeof args[0].tessdataDir !== 'string' || args[0].tessdataDir.length > 1024 || !path.isAbsolute(args[0].tessdataDir))) invalid('import-ocr-settings');
      return localDocumentLibrary.configureOcr(args[0]);
    },
    previewImportedDocument: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['name', 'lastModified', 'base64', 'operationId', 'pdfOcrMode'])
        || !['name', 'lastModified', 'base64'].every((key) => Object.hasOwn(args[0], key)) || !Number.isSafeInteger(args[0].lastModified)
        || args[0].operationId !== undefined && (typeof args[0].operationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(args[0].operationId))
        || args[0].pdfOcrMode !== undefined && !['auto', 'page-ocr'].includes(args[0].pdfOcrMode)) invalid('import-preview');
      requiredString(args[0].name, 240, 'import-name');
      requiredString(args[0].base64, 21 * 1024 * 1024, 'import-bytes');
      return localDocumentLibrary.preview(args[0]);
    },
    cancelImportedDocumentPreview: (args) => {
      if (args.length !== 1) invalid('import-preview-cancel');
      return localDocumentLibrary.cancelPreview(requiredString(args[0], 36, 'import-preview-operation-id'));
    },
    confirmImportedDocument: (args) => {
      if (args.length !== 1) invalid('import-confirm');
      return localDocumentLibrary.confirm(requiredString(args[0], 80, 'import-preview-token'));
    },
    listImportedDocuments: (args) => { if (args.length) invalid('import-list'); return localDocumentLibrary.list(); },
    searchImportedDocuments: (args) => {
      if (args.length !== 1) invalid('import-search');
      return localDocumentLibrary.search(requiredString(args[0], 120, 'import-search-query'));
    },
    readImportedDocument: (args) => {
      if (args.length !== 1) invalid('import-read');
      return localDocumentLibrary.read(requiredString(args[0], 80, 'import-document-id'));
    },
    readImportedDocumentSource: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['id', 'sha256']) || typeof args[0].sha256 !== 'string'
        || !/^[a-f0-9]{64}$/.test(args[0].sha256)) invalid('import-source-read');
      return localDocumentLibrary.readSource({ id: requiredString(args[0].id, 80, 'import-document-id'), sha256: args[0].sha256 });
    },
  };

  const assistantActions = {
    createAssistantTask: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['scope']) || !exactKeys(args[0].scope, ['kind', 'cardId', 'projectName'])) invalid('assistant-task');
      return assistant.createTask({ scope: args[0].scope });
    },
    generateAssistantProfile: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['taskId', 'prompt', 'requestId', 'mode'])) invalid('assistant-profile');
      requiredString(args[0].taskId, 80, 'assistant-task-id');
      requiredString(args[0].prompt, 1200, 'assistant-prompt');
      requiredString(args[0].requestId, 100, 'assistant-request-id');
      if (!['synthetic', 'local-model'].includes(args[0].mode)) invalid('assistant-mode');
      return assistant.generate(args[0]);
    },
    getAssistantModelInfo: (args) => {
      if (args.length) invalid('assistant-model-info');
      return { ...assistant.modelInfo(), modelConfigError };
    },
  };

  const dshAgentModelActions = dshAgentModels ? {
    listDshAgentModels: (args) => { if (args.length) invalid('dsh-agent-models'); return dshAgentModels.listDshAgentModels(); },
    getDshAgentModel: (args) => {
      if (args.length !== 1) invalid('dsh-agent-model');
      return dshAgentModels.getDshAgentModel(requiredString(args[0], 80, 'dsh-agent-id'));
    },
    setDshAgentModel: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['agentId', 'expectedSelection', 'selection'])) invalid('dsh-agent-model');
      requiredString(args[0].agentId, 80, 'dsh-agent-id');
      return dshAgentModels.setDshAgentModel(args[0]);
    },
  } : {};

  const localTextActions = {
    listLocalTextModels: (args) => { if (args.length) invalid('local-text-models'); return localTextExecution?.listLocalTextModels() ?? { providerId: null, defaultModelId: null, modelIds: [] }; },
    getAgentLocalTextModel: (args) => {
      if (args.length !== 1) invalid('local-text-agent-model');
      return localTextExecution?.getAgentLocalTextModel(requiredString(args[0], 80, 'local-text-agent-id')) ?? { agentId: args[0], modelId: null };
    },
    setAgentLocalTextModel: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['agentId', 'expectedModelId', 'modelId'])
        || (args[0].modelId !== null && typeof args[0].modelId !== 'string')
        || (args[0].expectedModelId !== null && typeof args[0].expectedModelId !== 'string')) invalid('local-text-agent-model');
      if (!localTextExecution) throw new Error('local-text-execution-unavailable');
      requiredString(args[0].agentId, 80, 'local-text-agent-id');
      return localTextExecution.setAgentLocalTextModel(args[0]);
    },
    getLocalTextExecutionInfo: (args) => {
      if (args.length !== 1) invalid('local-text-execution-info');
      const handoffId = requiredString(args[0], 80, 'local-text-handoff-id');
      const model = localTextExecution?.modelInfoForHandoff(handoffId) ?? { available: false, providerId: null, modelId: null };
      const attempt = goalWorkflow?.getCurrentDispatchedAttempt(handoffId);
      const eligible = (localTextExecution?.canStart(handoffId) ?? false) && attempt?.executionKind === 'local_text';
      const instructions = eligible
        ? localTextExecution.instructionsInfoForHandoff(handoffId)
        : { instructions: '', reviewedInstructionsHash: null };
      return { ...model, started: localTextExecution?.hasRun(handoffId) ?? false,
        authorizationPolicy: 'current-child-owner-approval-v1', executionKind: attempt?.executionKind ?? null,
        held: Boolean(attempt && attempt.executionKind !== 'local_text'),
        holdReason: attempt && attempt.executionKind !== 'local_text' ? `execution-kind-held:${attempt.executionKind}` : null,
        ...instructions,
        eligible,
        ...(localTextConfigError ? { configError: localTextConfigError } : {}) };
    },
    startLocalTextExecution: (args) => {
      if (args.length !== 1 || !args[0] || Array.isArray(args[0])
        || Object.keys(args[0]).some((key) => !['handoffId', 'reviewedModelId', 'reviewedText', 'reviewedInstructionsHash'].includes(key))
        || !['handoffId,reviewedModelId,reviewedText', 'handoffId,reviewedInstructionsHash,reviewedModelId,reviewedText'].includes(Object.keys(args[0]).sort().join(','))
        || typeof args[0].reviewedModelId !== 'string' || typeof args[0].reviewedText !== 'string'
        || (args[0].reviewedInstructionsHash !== undefined && typeof args[0].reviewedInstructionsHash !== 'string')) invalid('local-text-execution-start');
      if (!localTextExecution) throw new Error('local-text-execution-unavailable');
      const input = args[0];
      const handoffId = requiredString(input.handoffId, 80, 'local-text-handoff-id');
      const attempt = goalWorkflow?.getCurrentDispatchedAttempt(handoffId);
      if (!attempt) throw new Error('local-text-child-not-currently-dispatched');
      if (attempt.executionKind !== 'local_text') throw new Error(`workflow-execution-held:${attempt.executionKind}`);
      return localTextExecution.start(handoffId, { reviewedText: input.reviewedText, reviewedModelId: input.reviewedModelId,
        ...(input.reviewedInstructionsHash !== undefined ? { reviewedInstructionsHash: input.reviewedInstructionsHash } : {}) });
    },
    refreshLocalTextExecution: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['handoffId'])) invalid('local-text-execution-refresh');
      if (!localTextExecution) throw new Error('local-text-execution-unavailable');
      return localTextExecution.refresh(requiredString(args[0].handoffId, 80, 'local-text-handoff-id'));
    },
  };

  const douyinRead = {
    getProjectDouyin: (args) => { if (args.length !== 1) invalid('douyin-project-state'); return douyinObservation.getProjectDouyin(args[0]); },
    getDouyinObservationState: (args) => { if (args.length > 1) invalid('douyin-state'); return douyinObservation.getState(null, args[0] ?? null); },
    listDouyinObservationSnapshots: (args) => {
      if (args.length > 1 || (args.length && typeof args[0] !== 'string')) invalid('douyin-snapshots');
      return douyinObservation.listSnapshots(30, args[0] ?? null);
    },
    listDouyinObservationDrafts: (args) => { if (args.length > 1 || (args.length && typeof args[0] !== 'string')) invalid('douyin-drafts'); return douyinObservation.listVideoHandoffDrafts(args[0] ?? null); },
    listDouyinTrialRecords: (args) => { if (args.length > 1 || (args.length && typeof args[0] !== 'string')) invalid('douyin-trial-records'); return douyinObservation.listVideoTrialRecords(args[0] ?? null); },
  };
  const douyinWrite = {
    setProjectDouyinEnabled: (args) => { if (args.length !== 1 || !exactKeys(args[0], ['cardId', 'enabled'])) invalid('douyin-project-setting'); return douyinObservation.setProjectDouyinEnabled(args[0]); },
    refreshProjectDouyin: (args) => { if (args.length !== 1) invalid('douyin-project-refresh'); return douyinObservation.refreshProjectDouyin(args[0]); },
    openDouyinLogin: (args) => { if (args.length > 1 || (args.length === 1 && typeof args[0] !== 'string')) invalid('douyin-open-login'); return douyinObservation.openLogin(args[0] ?? 'legacy'); },
    probeDouyinAccount: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['cardId'])) invalid('douyin-probe');
      requiredString(args[0].cardId, 80, 'douyin-card-id');
      if (!store.getCard(args[0].cardId)) throw new Error('douyin-card-not-found');
      return douyinObservation.probeAccount(args[0]);
    },
    bindDouyinAccount: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['accountIdentity', 'cardId', 'confirmed', 'claimExisting']) || args[0].confirmed !== true
        || (args[0].claimExisting !== undefined && typeof args[0].claimExisting !== 'boolean')) invalid('douyin-binding');
      requiredString(args[0].cardId, 80, 'douyin-card-id');
      const card = store.getCard(args[0].cardId);
      if (!card || card.deletedAt) throw new Error('douyin-card-not-found');
      return douyinObservation.bindAccount(args[0]);
    },
    clearDouyinAccountBinding: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['accountIdentity', 'confirmed']) || args[0].confirmed !== true) invalid('douyin-unbind');
      return douyinObservation.clearAccountBinding(args[0]);
    },
    enableDouyinTracking: async (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['accountIdentity', 'confirmed']) || args[0].confirmed !== true) invalid('douyin-tracking');
      const result = douyinObservation.enableTracking(args[0]);
      await runSync(result.accountIdentity);
      return result;
    },
    disableDouyinTracking: (args) => {
      if (args.length !== 1 || typeof args[0] !== 'string') invalid('douyin-tracking');
      const result = douyinObservation.disableTracking(args[0]);
      scheduleSync();
      return result;
    },
    setDouyinSelectedWork: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['accountIdentity', 'selection'])) invalid('douyin-selected-work');
      return douyinObservation.setSelectedWork(args[0].selection, args[0].accountIdentity);
    },
    syncDouyinObservation: (args) => { if (args.length !== 1 || typeof args[0] !== 'string') invalid('douyin-sync'); return douyinObservation.sync(args[0]); },
    syncDouyinObservationIfDue: (args) => { if (args.length !== 1 || typeof args[0] !== 'string') invalid('douyin-sync'); return douyinObservation.syncIfDue(args[0]); },
    importDouyinObservation: (args) => { if (args.length !== 1) invalid('douyin-import'); return douyinObservation.importObservation(args[0]); },
    createDouyinVideoHandoffDraft: (args) => { if (args.length !== 1) invalid('douyin-video-draft'); return douyinObservation.createVideoHandoffDraft(args[0]); },
    createDouyinVideoTrialRecord: (args) => { if (args.length !== 1) invalid('douyin-video-trial'); return douyinObservation.createVideoTrialRecord(args[0]); },
    updateDouyinVideoHandoffDraft: (args) => { if (args.length !== 1) invalid('douyin-video-draft'); return douyinObservation.updateVideoHandoffDraft(args[0]); },
    createDouyinDraftHandoff: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['draftId', 'accountIdentity', 'input', 'expectedEditVersion'])
        || !exactKeys(args[0].input, ['agentId', 'cardId', 'goal'])) invalid('douyin-handoff');
      requiredString(args[0].draftId, 80, 'douyin-draft-id');
      const accountIdentity = requiredString(args[0].accountIdentity, 100, 'douyin-account-id');
      const draft = douyinObservation.getVideoHandoffDraft(args[0].draftId, accountIdentity);
      const { expectedEditVersion } = args[0];
      if (expectedEditVersion !== undefined && expectedEditVersion !== draft.editVersion) throw new Error('douyin-video-draft-version-changed');
      const input = args[0].input;
      if (input.goal !== draft.goal) throw new Error('douyin-handoff-goal-must-match-draft');
      const card = store.getCard(input.cardId);
      if (!card || card.responsibleAgentId !== input.agentId) throw new Error('douyin-handoff-card-owner-required');
      const binding = store.db.prepare('SELECT card_id FROM workbench_preview_douyin_accounts WHERE account_identity=?').get(accountIdentity);
      if (!binding || binding.card_id !== input.cardId) throw new Error('douyin-handoff-account-card-mismatch');
      const linkedId = douyinObservation.getDraftHandoffLink(args[0].draftId, accountIdentity);
      if (linkedId) {
        const linked = store.getHandoff(linkedId);
        if (!linked || linked.cardId !== input.cardId || linked.agentId !== input.agentId) throw new Error('douyin-linked-handoff-missing');
        return linked;
      }
      const hash = createHash('sha256').update(`douyin-draft-handoff:${args[0].draftId}`, 'utf8').digest('hex').slice(0, 32).split('');
      hash[12] = '5';
      hash[16] = ((Number.parseInt(hash[16], 16) & 3) | 8).toString(16);
      const hex = hash.join('');
      const requestId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      return store.createHandoff({ ...input, requestId }, (handoff) => douyinObservation.linkDraftToHandoff({ draftId: args[0].draftId, handoffId: handoff.id, accountIdentity, expectedEditVersion }));
    },
    getDouyinHandoffEvidence: (args) => {
      if (args.length !== 1) invalid('douyin-handoff-evidence');
      return douyinObservation.getLinkedHandoffEvidence(requiredString(args[0], 80, 'douyin-handoff-id'));
    },
  };

  const workspaceBindingActions = {
    inspectGoalWorkflowDeliveryFile: async (args) => {
      if (isOwnerAction?.() !== true) throw new Error('task-deliverables-owner-required');
      if (args.length !== 1 || !exactKeys(args[0], ['handoffId', 'stepId', 'attempt', 'resultDigest', 'file', 'reportReference', 'logDigest'])) invalid('workflow-delivery-file');
      const input = args[0];
      const handoffId = requiredString(input.handoffId, 80, 'task-deliverables-handoff-id');
      const stepId = requiredString(input.stepId, 80, 'goal-workflow-step-id');
      const file = requiredString(input.file, 500, 'task-deliverables-file');
      if (Object.hasOwn(input, 'reportReference')) requiredString(input.reportReference, 500, 'task-deliverables-report-reference');
      if (!Number.isSafeInteger(input.attempt) || input.attempt < 1
        || typeof input.resultDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.resultDigest)
        || Object.hasOwn(input, 'logDigest') && (typeof input.logDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.logDigest))) invalid('workflow-delivery-version');
      const findSource = () => {
        const step = goalWorkflow?.get(handoffId)?.steps?.find(candidate => candidate.id === stepId);
        const historical = step && input.attempt < step.attempt;
        const attempt = historical ? step.attempts?.find(entry => entry.attempt === input.attempt) : step?.attempts?.at(-1);
        if (attempt?.attempt !== input.attempt || attempt.resultDigest !== input.resultDigest || !attempt.childHandoffId) return null;
        if (!historical && (step.attempt !== input.attempt || !step.result || JSON.stringify(step.result) !== JSON.stringify(attempt.result)
          || step.childHandoffId !== attempt.childHandoffId)) return null;
        const review = historical ? attempt.review : step.review;
        const receipt = !historical && input.reportReference ? reviewedDeliveryAttempt(step, review)?.deliveryAcceptance : null;
        const acceptedFileDigest = receipt?.resultDigest === attempt.resultDigest
          ? receipt.fileEvidence?.files?.find(entry => entry.path === file)?.digest : undefined;
        if (input.reportReference && !historical && !/^[a-f0-9]{64}$/.test(acceptedFileDigest ?? '')) return null;
        const evidenceInput = input.reportReference ? { ...input, file: input.reportReference } : input;
        const { registered, digest } = workflowRunFileEvidence(review, evidenceInput);
        const snapshot = review?.fileDelivery;
        if (!input.reportReference && input.logDigest === undefined && step.requiredFiles?.includes(file)
          && snapshot?.snapshotId && snapshot.sourceHandoffId === attempt.childHandoffId && snapshot.attempt === input.attempt) {
          return { snapshot: { ...snapshot, rootHandoffId: handoffId, stepId, resultDigest: input.resultDigest } };
        }
        const matchingReport = input.reportReference ? workflowHistoricalFileReports(review, input)
          .find(report => report.reference === input.reportReference && report.logDigest === input.logDigest) : null;
        if ((historical || input.logDigest !== undefined) && !digest) return null;
        if (input.reportReference && (!step.requiredFiles?.includes(file) || !matchingReport)) return null;
        if (!historical && !step.requiredFiles?.includes(file) && !registered) return null;
        return { handoffId: attempt.childHandoffId, historical, registeredTestEvidenceDigest: digest,
          reportReference: input.reportReference, fileVersion: matchingReport?.fileVersion, acceptedFileDigest };
      };
      const changed = { status: 'changed', reason: 'workflow-delivery-file-binding-changed', file: null };
      const source = findSource();
      if (!source) return changed;
      if (source.snapshot) {
        const artifact = workflowDeliverySnapshots?.read(source.snapshot, file);
        return artifact ? { status: 'verified', reason: null, file: artifact,
          version: { revision: input.attempt, snapshotId: source.snapshot.snapshotId } } : changed;
      }
      const inspection = source.reportReference
        ? taskDeliverables.inspectHistoricalRequiredFile(source.handoffId, file,
          { reportReference: source.reportReference, logDigest: source.registeredTestEvidenceDigest, fileVersion: source.fileVersion })
        : await taskDeliverables.inspectTaskDeliverables(source.handoffId, file,
          { registeredTestEvidenceDigest: source.registeredTestEvidenceDigest, historical: source.historical,
            verifyLogDigest: input.logDigest !== undefined });
      const current = findSource();
      if (current?.handoffId !== source.handoffId || current.historical !== source.historical
        || current.registeredTestEvidenceDigest !== source.registeredTestEvidenceDigest
        || current.reportReference !== source.reportReference || current.fileVersion !== source.fileVersion
        || current.acceptedFileDigest !== source.acceptedFileDigest) return changed;
      if (source.acceptedFileDigest && inspection.status === 'verified' && inspection.artifacts[0]?.digest !== source.acceptedFileDigest) {
        return { status: 'unavailable', reason: 'accepted-original-file-digest-mismatch', file: null };
      }
      const binding = inspection.binding;
      return { status: inspection.status, reason: inspection.reason ?? null, file: inspection.artifacts[0] ?? null,
        ...(binding ? { version: { branch: binding.branch, baseCommit: binding.baseCommit,
          currentCommit: binding.currentCommit, revision: binding.revision } } : {}) };
    },
    inspectTaskDeliverables: (args) => {
      if (typeof isOwnerAction !== 'function' || isOwnerAction() !== true) throw new Error('task-deliverables-owner-required');
      if (args.length < 1 || args.length > 2 || typeof args[0] !== 'string') invalid('task-deliverables-inspect');
      const handoffId = requiredString(args[0], 80, 'task-deliverables-handoff-id');
      const selection = args[1];
      if (exactKeys(selection, ['listOnly']) && Object.hasOwn(selection, 'listOnly') && selection.listOnly === true) {
        return taskDeliverables.inspectTaskDeliverables(handoffId, undefined, { changedOnly: true, listOnly: true });
      }
      const file = args.length === 2 ? requiredString(selection, MAX_DELIVERY_FILE_PATH, 'task-deliverables-file') : undefined;
      return taskDeliverables.inspectTaskDeliverables(handoffId, file, { changedOnly: true });
    },
    getTaskWorkspaceBinding: (args) => {
      if (args.length !== 1 || typeof args[0] !== 'string') invalid('task-workspace-binding');
      return workspaceBindings.get(requiredString(args[0], 80, 'workspace-binding-handoff-id'));
    },
    inspectTaskWorkspaceBinding: (args) => {
      if (args.length !== 1 || typeof args[0] !== 'string') invalid('task-workspace-binding-inspect');
      return workspaceBindings.inspect(requiredString(args[0], 80, 'workspace-binding-handoff-id'));
    },
    previewTaskWorkspaceBinding: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['handoffId', 'workspaceRoot', 'declaredScope'])) invalid('task-workspace-binding-preview');
      return workspaceBindings.preview(args[0]);
    },
    bindTaskWorkspace: (args) => {
      if (args.length !== 1 || !exactKeys(args[0], ['handoffId', 'workspaceRoot', 'repositoryId', 'branch', 'baseCommit', 'currentCommit', 'declaredScope', 'expectedRevision'])) invalid('task-workspace-binding-update');
      return workspaceBindings.bind(args[0]);
    },
  };

  const actions = Object.create(null);
  Object.assign(actions, archive, assistantActions, dshAgentModelActions, localTextActions);
  Object.assign(actions, importedDocuments);
  actions.getMobileSharingPreview = (args) => {
    if (args.length) invalid('mobile-sharing-preview');
    if (isOwnerAction?.() !== true) throw new Error('mobile-sharing-preview-owner-required');
    return store.getMobileSharingPreview();
  };
  Object.assign(actions, workspaceBindingActions);
  const publicSkillCatalog = createPublicSkillCatalog();
  actions.listPublicSkillSources = () => publicSkillCatalog.list();
  actions.previewPublicSkillSource = (args) => {
    if (args.length !== 1 || !exactKeys(args[0], ['url'])) invalid('public-skill-preview');
    return publicSkillCatalog.preview(args[0]);
  };
  if (douyinObservation) Object.assign(actions, douyinRead, douyinWrite);
  for (const [name, call] of Object.entries({
    listReferenceSuggestions: referenceSuggestions.list,
    createReferenceSuggestion: referenceSuggestions.create,
    recordReferenceSuggestionFeedback: referenceSuggestions.decide,
    listReferenceSuggestionFeedback: referenceSuggestions.history,
  })) {
    actions[name] = (args) => {
      if (args.length !== 1) invalid('reference-suggestion');
      return call(args[0]);
    };
  }
  const dispatch = Object.freeze(Object.fromEntries(Object.entries(actions).map(([name, action]) => [name, (...args) => action(args)])));

  return {
    capabilities: Object.freeze({
      archiveWorkspaceCapability: true,
      localDocumentLibraryCapability: true,
      archiveMaintenanceCapability: false,
      archiveWriteCapability: false,
      localTextExecutionCapability: Boolean(localTextExecution),
      dshAgentModelsCapability: Boolean(dshAgentModels),
      douyinObservationCapability: Boolean(douyinObservation),
      referenceSuggestionsCapability: true,
      agentAssistantCapability: true,
      taskArchiveScopeCapability: false,
      taskWorkspaceBindingCapability: true,
    }),
    actions: dispatch,
    verifyDeliveryAcceptanceFiles: (sourceHandoffId, evidence, registeredDigests, binding) => {
      if (!evidence.snapshotId) return taskDeliverables.verifyAcceptanceFiles(sourceHandoffId, evidence, registeredDigests);
      return binding.fileDelivery?.sourceHandoffId === sourceHandoffId
        && binding.fileDelivery.snapshotId === evidence.snapshotId
        && workflowDeliverySnapshots?.verify({ ...binding, ...binding.fileDelivery }, evidence.files) === true;
    },
    captureReworkFiles: taskDeliverables.captureReworkFiles,
    readVerifiedWorkflowRunReports: taskDeliverables.readVerifiedWorkflowRunReports,
    readWorkspaceBinding: workspaceBindings.get,
    resolveExecutionModel,
    resolveExecutionRoute,
    resolveWorkspace: workspaceBindings.inspect,
    rankSemanticDocuments: semanticSearch.rankAuthorizedPaths,
    hasPendingScheduledObservation: () => schedulerInFlight.size !== 0,
    attachExecutor(executor) { localTextExecution?.attachExecutor(executor); },
    async close() {
      schedulerClosed = true;
      stopScheduler();
      const localDocumentsClosing = localDocumentLibrary.close();
      const semanticAndSchedulerClosing = (async () => {
        await Promise.all(schedulerInFlight.values());
        await semanticSearch.close();
      })();
      const results = await Promise.allSettled([semanticAndSchedulerClosing, localDocumentsClosing,
        localTextExecution?.close(), douyinObservation?.close()]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
  };
}
