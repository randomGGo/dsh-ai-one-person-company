import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_UPDATE_BODY_BYTES = 45 * 1024 * 1024;
const METHOD_ARITY = new Map([
  ['getSemanticSearchStatus', [0, 0]], ['configureSemanticSearchModel', [1, 1]], ['indexSemanticDocuments', [1, 1]], ['searchSemanticDocuments', [1, 1]], ['cancelSemanticOperation', [0, 1]],
  ['getWorkspace', [0, 0]], ['getCard', [1, 1]], ['listCardLinks', [1, 1]], ['listMetricHistory', [2, 2]],
  ['getUpdateState', [0, 0]], ['getReleasePackageEvidence', [0, 0]], ['setUpdateChannel', [1, 1]], ['checkForUpdates', [0, 0]], ['importOfflineUpdatePackage', [1, 1]],
  ['setExecutionConcurrency', [1, 1]],
  ['listDshAgentModels', [0, 0]], ['getDshAgentModel', [1, 1]], ['setDshAgentModel', [1, 1]],
  ['getTaskWorkspaceBinding', [1, 1]], ['inspectTaskWorkspaceBinding', [1, 1]],
  ['previewTaskWorkspaceBinding', [1, 1]], ['bindTaskWorkspace', [1, 1]], ['inspectTaskDeliverables', [1, 2]],
  ['addCardLink', [1, 1]], ['removeCardLink', [1, 1]], ['saveCard', [1, 1]], ['saveMetric', [1, 1]],
  ['createAgent', [1, 1]], ['updateAgent', [1, 1]], ['deleteAgent', [1, 1]], ['deleteCard', [1, 1]],
  ['saveProjectProgress', [1, 1]], ['createHandoff', [1, 1]], ['saveUnassignedTarget', [1, 1]],
  ['updateUnassignedTargetCard', [1, 1]], ['getHandoff', [1, 1]], ['createExecutionPermissionRequest', [1, 1]],
  ['createReviewRequest', [1, 1]], ['decideReviewRequest', [1, 1]], ['cancelQueuedHandoff', [1, 1]],
  ['getGoalWorkflow', [1, 1]], ['getGoalWorkflowSuggestion', [1, 1]], ['updateGoalWorkflow', [1, 1]], ['createGoalWorkflowCollectionHandoff', [1, 1]],
  ['getContextGovernance', [1, 1]], ['saveContextCheckpoint', [1, 1]], ['prepareContextRotation', [1, 1]], ['readContextResumePacket', [1, 1]], ['getExecutionPlatformPreflight', [1, 1]],
  ['getSessionGovernanceEvents', [1, 1]], ['getSessionGovernanceOverview', [1, 1]], ['listSessionHistoryReadGrants', [1, 1]], ['issueSessionHistoryReadGrant', [1, 1]], ['revokeSessionHistoryReadGrant', [1, 1]], ['scanRequiredArchiveMaintenanceQueue', [0, 0]],
  ['getTaskDelegationBudget', [1, 2]], ['issueTaskDelegationBudget', [1, 1]], ['revokeTaskDelegationBudget', [1, 1]],
  ['getNativeTextAuthorizationPreview', [1, 1]], ['issueNativeTextAuthorization', [1, 1]],
  ['getNativeTextAuthorization', [1, 1]], ['revokeNativeTextAuthorization', [1, 1]],
  ['listAgentSessionUsages', [0, 1]],
  ['createUnassignedTargetHandoff', [1, 1]], ['createUnassignedTargetAttributionHandoff', [1, 1]], ['getArchiveLocation', [0, 0]], ['getArchiveOverview', [0, 0]],
  ['createArchiveLocation', [0, 0]], ['bindArchiveLocation', [2, 2]],
  ['listArchiveEntries', [0, 2]], ['searchArchiveEntries', [1, 2]], ['previewArchiveEntry', [1, 2]],
  ['previewArchiveConnection', [1, 1]], ['syncArchiveCards', [2, 2]], ['listCardArchiveLinks', [1, 1]], ['listArchiveCardSources', [1, 2]],
  ['saveCardArchiveLink', [2, 3]], ['removeCardArchiveLink', [2, 3]], ['cardArchivePassages', [2, 2]],
  ['getCeoManualPatrol', [0, 0]], ['runCeoManualPatrol', [0, 0]], ['createCeoManualReviewHandoff', [0, 0]],
  ['configureCeoLifecyclePatrol', [1, 1]],
  ['prepareCeoScheduleIntake', [0, 0]], ['createCeoSchedule', [1, 1]], ['disableCeoSchedule', [0, 0]],
  ['listArchiveMaintenanceProposals', [1, 1]], ['getArchiveMaintenanceOwnerView', [1, 1]],
  ['reviewArchiveMaintenanceByOwner', [1, 1]], ['prepareArchiveMaintenanceWriteGrant', [1, 1]], ['createArchiveMaintenanceReviewHandoff', [1, 1]],
  ['recordArchiveMaintenanceIndependentReview', [1, 1]], ['applyArchiveMaintenanceProposal', [1, 1]],
  ['reconcileArchiveMaintenanceProposal', [1, 1]], ['recoverArchiveMaintenanceProposal', [1, 1]],
  ['attachContextArchiveProposal', [1, 1]],
]);

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasUnsafeKey(value, depth = 0) {
  if (depth > 32) return true;
  if (Array.isArray(value)) return value.some((item) => hasUnsafeKey(item, depth + 1));
  if (!isPlainRecord(value)) return false;
  return Reflect.ownKeys(value).some((key) => key === '__proto__' || key === 'prototype' || key === 'constructor'
    || typeof key !== 'string' || hasUnsafeKey(value[key], depth + 1));
}

