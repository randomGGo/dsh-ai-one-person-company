import { verifyFailedReviewRecoveryBinding } from './failed-review-recovery.mjs';
import { readStableFile } from './task-deliverables.mjs';
import fs from 'node:fs';
import path from 'node:path';

const MAX_REQUIRED_FILES = 20;
const MAX_REQUIRED_FILE_PATH = 240;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;
const ASSURANCE = 'existence-only-not-authorship-or-content';

function pathKey(value) {
  const normalized = path.normalize(value);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
}

export function samePath(left, right) {
  return pathKey(left) === pathKey(right);
}

function withinRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function identity(stat, includeMetadata = false) {
  return [stat.dev, stat.ino, stat.mode, ...(includeMetadata ? [stat.size, stat.mtimeNs, stat.ctimeNs] : [])].join(':');
}

function resolveRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
  const declared = path.resolve(root);
  try {
    const stat = fs.lstatSync(declared, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    const real = fs.realpathSync.native(declared);
    if (!samePath(real, declared)) return null;
    return { path: real, identity: identity(stat) };
  } catch {
    return null;
  }
}

function inspectOne(root, relativePath) {
  const parts = relativePath.split('/');
  const target = path.resolve(root, ...parts);
  if (!withinRoot(root, target)) return { status: 'unverified' };
  let current = root;
  const identities = [];
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = fs.lstatSync(current, { bigint: true }); }
    catch (error) {
      if (error?.code === 'ENOENT' && index === parts.length - 1) {
        return { status: 'missing', identity: JSON.stringify([identities, 'missing']), public: { path: relativePath, status: 'missing' } };
      }
      return { status: error?.code === 'ENOENT' ? 'missing' : 'unverified', identity: JSON.stringify([identities, 'missing']), public: { path: relativePath, status: error?.code === 'ENOENT' ? 'missing' : 'unverified' } };
    }
    if (stat.isSymbolicLink()) return { status: 'unverified', public: { path: relativePath, status: 'unverified' } };
    let real;
    try { real = fs.realpathSync.native(current); }
    catch { return { status: 'unverified', public: { path: relativePath, status: 'unverified' } }; }
    if (!samePath(real, current)) return { status: 'unverified', public: { path: relativePath, status: 'unverified' } };
    const final = index === parts.length - 1;
    if (!final && !stat.isDirectory() || final && (!stat.isFile() || stat.nlink !== 1n
      || stat.size > BigInt(Number.MAX_SAFE_INTEGER))) {
      return { status: 'unverified', public: { path: relativePath, status: 'unverified' } };
    }
    identities.push(identity(stat, final));
    if (final) return { status: 'present', identity: JSON.stringify(identities), public: {
      path: relativePath, status: 'present', size: Number(stat.size),
    } };
  }
  return { status: 'unverified', public: { path: relativePath, status: 'unverified' } };
}

export function normalizeRequiredFiles(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_REQUIRED_FILES) throw new Error('invalid-required-files');
  const seen = new Set();
  const paths = Array.from({ length: value.length }, (_, index) => {
    const item = value[index];
    if (!Object.hasOwn(value, index) || typeof item !== 'string' || item.length < 1 || item.length > MAX_REQUIRED_FILE_PATH
      || /[\\:\0-\x1f\x7f]/.test(item) || item.startsWith('/')) throw new Error('invalid-required-file-path');
    const parts = item.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part) || WINDOWS_RESERVED_NAME.test(part))) {
      throw new Error('invalid-required-file-path');
    }
    const key = process.platform === 'win32' ? item.toLocaleLowerCase('en-US') : item;
    if (seen.has(key)) throw new Error('duplicate-required-file-path');
    seen.add(key);
    return item;
  });
  return paths;
}

