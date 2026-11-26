import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createCeoControlledPatrolService } from '../src/host/ceo-controlled-patrol.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const directories = [];
const stores = [];
const projectName = 'AI一人公司';
const cardId = 'dsh-workbench-default-card-v1-workbench';
const baseConfig = () => ({ projectName, cardId, agentId: DEFAULT_CEO_AGENT_ID,
  modelSelection: { source: 'dsh-default', selection: null }, dataScope: { allowArchiveExcerpts: false },
  expiresAt: Date.now() + 86400000, maxPatrols: 2, maxDispatches: 1, maxModelRequests: 2 });

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function bindPrompt(store, handoffId, requestId) {
  const authorization = store.getNativeTextAuthorization(handoffId);
  const sessionId = 'synthetic-session';
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=?,
    execution_prompt_intent_at=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=?,
    execution_prompt_intent_authorization_id=? WHERE id=?`)
    .run(sessionId, requestId, new Date().toISOString(), sessionId, requestId, authorization.authorizationId, handoffId);
  store.getNativeModelRequestBinding = () => ({ handoffId, requestId, authorizationId: authorization.authorizationId });
  return { sessionId, requestId };
}

function setup(options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ceo-controlled-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  if (options.legacyOccurrenceSchema) store.db.exec(`CREATE TABLE workbench_ceo_controlled_occurrences (
    occurrence_id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, project_name TEXT NOT NULL, schedule_id TEXT NOT NULL,
    scheduled_at TEXT NOT NULL, handoff_id TEXT UNIQUE, native_authorization_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('reserved','queued','running','blocked','outcome_unknown','completed','cancelled')),
    reason TEXT, closed_by TEXT, resume_claimed_by TEXT, resume_claimed_at TEXT, continuation_receipt_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`);
  if (options.legacyOccurrenceSchema) store.db.prepare(`INSERT INTO workbench_ceo_controlled_occurrences
    (occurrence_id,grant_id,project_name,schedule_id,scheduled_at,status,created_at,updated_at)
    VALUES('legacy-occurrence','legacy-grant','项目甲','legacy-schedule','2026-11-15T00:00:00.000Z','completed',?,?)`)
    .run('2026-11-15T00:00:00.000Z', '2026-11-15T00:00:00.000Z');
  store.db.exec(`CREATE TABLE IF NOT EXISTS archive_workspace_card_links (
    card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(card_id,rel_path)
  )`);
  let liveRoute = { provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: baseConfig().modelSelection };
  let actor = { authorized: true, actorId: 'synthetic-owner-principal' };
  const nativeAuthorizationIssuer = async ({ handoff, grant, expiresAt, maxModelRequests }) => {
    const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: grant.provider, model: grant.model });
    return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
      provider: grant.provider, model: grant.model, modelSelection: preview.modelSelection,
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), expiresAt,
      maxModelRequests, allowArchiveExcerpts: false, archiveBindingId: null,
      snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest });
  };
  const issued = vi.fn(nativeAuthorizationIssuer);
  const native = vi.fn(async () => ({ authorized: true }));
  const enqueue = vi.fn(async ({ handoff }) => { store.queueHandoffExecution(handoff.id); return true; });
  const dispatch = vi.fn(async ({ projectName: targetProject }) => ({ assignmentId: `assignment-${targetProject}`, handoffId: `handoff-${targetProject}` }));
  const verify = vi.fn(async (input) => ({ ...input, verified: true, projectName }));
  const verifyCEORequest = vi.fn(async () => true);
  const serviceDependencies = { store,
    isOwnerAction: () => actor,
    verifyScheduledOccurrence: verify,
    resolveFrozenScope: async (input) => ({ projectName: input.projectName, cardId: input.cardId, agentId: input.agentId,
      ...liveRoute, modelSelection: input.modelSelection ?? liveRoute.modelSelection,
      dataScope: liveRoute.dataScope ?? input.dataScope ?? baseConfig().dataScope }),
    issueTaskNativeAuthorization: issued,
    authorizeNativeRequest: native,
    enqueueHandoff: enqueue,
    verifyCEORequest,
    dispatchRequiredArchiveMaintenance: dispatch,
    ...options };
  const service = createCeoControlledPatrolService(serviceDependencies);
  const previewAndIssue = async (config = baseConfig()) => {
    const preview = await service.previewOwnerGrant(config);
    return service.issueOwnerGrant({ ...config, expectedPreviewDigest: preview.previewDigest });
  };
  const tick = (occurrenceId) => ({ occurrenceId, scheduleId: 'synthetic-schedule', scheduledAt: '2026-11-12T09:00:00.000Z' });
  return { store, stateDir, service, previewAndIssue, tick, issued, native, enqueue: options.enqueueHandoff ?? enqueue, verify, verifyCEORequest,
    reopenService: (nextStore = store) => createCeoControlledPatrolService({ ...serviceDependencies, store: nextStore }),
    dispatch: options.dispatchRequiredArchiveMaintenance ?? dispatch,
    setActor(value) { actor = value; }, setRoute(value) { liveRoute = value; } };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('CEO controlled patrol core', () => {
  it('resolves only the exact receipt occurrence after reopen beyond the recent patrol list', async () => {
    const test = setup();
    const grant = await test.previewAndIssue();
    const original = await test.service.acceptVerifiedTick(test.tick('original-receipt-occurrence'));
    expect(original.status).toBe('queued');
    test.store.db.prepare("UPDATE workbench_ceo_controlled_occurrences SET status='completed',created_at=? WHERE occurrence_id=?")
      .run('2026-11-12T00:00:00.000Z', original.occurrenceId);
    const insert = test.store.db.prepare(`INSERT INTO workbench_ceo_controlled_occurrences
      (occurrence_id,grant_id,project_name,schedule_id,scheduled_at,status,created_at,updated_at)
      VALUES(?,?,?,?,?,'completed',?,?)`);
    test.store.transaction(() => {
      for (let index = 0; index < 100; index += 1) insert.run(
        `later-occurrence-${index}`, grant.grantId, projectName, 'synthetic-schedule',
        '2026-11-13T00:00:00.000Z', '2026-11-13T00:00:00.000Z', '2026-11-13T00:00:00.000Z');
    });
    test.store.close();
    const coldStore = new WorkbenchStore(test.stateDir);
    stores.push(coldStore);
    const restored = test.reopenService(coldStore);
    expect(restored.listOwnerState().occurrences.some((item) => item.occurrenceId === original.occurrenceId)).toBe(false);
    expect(restored.resolveOwnerCheckHistory([{ id: 'synthetic-shared-check', relatedOccurrenceId: original.occurrenceId },
      { id: 'unmatched', relatedOccurrenceId: 'unknown-occurrence' }])).toEqual([
      { id: 'synthetic-shared-check', relatedOccurrenceId: original.occurrenceId, handoffId: original.handoff.id, occurrenceStatus: 'completed' },
      { id: 'unmatched', relatedOccurrenceId: 'unknown-occurrence' },
    ]);
    test.setActor(null);
    expect(() => restored.resolveOwnerCheckHistory([{ relatedOccurrenceId: original.occurrenceId }])).toThrow(/owner/);
  });

  it('adds the trigger source column to an existing occurrence table without rewriting its rows', () => {
    const test = setup({ legacyOccurrenceSchema: true });
    const columns = test.store.db.prepare('PRAGMA table_info(workbench_ceo_controlled_occurrences)').all().map((column) => column.name);
    expect(columns).toContain('trigger_source');
    expect(columns).toContain('business_fingerprint');
    expect(test.store.db.prepare('SELECT trigger_source AS triggerSource FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get('legacy-occurrence')).toEqual({ triggerSource: 'dsh-schedule' });
  });

  it('defaults closed and requires a trusted Owner action plus a fresh scope preview to issue a grant', async () => {
    const test = setup();
    await expect(test.service.acceptVerifiedTick(test.tick('occurrence-no-grant'))).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-grant-missing' });
    test.setActor(null);
    await expect(test.previewAndIssue()).rejects.toThrow('ceo-controlled-owner-required');
    test.setActor({ authorized: true, actorId: 'synthetic-owner-principal' });
    const config = baseConfig();
    await expect(test.service.previewOwnerGrant({ ...config, expiresAt: Date.now() + 31 * 86_400_000 }))
      .rejects.toThrow('ceo-controlled-grant-invalid');
    const preview = await test.service.previewOwnerGrant(config);
    test.setRoute({ provider: 'synthetic-provider', model: 'changed-model',
      modelSelection: config.modelSelection, dataScopeDigest: 'a'.repeat(64) });
    await expect(test.service.issueOwnerGrant({ ...config, expectedPreviewDigest: preview.previewDigest })).rejects.toThrow('ceo-controlled-grant-preview-stale');
    expect(test.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_controlled_grants').get().count).toBe(0);
  });

  it('creates one linked task for a verified occurrence and duplicate delivery cannot enqueue again', async () => {
    const test = setup();
    const grant = await test.previewAndIssue();
    expect(grant).toMatchObject({ status: 'active', issuedBy: 'synthetic-owner-principal', projectName, cardId, agentId: DEFAULT_CEO_AGENT_ID });
    const input = test.tick('occurrence-once');
    const first = await test.service.acceptVerifiedTick(input);
    expect(first).toMatchObject({ status: 'queued', grantId: grant.grantId, handoff: { cardId, agentId: DEFAULT_CEO_AGENT_ID, execution: { status: 'queued' } } });
    expect(test.store.db.prepare('SELECT grant_id AS grantId,handoff_id AS handoffId,status FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?').get(input.occurrenceId))
      .toMatchObject({ grantId: grant.grantId, handoffId: first.handoff.id, status: 'queued' });
    await expect(test.service.acceptVerifiedTick(input)).resolves.toMatchObject({ status: 'duplicate', occurrenceId: input.occurrenceId });
    expect(test.issued).toHaveBeenCalledTimes(1);
    expect(test.enqueue).toHaveBeenCalledTimes(1);
    expect(test.service.getGrant(grant.grantId).patrols).toBe(1);
  });

  it('uses an explicit Host lifecycle authorization without calling the DSH schedule verifier', async () => {
    const test = setup();
    const grant = await test.previewAndIssue();
    const binding = { enabled: true, grantId: grant.grantId, updatedAt: 'synthetic-binding-revision' };
    const executor = test.service.createLifecycleTickExecutor(() => binding);
    const result = await executor({ trigger: 'startup', businessFingerprint: 'f'.repeat(64),
      scheduledAt: '2026-11-16T09:00:00.000Z' });
    expect(result).toMatchObject({ status: 'queued', grantId: grant.grantId });
    expect(test.verify).not.toHaveBeenCalled();
    expect(test.store.db.prepare('SELECT trigger_source AS source FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get(result.occurrenceId)).toEqual({ source: 'plugin-lifecycle' });
    await expect(executor({ trigger: 'interval', businessFingerprint: 'f'.repeat(64),
      scheduledAt: '2026-11-16T10:00:00.000Z' })).resolves.toMatchObject({ status: 'duplicate', occurrenceId: result.occurrenceId });
    expect(test.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each(['schedule', 'lifecycle'])('links equal business state to the %s admission without spending a second patrol', async (source) => {
    const test = setup();
    const grant = await test.previewAndIssue();
    const businessFingerprint = 'a'.repeat(64);
    const schedule = test.tick('scheduled-change');
    const lifecycle = test.service.createLifecycleTickExecutor(() => ({ enabled: true, grantId: grant.grantId,
      updatedAt: 'synthetic-binding' }), (prior) => prior.occurrenceId === schedule.occurrenceId ? businessFingerprint : null);
    const scheduled = () => test.service.acceptVerifiedTick(schedule, { businessFingerprint });
    const started = (fingerprint = businessFingerprint) => lifecycle({ trigger: 'startup', businessFingerprint: fingerprint,
      scheduledAt: '2026-11-16T09:00:00.000Z' });
    const first = await (source === 'schedule' ? scheduled() : started());
    expect(first.status).toBe('queued');
    // Older rows had no separate fingerprint column. Their source-specific proof is still usable.
    test.store.db.prepare('UPDATE workbench_ceo_controlled_occurrences SET business_fingerprint=NULL WHERE occurrence_id=?').run(first.occurrenceId);
    const other = await (source === 'schedule' ? started() : scheduled());
    expect(other).toMatchObject({ status: 'duplicate', sharedOccurrenceId: first.occurrenceId, grantId: grant.grantId });
    expect(test.issued).toHaveBeenCalledTimes(1);
    expect(test.enqueue).toHaveBeenCalledTimes(1);
    expect(test.service.getGrant(grant.grantId).patrols).toBe(1);
    await expect(started('b'.repeat(64))).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-project-busy' });
  });

  it('keeps an unresolved cross-source occurrence as the only claim', async () => {
    const test = setup({ enqueueHandoff: vi.fn(async () => false) });
    const grant = await test.previewAndIssue();
    const businessFingerprint = 'c'.repeat(64);
    const lifecycle = test.service.createLifecycleTickExecutor(() => ({ enabled: true, grantId: grant.grantId, updatedAt: 'known' }));
    const first = await lifecycle({ trigger: 'startup', businessFingerprint, scheduledAt: '2026-11-16T09:00:00.000Z' });
    expect(first.status).toBe('outcome_unknown');
    await expect(test.service.acceptVerifiedTick(test.tick('same-change'), { businessFingerprint }))
      .resolves.toMatchObject({ status: 'outcome_unknown', sharedOccurrenceId: first.occurrenceId });
    expect(test.enqueue).toHaveBeenCalledTimes(1);
    expect(test.service.getGrant(grant.grantId).patrols).toBe(1);
  });

  it('reserves exactly one patrol when both verified sources race on the same change', async () => {
    const test = setup();
    const grant = await test.previewAndIssue();
    const businessFingerprint = 'd'.repeat(64);
    const lifecycle = test.service.createLifecycleTickExecutor(() => ({ enabled: true, grantId: grant.grantId, updatedAt: 'known' }));
    const results = await Promise.all([
      lifecycle({ trigger: 'startup', businessFingerprint, scheduledAt: '2026-11-16T09:00:00.000Z' }),
      test.service.acceptVerifiedTick(test.tick('same-concurrent-change'), { businessFingerprint }),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual(['duplicate', 'queued']);
    expect(results.find(({ status }) => status === 'duplicate').sharedOccurrenceId)
      .toBe(results.find(({ status }) => status === 'queued').occurrenceId);
    expect(test.issued).toHaveBeenCalledTimes(1);
    expect(test.service.getGrant(grant.grantId).patrols).toBe(1);
  });

  it('allows the atomically reserved final lifecycle patrol exactly once', async () => {
    const test = setup();
    const grant = await test.previewAndIssue({ ...baseConfig(), maxPatrols: 1 });
    const executor = test.service.createLifecycleTickExecutor(() => ({ enabled: true,
      grantId: grant.grantId, updatedAt: 'synthetic-final-patrol-revision' }));
    const first = await executor({ trigger: 'startup', businessFingerprint: 'd'.repeat(64),
      scheduledAt: '2026-11-16T09:00:00.000Z' });
    expect(first).toMatchObject({ status: 'queued', grantId: grant.grantId });
    expect(test.service.getGrant(grant.grantId).patrols).toBe(1);
    expect(test.issued).toHaveBeenCalledTimes(1);
    expect(test.store.db.prepare(`SELECT COUNT(*) AS count FROM workbench_ceo_controlled_occurrences
      WHERE grant_id=? AND trigger_source='plugin-lifecycle' AND status='queued' AND native_authorization_id IS NOT NULL`)
      .get(grant.grantId).count).toBe(1);
    expect(test.enqueue).toHaveBeenCalledTimes(1);

    await expect(executor({ trigger: 'interval', businessFingerprint: 'e'.repeat(64),
      scheduledAt: '2026-11-16T10:00:00.000Z' })).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-lifecycle-budget-exhausted' });
    expect(test.service.getGrant(grant.grantId).patrols).toBe(1);
    expect(test.issued).toHaveBeenCalledTimes(1);
    expect(test.enqueue).toHaveBeenCalledTimes(1);
    expect(test.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_controlled_occurrences WHERE grant_id=?')
      .get(grant.grantId).count).toBe(1);
  });

  it('blocks lifecycle admission without a selected grant or when model-request budget is exhausted', async () => {
    const test = setup();
    const missing = test.service.createLifecycleTickExecutor(() => null);
    await expect(missing({ trigger: 'startup', businessFingerprint: 'a'.repeat(64),
      scheduledAt: '2026-11-16T09:00:00.000Z' })).resolves.toMatchObject({ status: 'blocked' });
    const grant = await test.previewAndIssue();
    test.store.db.prepare('UPDATE workbench_ceo_controlled_grants SET model_requests=max_model_requests WHERE grant_id=?').run(grant.grantId);
    const exhausted = test.service.createLifecycleTickExecutor(() => ({ enabled: true, grantId: grant.grantId, updatedAt: 'synthetic-revision' }));
    await expect(exhausted({ trigger: 'startup', businessFingerprint: 'b'.repeat(64),
      scheduledAt: '2026-11-16T09:00:00.000Z' })).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-lifecycle-budget-exhausted' });
    expect(test.enqueue).not.toHaveBeenCalled();
    expect(test.verify).not.toHaveBeenCalled();
  });

  it('rechecks lifecycle configuration after async scope resolution before spending budget or enqueueing', async () => {
    const scopeGate = deferred();
    const scopeStarted = deferred();
    let scopeCalls = 0;
    const test = setup({ resolveFrozenScope: async (input) => {
      scopeCalls += 1;
      if (scopeCalls >= 3) {
        scopeStarted.resolve();
        await scopeGate.promise;
      }
      return { projectName: input.projectName, cardId: input.cardId, agentId: input.agentId,
        ...baseConfig().modelSelection, provider: 'synthetic-provider', model: 'synthetic-model',
        modelSelection: input.modelSelection, dataScope: input.dataScope };
    } });
    const grant = await test.previewAndIssue();
    let binding = { enabled: true, grantId: grant.grantId, updatedAt: 'synthetic-revision' };
    const executor = test.service.createLifecycleTickExecutor(() => binding);
    const operation = executor({ trigger: 'startup', businessFingerprint: 'c'.repeat(64),
      scheduledAt: '2026-11-16T09:00:00.000Z' });
    await scopeStarted.promise;
    binding = null;
    scopeGate.resolve();
    await expect(operation).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-lifecycle-authorization-revoked' });
    expect(test.enqueue).not.toHaveBeenCalled();
    expect(test.service.getGrant(grant.grantId).patrols).toBe(0);
  });

  it('allows one explicit cold-resume claim for a persisted pending tuple without prompt intent', async () => {
    let activeStore;
    const enqueueHandoff = vi.fn(async ({ handoff, ownerResume }) => {
      if (ownerResume) {
        const authorization = activeStore.getNativeTextAuthorization(handoff.id);
        const sessionId = 'synthetic-resumed-session';
        const requestId = 'synthetic-resumed-request';
        activeStore.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=?,
          execution_prompt_intent_at=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=?,
          execution_prompt_intent_authorization_id=? WHERE id=?`)
          .run(sessionId, requestId, new Date().toISOString(), sessionId, requestId, authorization.authorizationId, handoff.id);
      } else activeStore.queueHandoffExecution(handoff.id);
      return true;
    });
    const test = setup({ enqueueHandoff });
    activeStore = test.store;
    const grant = await test.previewAndIssue();
    const result = await test.service.acceptVerifiedTick(test.tick('occurrence-pending-cold-resume'));
    const row = test.store.db.prepare(`SELECT occurrence_id AS occurrenceId,native_authorization_id AS nativeAuthorizationId,status,resume_claimed_at AS resumeClaimedAt
      FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get('occurrence-pending-cold-resume');
    expect(row).toMatchObject({ status: 'queued', resumeClaimedAt: null });
    expect(result.handoff.execution).toMatchObject({ status: 'queued', sessionId: null, requestId: null,
      queue: { state: 'queued' }, promptIntentAt: null });

    const originalStore = test.store;
    originalStore.close();
    stores.splice(stores.indexOf(originalStore), 1);
    const coldStore = new WorkbenchStore(test.stateDir);
    stores.push(coldStore);
    test.store = coldStore;
    activeStore = coldStore;
    const coldService = test.reopenService(coldStore);
    const resumed = await coldService.resumeKnownPendingOccurrence(row.occurrenceId);
    expect(resumed).toMatchObject({ status: 'started', occurrenceId: row.occurrenceId, handoffId: result.handoff.id,
      resumedBy: 'synthetic-owner-principal' });
    expect(test.store.getHandoff(result.handoff.id).execution).toMatchObject({ status: 'starting',
      sessionId: 'synthetic-resumed-session', requestId: 'synthetic-resumed-request' });
    expect(test.store.getNativeTextAuthorization(result.handoff.id)).toMatchObject({ authorizationId: row.nativeAuthorizationId,
      status: 'active', modelRequests: 0 });
    expect(coldService.listOwnerState().grants[0].grantId).toBe(grant.grantId);
    expect(coldService.listOwnerState().occurrences[0]).toMatchObject({ status: 'queued',
      resumeClaimedBy: 'synthetic-owner-principal', resumeClaimedAt: expect.any(String) });
    await expect(coldService.resumeKnownPendingOccurrence(row.occurrenceId)).rejects.toThrow('ceo-controlled-pending-resume-unavailable');
    expect(() => coldService.closeKnownUnstartedOccurrence(row.occurrenceId)).toThrow('ceo-controlled-pending-close-evidence-invalid');
    expect(enqueueHandoff).toHaveBeenCalledTimes(2);
  });

  it('races Owner resume against close using the persisted tuple so exactly one action wins', async () => {
    const enqueueHandoff = vi.fn(async ({ handoff, ownerResume }) => {
      if (ownerResume) {
        const authorization = test.store.getNativeTextAuthorization(handoff.id);
        const sessionId = 'synthetic-resume-race-session';
        const requestId = 'synthetic-resume-race-request';
        test.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=?,
          execution_prompt_intent_at=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=?,
          execution_prompt_intent_authorization_id=? WHERE id=?`)
          .run(sessionId, requestId, new Date().toISOString(), sessionId, requestId, authorization.authorizationId, handoff.id);
      } else test.store.queueHandoffExecution(handoff.id);
      return true;
    });
    const test = setup({ enqueueHandoff });
    await test.previewAndIssue();
    const result = await test.service.acceptVerifiedTick(test.tick('occurrence-resume-close-race'));
    const occurrenceId = 'occurrence-resume-close-race';
    const [resume, close] = await Promise.allSettled([
      test.service.resumeKnownPendingOccurrence(occurrenceId),
      Promise.resolve().then(() => test.service.closeKnownUnstartedOccurrence(occurrenceId)),
    ]);
    expect([resume.status, close.status].filter((status) => status === 'fulfilled')).toHaveLength(1);
    const occurrence = test.store.db.prepare('SELECT status,resume_claimed_at AS resumeClaimedAt FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get(occurrenceId);
    if (close.status === 'fulfilled') {
      expect(occurrence.status).toBe('cancelled');
      expect(test.store.getHandoff(result.handoff.id).execution.status).toBe('cancelled');
      expect(test.store.getNativeTextAuthorization(result.handoff.id).revokedAt).toBeTruthy();
      expect(enqueueHandoff).toHaveBeenCalledTimes(1);
    } else {
      expect(occurrence).toMatchObject({ status: 'queued', resumeClaimedAt: expect.any(String) });
      expect(test.store.getHandoff(result.handoff.id).execution.status).toBe('starting');
      expect(test.store.getNativeTextAuthorization(result.handoff.id).revokedAt).toBeNull();
      expect(enqueueHandoff).toHaveBeenCalledTimes(2);
    }
  });

  it('revalidates mother and Native authorization after awaited scope lookup before claiming resume', async () => {
    const entered = deferred();
    const gate = deferred();
    let holdNextScope = false;
    const resolveFrozenScope = async (input) => {
      if (holdNextScope) { holdNextScope = false; entered.resolve(); await gate.promise; }
      return { projectName: input.projectName, cardId: input.cardId, agentId: input.agentId,
        provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: input.modelSelection,
        dataScope: input.dataScope };
    };
    const test = setup({ resolveFrozenScope });
    const grant = await test.previewAndIssue();
    const first = await test.service.acceptVerifiedTick(test.tick('resume-revoke-race'));
    holdNextScope = true;
    const resumed = test.service.resumeKnownPendingOccurrence(first.occurrenceId);
    await entered.promise;
    test.service.revokeOwnerGrant(grant.grantId);
    gate.resolve();
    await expect(resumed).rejects.toThrow('ceo-controlled-grant-revoked');
    expect(test.store.db.prepare('SELECT resume_claimed_at AS claimedAt,status FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get(first.occurrenceId)).toMatchObject({ claimedAt: null, status: 'queued' });
    expect(test.enqueue).toHaveBeenCalledTimes(1);

  });

  it('lets the Owner close a known unstarted pending task after its Native authorization is revoked', async () => {
    const test = setup();
    await test.previewAndIssue();
    const first = await test.service.acceptVerifiedTick(test.tick('resume-native-close'));
    test.store.revokeNativeTextAuthorization(first.handoff.id, test.store.getNativeTextAuthorization(first.handoff.id).authorizationId);
    expect(test.service.closeKnownUnstartedOccurrence(first.occurrenceId)).toMatchObject({ closed: true });
    expect(test.store.getHandoff(first.handoff.id).execution.status).toBe('cancelled');
    expect(test.store.getNativeTextAuthorization(first.handoff.id).revokedAt).toBeTruthy();
  });

  it('rechecks the persisted parent grant after awaited Native authorization and consumes the reserved parent attempt once', async () => {
    const entered = deferred();
    const gate = deferred();
    const authorizeNativeRequest = vi.fn(async () => { entered.resolve(); return gate.promise; });
    const test = setup({ authorizeNativeRequest });
    const grant = await test.previewAndIssue();
    const started = await test.service.acceptVerifiedTick(test.tick('occurrence-parent-revoke-model-race'));
    const binding = bindPrompt(test.store, started.handoff.id, 'request-parent-revoke-model-race');
    const authorization = test.service.authorizeNativeModelRequest({ ...binding, attemptId: 'parent-revoke-race-attempt',
      provider: 'synthetic-provider', model: 'synthetic-model' });
    await entered.promise;
    test.service.revokeOwnerGrant(grant.grantId);
    gate.resolve({ authorized: true });
    await expect(authorization).resolves.toMatchObject({ authorized: false, covered: true,
      reason: 'ceo-controlled-grant-no-longer-authorizes-dispatch' });
    expect(authorizeNativeRequest).toHaveBeenCalledTimes(1);
    expect(test.service.getGrant(grant.grantId)).toMatchObject({ status: 'revoked', modelRequests: 1 });
    expect(test.store.db.prepare('SELECT status FROM workbench_ceo_controlled_model_claims WHERE attempt_id=?')
      .get('parent-revoke-race-attempt').status).toBe('denied');
  });

  it('rechecks the persisted parent grant after awaited scope validation before allowing task access', async () => {
    const entered = deferred();
    const gate = deferred();
    let holdNextScope = false;
    const resolveFrozenScope = async (input) => {
      if (holdNextScope) { holdNextScope = false; entered.resolve(); await gate.promise; }
      return { projectName: input.projectName, cardId: input.cardId, agentId: input.agentId,
        provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: input.modelSelection,
        dataScope: input.dataScope };
    };
    const test = setup({ resolveFrozenScope });
    const grant = await test.previewAndIssue();
    const started = await test.service.acceptVerifiedTick(test.tick('occurrence-parent-revoke-tool-race'));
    const binding = bindPrompt(test.store, started.handoff.id, 'request-parent-revoke-tool-race');
    holdNextScope = true;
    const access = test.service.authorizeTaskAccess({ handoffId: started.handoff.id, ...binding });
    await entered.promise;
    test.service.revokeOwnerGrant(grant.grantId);
    gate.resolve();
    await expect(access).resolves.toBe(false);
  });

  it('requires Host verification of the exact scheduled tuple and blocks changed project scope', async () => {
    const test = setup({ verifyScheduledOccurrence: async (input) => ({ ...input, verified: false, projectName }) });
    await test.previewAndIssue();
    await expect(test.service.acceptVerifiedTick(test.tick('bad-verification'))).rejects.toThrow('ceo-controlled-occurrence-unverified');
    expect(test.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_controlled_occurrences').get().count).toBe(0);
  });

  it('blocks project/card, route, and fixed archive-scope drift before reserving or issuing a task', async () => {
    const test = setup();
    await test.previewAndIssue();
    test.setRoute({ provider: 'synthetic-provider', model: 'changed-model', modelSelection: baseConfig().modelSelection });
    await expect(test.service.acceptVerifiedTick(test.tick('route-drift'))).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-scope-changed' });
    expect(test.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_controlled_occurrences').get().count).toBe(0);
    expect(test.issued).not.toHaveBeenCalled();
    test.setRoute({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: baseConfig().modelSelection,
      dataScope: { allowArchiveExcerpts: false, archiveBindingId: null, archiveScopeDigest: null } });
    // A new preview cannot silently broaden scope; the current source grant remains frozen.
    test.setRoute({ provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: baseConfig().modelSelection,
      dataScope: { allowArchiveExcerpts: true, archiveBindingId: 'synthetic-archive-binding', archiveScopeDigest: 'b'.repeat(64) } });
    await expect(test.service.acceptVerifiedTick(test.tick('archive-scope-drift'))).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-scope-changed' });
    expect(test.issued).not.toHaveBeenCalled();
  });

  it('keeps unknown enqueue results non-replayable and records the linked attempt for reconciliation', async () => {
    const enqueueHandoff = vi.fn(async () => { throw new Error('synthetic-transport-unknown'); });
    const test = setup({ enqueueHandoff });
    await test.previewAndIssue();
    const input = test.tick('occurrence-unknown');
    const first = await test.service.acceptVerifiedTick(input);
    expect(first).toMatchObject({ status: 'outcome_unknown', handoffId: expect.any(String) });
    const row = test.store.db.prepare('SELECT status,reason,handoff_id AS handoffId FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?').get(input.occurrenceId);
    expect(row).toMatchObject({ status: 'outcome_unknown', reason: 'ceo-controlled-attempt-outcome-unknown', handoffId: first.handoffId });
    await expect(test.service.acceptVerifiedTick(input)).resolves.toMatchObject({ status: 'outcome_unknown' });
    expect(test.issued).toHaveBeenCalledTimes(1);
    expect(enqueueHandoff).toHaveBeenCalledTimes(1);
  });

  it('keeps the linked task unlaunchable when the task Native grant issuer fails', async () => {
    const issueTaskNativeAuthorization = vi.fn(async () => { throw new Error('synthetic-issue-unknown'); });
    const test = setup({ issueTaskNativeAuthorization });
    await test.previewAndIssue();
    const result = await test.service.acceptVerifiedTick(test.tick('occurrence-native-unknown'));
    expect(result).toMatchObject({ status: 'outcome_unknown', handoffId: expect.any(String) });
    expect(test.store.getNativeTextAuthorization(result.handoffId)).toBeNull();
    expect(test.store.db.prepare('SELECT handoff_id AS handoffId,status,native_authorization_id AS authorizationId FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get('occurrence-native-unknown')).toMatchObject({ handoffId: result.handoffId, status: 'outcome_unknown', authorizationId: null });
    expect(test.enqueue).not.toHaveBeenCalled();
    test.store.getNativeModelRequestBinding = () => ({ handoffId: result.handoffId, requestId: 'unlaunched-request' });
    await expect(test.service.authorizeNativeModelRequest({ attemptId: 'unlaunched-attempt', sessionId: 'synthetic-session',
      requestId: 'unlaunched-request', provider: 'synthetic-provider', model: 'synthetic-model' }))
      .resolves.toMatchObject({ authorized: false, reason: 'ceo-controlled-occurrence-inactive' });
    expect(test.native).not.toHaveBeenCalled();
  });

  it('rejects a task Native grant whose archive read scope exceeds the Owner mother grant', async () => {
    let targetStore;
    const issueTaskNativeAuthorization = vi.fn(async ({ handoff, grant, expiresAt, maxModelRequests }) => {
      const preview = targetStore.previewNativeTextAuthorization({ handoffId: handoff.id, provider: grant.provider, model: grant.model });
      return targetStore.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
        provider: grant.provider, model: grant.model, modelSelection: preview.modelSelection,
        expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: true }), expiresAt,
        maxModelRequests, allowArchiveExcerpts: true, archiveBindingId: null, archiveScopeDigest: preview.archiveScopeDigest,
        snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest });
    });
    const test = setup({ issueTaskNativeAuthorization });
    targetStore = test.store;
    await test.previewAndIssue();
    const result = await test.service.acceptVerifiedTick(test.tick('occurrence-overbroad-native'));
    expect(result.status).toBe('outcome_unknown');
    expect(test.store.getNativeTextAuthorization(result.handoffId)).toMatchObject({ allowArchiveExcerpts: true, status: 'active' });
    expect(test.store.db.prepare('SELECT status,native_authorization_id AS authorizationId FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get('occurrence-overbroad-native')).toMatchObject({ status: 'outcome_unknown', authorizationId: null });
    expect(test.enqueue).not.toHaveBeenCalled();
    test.store.getNativeModelRequestBinding = () => ({ handoffId: result.handoffId, requestId: 'overbroad-request' });
    await expect(test.service.authorizeNativeModelRequest({ attemptId: 'overbroad-attempt', sessionId: 'synthetic-session',
      requestId: 'overbroad-request', provider: 'synthetic-provider', model: 'synthetic-model' }))
      .resolves.toMatchObject({ authorized: false, reason: 'ceo-controlled-occurrence-inactive' });
    expect(test.native).not.toHaveBeenCalled();
  });

  it('blocks changed route and cannot let callers release single-flight with invented status', async () => {
    const test = setup();
    const grant = await test.previewAndIssue();
    const first = await test.service.acceptVerifiedTick(test.tick('occurrence-complete'));
    expect(test.service.reconcileOccurrence('occurrence-complete').updated).toBe(false);
    expect(test.service.reconcileOccurrence('occurrence-complete').occurrence.status).toBe('queued');
    expect(test.store.cancelQueuedHandoff(first.handoff.id).execution.status).toBe('cancelled');
    expect(test.service.reconcileOccurrence('occurrence-complete')).toMatchObject({ updated: true, occurrence: { status: 'cancelled' } });
    const revoked = test.service.revokeOwnerGrant(grant.grantId);
    expect(revoked).toMatchObject({ revoked: true, grant: { status: 'revoked', revokedBy: 'synthetic-owner-principal' } });
    expect(test.service.revokeOwnerGrant(grant.grantId).revoked).toBe(false);
    test.setActor(null);
    expect(() => test.service.revokeOwnerGrant(grant.grantId)).toThrow('ceo-controlled-owner-required');
  });

  it('consumes the mother model budget once per model attempt and invokes Native once per accepted attempt', async () => {
    const test = setup();
    const grant = await test.previewAndIssue({ ...baseConfig(), maxModelRequests: 2 });
    const result = await test.service.acceptVerifiedTick(test.tick('occurrence-model'));
    expect(result.status).toBe('queued');
    const binding = bindPrompt(test.store, result.handoff.id, 'synthetic-request');
    const request = { ...binding, provider: 'synthetic-provider', model: 'synthetic-model' };
    await expect(test.service.authorizeNativeModelRequest({ ...request, attemptId: 'synthetic-attempt-1' })).resolves.toMatchObject({ authorized: true });
    await expect(test.service.authorizeNativeModelRequest({ ...request, attemptId: 'synthetic-attempt-2' })).resolves.toMatchObject({ authorized: true });
    expect(test.native).toHaveBeenCalledTimes(2);
    expect(test.service.getGrant(grant.grantId).modelRequests).toBe(2);
    expect(test.store.db.prepare('SELECT native_authorization_id AS authorizationId FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get('occurrence-model').authorizationId).toBe(test.store.getNativeTextAuthorization(result.handoff.id).authorizationId);
    await expect(test.service.authorizeNativeModelRequest({ ...request, attemptId: 'synthetic-attempt-3' }))
      .resolves.toMatchObject({ authorized: false, reason: 'ceo-controlled-budget-model-requests-exhausted' });
    expect(test.native).toHaveBeenCalledTimes(2);
    await expect(test.service.authorizeNativeModelRequest({ ...request, attemptId: 'synthetic-attempt-1' }))
      .resolves.toMatchObject({ authorized: false, reason: 'ceo-controlled-model-attempt-reused' });
  });

  it('claims the Native request before enqueue returns without a launch-state deadlock', async () => {
    let test;
    let gateResult;
    const enqueueHandoff = vi.fn(async ({ handoff }) => {
      const binding = bindPrompt(test.store, handoff.id, 'first-model-request');
      gateResult = await test.service.authorizeNativeModelRequest({ ...binding, attemptId: 'first-model-attempt',
        provider: 'synthetic-provider', model: 'synthetic-model' });
      return true;
    });
    test = setup({ enqueueHandoff });
    await test.previewAndIssue();
    const result = await test.service.acceptVerifiedTick(test.tick('occurrence-before-enqueue-return'));
    expect(result.status).toBe('queued');
    expect(gateResult).toMatchObject({ authorized: true });
    expect(test.native).toHaveBeenCalledTimes(1);
    expect(enqueueHandoff).toHaveBeenCalledTimes(1);
  });

  it('does not reconcile unknown attempts back to running; only verified terminal results release the occurrence', async () => {
    const authorizeNativeRequest = vi.fn(async () => { throw new Error('synthetic-native-authorization-unknown'); });
    const test = setup({ authorizeNativeRequest });
    await test.previewAndIssue({ ...baseConfig(), maxPatrols: 2 });
    const first = await test.service.acceptVerifiedTick(test.tick('occurrence-native-unknown-reconcile'));
    const binding = bindPrompt(test.store, first.handoff.id, 'unknown-native-request');
    await expect(test.service.authorizeNativeModelRequest({ ...binding, attemptId: 'unknown-native-attempt',
      provider: 'synthetic-provider', model: 'synthetic-model' })).resolves.toMatchObject({
      authorized: false, reason: 'native-authorization-outcome-unknown' });
    expect(test.service.reconcileOccurrence(first.occurrenceId)).toMatchObject({
      updated: false, occurrence: { status: 'outcome_unknown' } });
    await expect(test.service.authorizeNativeModelRequest({ ...binding, attemptId: 'second-native-attempt',
      provider: 'synthetic-provider', model: 'synthetic-model' })).resolves.toMatchObject({
      authorized: false, reason: 'ceo-controlled-occurrence-inactive' });
    expect(authorizeNativeRequest).toHaveBeenCalledTimes(1);

    test.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: 'Synthetic terminal result' }), new Date().toISOString(), first.handoff.id);
    expect(test.service.reconcileOccurrence(first.occurrenceId)).toMatchObject({
      updated: true, occurrence: { status: 'completed' } });
    test.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running' WHERE id=?`).run(first.handoff.id);
    expect(test.service.reconcileOccurrence(first.occurrenceId)).toMatchObject({
      updated: false, occurrence: { status: 'completed' } });

    const second = await test.service.acceptVerifiedTick(test.tick('occurrence-cancelled-reconcile'));
    test.store.cancelQueuedHandoff(second.handoff.id);
    test.store.db.prepare(`UPDATE workbench_ceo_controlled_occurrences SET status='outcome_unknown' WHERE occurrence_id=?`)
      .run(second.occurrenceId);
    expect(test.service.reconcileOccurrence(second.occurrenceId)).toMatchObject({
      updated: true, occurrence: { status: 'cancelled' } });
    test.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running' WHERE id=?`).run(second.handoff.id);
    expect(test.service.reconcileOccurrence(second.occurrenceId)).toMatchObject({
      updated: false, occurrence: { status: 'cancelled' } });
  });

  it('blocks the second Native model attempt when the mother grant budget is one', async () => {
    const test = setup();
    await test.previewAndIssue({ ...baseConfig(), maxModelRequests: 1 });
    const result = await test.service.acceptVerifiedTick(test.tick('occurrence-model-cap-one'));
    const binding = bindPrompt(test.store, result.handoff.id, 'same-rpc-request');
    const request = { ...binding, provider: 'synthetic-provider', model: 'synthetic-model' };
    await expect(test.service.authorizeNativeModelRequest({ ...request, attemptId: 'model-call-1' })).resolves.toMatchObject({ authorized: true });
    await expect(test.service.authorizeNativeModelRequest({ ...request, attemptId: 'model-call-2' }))
      .resolves.toMatchObject({ authorized: false, reason: 'ceo-controlled-budget-model-requests-exhausted' });
    expect(test.native).toHaveBeenCalledTimes(1);
  });

  it('reserves only a project-scoped routine dispatch under the verified CEO tuple and budget', async () => {
    const test = setup();
    const grant = await test.previewAndIssue({ ...baseConfig(), maxDispatches: 1 });
    const parent = await test.service.acceptVerifiedTick(test.tick('occurrence-dispatch'));
    const input = { occurrenceId: 'occurrence-dispatch', parentHandoffId: parent.handoff.id, sessionId: 'synthetic-session', requestId: randomUUID() };
    await expect(test.service.dispatchRequiredArchiveMaintenance(input)).resolves.toMatchObject({
      assignmentId: `assignment-${projectName}`, handoffId: `handoff-${projectName}`, projectName });
    expect(test.dispatch).toHaveBeenCalledWith({ projectName, limit: 1 });
    expect(test.store.db.prepare('SELECT grant_id AS grantId,status FROM workbench_ceo_controlled_dispatches WHERE parent_handoff_id=?').get(parent.handoff.id))
      .toMatchObject({ grantId: grant.grantId, status: 'completed' });
    await expect(test.service.dispatchRequiredArchiveMaintenance({ ...input, requestId: randomUUID() }))
      .rejects.toThrow('ceo-controlled-budget-dispatches-exhausted');
  });

  it('never repeats a project routine callback after an unknown dispatch result', async () => {
    const dispatchRequiredArchiveMaintenance = vi.fn(async () => { throw new Error('synthetic-routine-unknown'); });
    const test = setup({ dispatchRequiredArchiveMaintenance });
    await test.previewAndIssue({ ...baseConfig(), maxDispatches: 2 });
    const parent = await test.service.acceptVerifiedTick(test.tick('occurrence-dispatch-unknown'));
    const input = { occurrenceId: 'occurrence-dispatch-unknown', parentHandoffId: parent.handoff.id,
      sessionId: 'synthetic-session', requestId: randomUUID() };
    await expect(test.service.dispatchRequiredArchiveMaintenance(input)).resolves.toMatchObject({ status: 'outcome_unknown' });
    await expect(test.service.dispatchRequiredArchiveMaintenance({ ...input, requestId: randomUUID() })).rejects.toThrow('ceo-controlled-dispatch-outcome-unknown');
    expect(dispatchRequiredArchiveMaintenance).toHaveBeenCalledTimes(1);
  });

  it('allows only one project occurrence at a time and caps patrol occurrences', async () => {
    const test = setup();
    await test.previewAndIssue({ ...baseConfig(), maxPatrols: 2 });
    const outcomes = await Promise.all([
      test.service.acceptVerifiedTick(test.tick('single-flight-a')),
      test.service.acceptVerifiedTick(test.tick('single-flight-b')),
    ]);
    expect(outcomes.filter((item) => item.status === 'queued')).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === 'blocked' && item.reason === 'ceo-controlled-project-busy')).toHaveLength(1);
    const active = outcomes.find((item) => item.status === 'queued');
    test.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: 'Synthetic result' }), new Date().toISOString(), active.handoff.id);
    expect(test.service.reconcileOccurrence(active.occurrenceId)).toMatchObject({ updated: true, occurrence: { status: 'completed' } });
    const later = await test.service.acceptVerifiedTick(test.tick('single-flight-b'));
    expect(later.status).toBe('queued');
    test.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: 'Synthetic result' }), new Date().toISOString(), later.handoff.id);
    expect(test.service.reconcileOccurrence(later.occurrenceId).occurrence.status).toBe('completed');
    await expect(test.service.acceptVerifiedTick(test.tick('single-flight-c')))
      .resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-budget-patrols-exhausted' });
    expect(test.issued).toHaveBeenCalledTimes(2);
  });

  it('keeps an occurrence non-replayable after a process reopen', async () => {
    const test = setup();
    await test.previewAndIssue();
    const input = test.tick('occurrence-reopen');
    const first = await test.service.acceptVerifiedTick(input);
    expect(first.status).toBe('queued');
    const stateDir = test.stateDir;
    const original = test.store;
    original.close();
    stores.splice(stores.indexOf(original), 1);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    const enqueueHandoff = vi.fn(async () => { throw new Error('must-not-run'); });
    const reopened = createCeoControlledPatrolService({ store,
      isOwnerAction: () => ({ authorized: true, actorId: 'synthetic-owner-principal' }),
      verifyScheduledOccurrence: test.verify,
      resolveFrozenScope: async (grant) => ({ projectName: grant.projectName, cardId: grant.cardId, agentId: grant.agentId,
        provider: grant.provider, model: grant.model, modelSelection: grant.modelSelection, dataScope: grant.dataScope }),
      issueTaskNativeAuthorization: async () => { throw new Error('must-not-run'); },
      authorizeNativeRequest: async () => ({ authorized: false }), enqueueHandoff,
      verifyCEORequest: async () => true, dispatchRequiredArchiveMaintenance: async () => ({}) });
    await expect(reopened.acceptVerifiedTick(input)).resolves.toMatchObject({ status: 'duplicate', occurrenceId: input.occurrenceId });
    expect(enqueueHandoff).not.toHaveBeenCalled();
    expect(store.db.prepare('SELECT handoff_id AS handoffId,status FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
      .get(input.occurrenceId)).toMatchObject({ handoffId: first.handoff.id, status: 'queued' });
  });
});