function validRequest(value) {
  return isPlainRecord(value) && Reflect.ownKeys(value).length === 2
    && Object.hasOwn(value, 'method') && Object.hasOwn(value, 'args')
    && typeof value.method === 'string' && value.method.length <= 80
    && Array.isArray(value.args) && value.args.length <= 8
    && !hasUnsafeKey(value);
}

function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

function matchesBearer(header, token) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readBody(request, maxBytes = MAX_BODY_BYTES) {
  const rawLength = request.headers['content-length'];
  if (rawLength !== undefined && (!/^\d+$/.test(rawLength) || Number(rawLength) > maxBytes)) throw new Error('request-too-large');
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('request-too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length).toString('utf8');
}

async function publishDescriptor(descriptorPath, descriptor) {
  const temporaryPath = `${descriptorPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(descriptor), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporaryPath, descriptorPath);
  } catch (error) {
    try { fs.rmSync(temporaryPath, { force: true }); } catch {}
    throw error;
  }
}

export async function startBrowserBridge({ stateDir, dispatch }) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || typeof dispatch !== 'function') throw new Error('browser-bridge-config-invalid');
  const enabledPath = path.join(stateDir, 'browser-bridge.enabled');
  const descriptorPath = path.join(stateDir, 'browser-bridge.json');
  if (!fs.existsSync(enabledPath)) return { enabled: false, close: async () => {} };

  const token = randomBytes(32).toString('base64url');
  const server = createServer(async (request, response) => {
    const packageImport = request.url === '/workbench/update-package';
    if (request.method !== 'POST' || (request.url !== '/workbench' && !packageImport)) return sendJson(response, 404, { ok: false, error: 'not-found' });
    if (Object.hasOwn(request.headers, 'origin')) return sendJson(response, 403, { ok: false, error: 'origin-denied' });
    if (!matchesBearer(request.headers.authorization, token)) return sendJson(response, 401, { ok: false, error: 'unauthorized' });
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) return sendJson(response, 415, { ok: false, error: 'json-required' });
    try {
      const raw = await readBody(request, packageImport ? MAX_UPDATE_BODY_BYTES : MAX_BODY_BYTES);
      const input = JSON.parse(raw);
      if (!validRequest(input)) return sendJson(response, 400, { ok: false, error: 'invalid-request' });
      if (packageImport !== (input.method === 'importOfflineUpdatePackage')) return sendJson(response, 400, { ok: false, error: 'unknown-method' });
      const arity = METHOD_ARITY.get(input.method);
      if (!arity || input.args.length < arity[0] || input.args.length > arity[1]) return sendJson(response, 400, { ok: false, error: 'unknown-method' });
      try {
        const value = await dispatch(input.method, input.args);
        return sendJson(response, 200, { ok: true, value: value === undefined ? null : value });
      } catch {
        return sendJson(response, 400, { ok: false, error: 'action-failed' });
      }
    } catch (error) {
      const status = error?.message === 'request-too-large' ? 413 : 400;
      return sendJson(response, status, { ok: false, error: status === 413 ? 'request-too-large' : 'invalid-request' });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 1_000;

  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => { server.removeListener('listening', onListening); reject(error); };
          const onListening = () => { server.removeListener('error', onError); resolve(); };
          server.once('error', onError);
          server.once('listening', onListening);
          // Dynamic ports avoid Fetch's restricted low ports on hosts with a wider ephemeral range.
          server.listen(randomInt(49152, 65536), '127.0.0.1');
        });
        break;
      } catch (error) {
        // Windows can report EACCES when a selected port is unavailable.
        if (attempt === 4 || (error.code !== 'EADDRINUSE' && error.code !== 'EACCES')) throw error;
      }
    }
    await publishDescriptor(descriptorPath, { port: server.address().port, token });
  } catch (error) {
    server.close();
    server.closeAllConnections?.();
    throw error;
  }

  let closed = false;
  return {
    enabled: true,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      try {
        const current = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
        if (current.token === token) fs.rmSync(descriptorPath, { force: true });
      } catch {}
    },
  };
}