export function inspectRequiredFiles({ root, requiredFiles, readContent = false } = {}) {
  let paths;
  try { paths = normalizeRequiredFiles(requiredFiles); }
  catch { return { status: 'unavailable', files: [], assurance: ASSURANCE }; }
  if (!paths) return { status: 'unavailable', files: [], assurance: ASSURANCE };
  const files = paths.map((file) => ({ path: file, status: 'unverified' }));
  const initialRoot = resolveRoot(root);
  const unavailable = { status: 'unavailable', files, assurance: ASSURANCE };
  if (!initialRoot) return unavailable;
  const rootStillCurrent = () => {
    const current = resolveRoot(root);
    return current?.identity === initialRoot.identity && samePath(current.path, initialRoot.path);
  };
  const observations = paths.map((file) => inspectOne(initialRoot.path, file));
  if (!rootStillCurrent()) return unavailable;
  const captured = readContent && observations.every(item => item.status === 'present')
    ? paths.map(file => readStableFile(initialRoot.path, file, undefined, true)) : null;
  for (let index = 0; index < paths.length; index += 1) {
    const prior = observations[index];
    if (prior.status === 'unverified') continue;
    const current = inspectOne(initialRoot.path, paths[index]);
    if (current.status !== prior.status || current.identity !== prior.identity) {
      observations[index] = { status: 'unverified', public: { path: paths[index], status: 'unverified' } };
    }
  }
  if (!rootStillCurrent()) return unavailable;
  const resultFiles = observations.map((item, index) => item.public ?? { path: requiredFiles[index], status: 'unverified' });
  const hasUnverified = observations.some((item) => item.status === 'unverified');
  const hasMissing = observations.some((item) => item.status === 'missing');
  return { status: hasUnverified ? 'unavailable' : hasMissing ? 'incomplete' : 'present', files: resultFiles, assurance: ASSURANCE,
    ...(!hasUnverified && !hasMissing && captured?.every((file, index) => file.status === 'verified'
      && file.size === resultFiles[index].size) && { captured }) };
}

export function manualFileSourceSettings({ source, sourceGrant, sourceChoice, nativeSessionSettings, recoveredFiles = false }) {
  const sourceSettings = sourceChoice?.nativeSessionSettings;
  const sourceStatusAllowed = recoveredFiles
    ? source?.execution.status === 'failed' && Boolean(sourceGrant?.revokedAt)
    : source?.execution.status === 'completed' && ['active', 'exhausted'].includes(sourceGrant?.status)
      && !sourceGrant.revokedAt && sourceGrant.expiresAt > Date.now();
  if (!sourceStatusAllowed || !source.execution.sessionId || !source.execution.requestId
    || !source.execution.promptIntentAt || source.execution.promptIntentAuthorizationId !== sourceGrant?.authorizationId
    || source.execution.promptIntentSessionId !== source.execution.sessionId || source.execution.promptIntentRequestId !== source.execution.requestId
    || !sourceGrant?.allowDshFileTools || sourceGrant.employeeId !== source.agentId || sourceGrant.goalWorkflowStage
    || sourceChoice?.mode !== 'new' || sourceChoice.choiceSource !== 'owner' || sourceChoice.nativeSessionSettingsInvalid
    || sourceChoice.nativeAuthorizationId !== sourceGrant.authorizationId || sourceSettings?.nativeAuthorizationId !== sourceGrant.authorizationId
    || sourceSettings.presetSpec?.sandbox !== 'workspace-write' || !sourceSettings.workspaceCanonicalPath
    || nativeSessionSettings?.matches?.(sourceSettings) !== true) return null;
  return sourceSettings;
}

export function manualFileReviewSessionIssue({ reviewerSettings, ...source }) {
  const sourceSettings = manualFileSourceSettings(source);
  if (!sourceSettings) return 'manual-workflow-file-review-source-unavailable';
  if (reviewerSettings?.presetSpec?.sandbox !== 'read-only' || reviewerSettings.workspaceId !== sourceSettings.workspaceId
    || !reviewerSettings.workspaceCanonicalPath || !samePath(reviewerSettings.workspaceCanonicalPath, sourceSettings.workspaceCanonicalPath)) {
    return 'manual-workflow-file-review-workspace-required';
  }
  return null;
}

// Metadata only, using the existing issued workflow file scope. No new filesystem grant is implied.
export function createWorkflowFileDeliveryInspector({ store, nativeSessionSettings, captureFileSnapshot } = {}) {
  return ({ sourceHandoffId, sourceSessionId, sourceRequestId, attempt, reviewHandoffId, requiredFiles, ownerAssignedReview, snapshotScope }) => {
    const unavailable = { status: 'unavailable', files: [], assurance: ASSURANCE };
    try {
      if (reviewHandoffId) {
        const reviewer = store.getHandoff(reviewHandoffId);
        const rework = reviewer && store.validateRecoveredReworkTask?.({handoffId:reviewHandoffId,phase:'tool',
          sessionId:reviewer.execution.sessionId,requestId:reviewer.execution.requestId,toolName:'read'});
        if(rework) {
          const source=store.getHandoff(sourceHandoffId), sourceNative=store.getNativeTextAuthorization(sourceHandoffId);
          const sourceTask=store.db.prepare("SELECT * FROM workbench_recovered_rework_role_tasks WHERE activation_id=? AND role='executor'").get(rework.activationId);
          const choice=store.getManagedSessionExecutionChoice(reviewHandoffId);
          if(rework.role!=='reviewer' || rework.attempt!==attempt || sourceTask?.handoff_id!==sourceHandoffId
            || sourceTask.status!=='completed' || sourceTask.session_id!==sourceSessionId || sourceTask.request_id!==sourceRequestId
            || source?.execution.status!=='completed' || source.execution.queue?.state!=='done'
            || source.execution.sessionId!==sourceSessionId || source.execution.requestId!==sourceRequestId
            || source.execution.promptIntentAuthorizationId!==sourceTask.native_id
            || source.execution.promptIntentSessionId!==sourceSessionId || source.execution.promptIntentRequestId!==sourceRequestId
            || sourceNative?.authorizationId!==sourceTask.native_id || !sourceNative.revokedAt
            || sourceTask.result_digest!==rework.resultDigest || !['starting','running'].includes(reviewer.execution.status)
            || JSON.stringify(normalizeRequiredFiles(requiredFiles))!==JSON.stringify(rework.fileBaseline?.files?.map(file=>file.path))
            || nativeSessionSettings?.matches?.(rework.workspaceSelection)!==true
            || choice?.nativeAuthorizationId!==rework.authorizationId || choice.nativeSessionSettingsInvalid
            || choice.nativeSessionSettings?.presetSpec?.sandbox!=='read-only'
            || nativeSessionSettings?.verify?.({selection:choice.nativeSessionSettings,sessionId:reviewer.execution.sessionId})!==true) return unavailable;
          return inspectRequiredFiles({root:rework.workspaceSelection.workspaceCanonicalPath,requiredFiles});
        }
        const readGrant = store.getNativeTextAuthorization(reviewHandoffId);
        const reviewStage = readGrant?.goalWorkflowStage;
        const reviewParent = reviewStage && store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(reviewStage.grantId);
        const reviewPolicy = reviewParent && JSON.parse(reviewParent.policy_json);
        const recovery = reviewPolicy?.failedReviewRecovery;
        if (recovery) {
          const choice = store.getManagedSessionExecutionChoice(reviewHandoffId);
          const settings = choice?.nativeSessionSettings;
          const selection = reviewPolicy.fileTools?.selection;
          if (!reviewer || !['starting','running'].includes(reviewer.execution.status)
            || !['active','paused'].includes(reviewParent.status) || reviewParent.expires_at <= Date.now()
            || !readGrant.allowDshFileTools || !['active','exhausted'].includes(readGrant.status) || readGrant.revokedAt || readGrant.expiresAt <= Date.now()
            || reviewStage.role !== 'reviewer' || recovery.sourceHandoffId !== sourceHandoffId || recovery.sourceSessionId !== sourceSessionId
            || recovery.sourceRequestId !== sourceRequestId || recovery.attempt !== attempt
            || choice?.nativeAuthorizationId !== readGrant.authorizationId || choice.nativeSessionSettingsInvalid
            || settings?.permissionPreset !== 'read-only' || settings.presetSpec?.sandbox !== 'read-only'
            || settings.workspaceId !== selection?.workspaceId || settings.workspaceCanonicalPath !== selection?.workspaceCanonicalPath
            || nativeSessionSettings?.matches?.(selection) !== true
            || nativeSessionSettings?.verify?.({ selection: settings, sessionId: reviewer.execution.sessionId }) !== true
            || JSON.stringify(requiredFiles) !== JSON.stringify(recovery.files.files.map((file) => file.path))) return unavailable;
          verifyFailedReviewRecoveryBinding(store, reviewPolicy, reviewHandoffId, { allowDecided: true });
          return { status: 'present', assurance: ASSURANCE, files: recovery.files.files.map((file) => ({ path: file.path, size: file.size, status: 'present' })) };
        }
      }
      const source = store.getHandoff(sourceHandoffId);
      const sourceGrant = store.getNativeTextAuthorization(sourceHandoffId);
      const stage = sourceGrant?.goalWorkflowStage;
      const recoveredFiles = ownerAssignedReview?.recoveredFiles === true;
      const sourceChoice = store.getManagedSessionExecutionChoice(sourceHandoffId);
      const sourceSettings = sourceChoice?.nativeSessionSettings;
      if (!source || source.execution.status !== (recoveredFiles ? 'failed' : 'completed') || source.execution.sessionId !== sourceSessionId
        || source.execution.requestId !== sourceRequestId || !sourceSessionId || !sourceRequestId
        || !source.execution.promptIntentAt || source.execution.promptIntentAuthorizationId !== sourceGrant?.authorizationId
        || source.execution.promptIntentSessionId !== sourceSessionId || source.execution.promptIntentRequestId !== sourceRequestId
        || !sourceGrant?.allowDshFileTools || sourceGrant.employeeId !== source.agentId
        || sourceChoice?.nativeAuthorizationId !== sourceGrant.authorizationId || sourceChoice.nativeSessionSettingsInvalid
        || sourceSettings?.nativeAuthorizationId !== sourceGrant.authorizationId) return unavailable;
      if (ownerAssignedReview && !stage) {
        const reviewer = store.getHandoff(reviewHandoffId);
        const readGrant = store.getNativeTextAuthorization(reviewHandoffId);
        const choice = store.getManagedSessionExecutionChoice(reviewHandoffId);
        const settings = choice?.nativeSessionSettings;
        if (ownerAssignedReview.reviewHandoffId !== reviewHandoffId || reviewer?.agentId !== ownerAssignedReview.reviewerAgentId
          || reviewer.agentId === source.agentId || reviewer.cardId !== source.cardId
          || !['starting', 'running'].includes(reviewer.execution.status) || !reviewer.execution.sessionId
          || reviewer.execution.sessionId === sourceSessionId || !reviewer.execution.requestId
          || !readGrant?.allowDshFileTools || readGrant.goalWorkflowStage || readGrant.employeeId !== reviewer.agentId
          || !['active', 'exhausted'].includes(readGrant.status) || readGrant.revokedAt || readGrant.expiresAt <= Date.now()
          || choice?.mode !== 'new' || choice.choiceSource !== 'owner' || choice.nativeSessionSettingsInvalid
          || choice.nativeAuthorizationId !== readGrant.authorizationId || settings?.nativeAuthorizationId !== readGrant.authorizationId
          || manualFileReviewSessionIssue({ source, sourceGrant, sourceChoice, reviewerSettings: settings, nativeSessionSettings, recoveredFiles })
          || nativeSessionSettings?.verify?.({ selection: settings, sessionId: reviewer.execution.sessionId }) !== true) return unavailable;
        return inspectRequiredFiles({ root: settings.workspaceCanonicalPath, requiredFiles });
      }
      if (stage?.role !== 'executor' || stage.attempt !== attempt || !stage.fileTools) return unavailable;
      const parent = store.db.prepare('SELECT status,expires_at,policy_json FROM workbench_goal_workflow_continuations WHERE grant_id=?').get(stage.grantId);
      const policy = parent && JSON.parse(parent.policy_json);
      const approvedStep = policy?.plan?.find((step) => step.id === stage.stepId);
      if (!parent || !['active', 'paused'].includes(parent.status) || parent.expires_at <= Date.now()
        || policy.rootHandoffId !== stage.rootHandoffId || approvedStep?.assigneeId !== source.agentId
        || JSON.stringify(normalizeRequiredFiles(approvedStep.requiredFiles)) !== JSON.stringify(normalizeRequiredFiles(requiredFiles))
        || JSON.stringify(policy.fileTools) !== JSON.stringify(stage.fileTools)) return unavailable;
      const selection = stage.fileTools.selection;
      for (const key of ['workspaceId', 'workspacePath', 'workspaceCanonicalPath', 'permissionPreset']) {
        if (sourceSettings[key] !== selection[key]) return unavailable;
      }
      if (JSON.stringify(sourceSettings.presetSpec) !== JSON.stringify(selection.presetSpec)
        || nativeSessionSettings?.matches?.(selection) !== true) return unavailable;
      let readGrant = sourceGrant;
      if (reviewHandoffId) {
        const reviewer = store.getHandoff(reviewHandoffId);
        readGrant = store.getNativeTextAuthorization(reviewHandoffId);
        const reviewStage = readGrant?.goalWorkflowStage;
        const choice = store.getManagedSessionExecutionChoice(reviewHandoffId);
        if (!reviewer || !['starting', 'running'].includes(reviewer.execution.status)
          || readGrant?.employeeId !== reviewer.agentId || reviewer.agentId !== approvedStep.reviewerAgentId
          || reviewStage?.role !== 'reviewer' || reviewStage.grantId !== stage.grantId
          || reviewStage.stepId !== stage.stepId || reviewStage.attempt !== attempt
          || JSON.stringify(reviewStage.fileTools) !== JSON.stringify(stage.fileTools)
          || choice?.nativeAuthorizationId !== readGrant.authorizationId || choice.nativeSessionSettingsInvalid
          || choice.nativeSessionSettings?.nativeAuthorizationId !== readGrant.authorizationId
          || nativeSessionSettings?.verify?.({ selection: choice.nativeSessionSettings, sessionId: reviewer.execution.sessionId }) !== true) return unavailable;
      }
      if (!readGrant?.allowDshFileTools || !['active', 'exhausted'].includes(readGrant.status)
        || readGrant.revokedAt || readGrant.expiresAt <= Date.now()) return unavailable;
      const root = selection.workspaceCanonicalPath;
      const observed = inspectRequiredFiles({ root, requiredFiles });
      const onlyWriteFile = stage.onlyWriteFile;
      const observation = observed.status === 'present' && !recoveredFiles && source.execution.queue?.state === 'done'
        && onlyWriteFile && approvedStep.onlyWriteFile === onlyWriteFile ? { ...observed, executorWriteLimit: onlyWriteFile } : observed;
      if (observation.status !== 'present' || !reviewHandoffId || !snapshotScope
        || stage.rootHandoffId !== snapshotScope.rootHandoffId || stage.stepId !== snapshotScope.stepId) return observation;
      return { ...observation, ...captureFileSnapshot?.({ root, requiredFiles, ...snapshotScope,
        sourceHandoffId, sourceSessionId, sourceRequestId, attempt }) };
    } catch { return unavailable; }
  };
}
