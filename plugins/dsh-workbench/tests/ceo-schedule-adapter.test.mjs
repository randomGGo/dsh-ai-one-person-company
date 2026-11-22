import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createCeoScheduleAdapter } from '../src/host/ceo-schedule-adapter.mjs';
import { createCeoScheduleIntake } from '../src/host/ceo-schedule-intake.mjs';
import { createRequestSlotPool, installWorkbenchLlmRequestScheduler } from '../src/host/llm-request-scheduler.mjs';
import { createWorkbenchSessionToolGuard, WORKBENCH_SESSION_TOOL_DENIAL } from '../src/host/session-tool-gate.mjs';
import { createCeoManualOperationsService } from '../src/host/ceo-manual-operations.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowTools } from '../src/host/goal-workflow-tools.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const directories = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ceo-schedule-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('CEO schedule adapter', () => {
  it('adds the business-change claim index after migrating a legacy occurrence table', () => {
    const store = openStore();
    store.db.exec(`CREATE TABLE workbench_ceo_schedule_binding (
      slot INTEGER PRIMARY KEY, enabled INTEGER NOT NULL, schedule_id TEXT, intake_session_id TEXT, updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO workbench_ceo_schedule_binding VALUES (1,0,'legacy-schedule','legacy-session','2026-11-11T00:00:00.000Z');
    CREATE TABLE workbench_ceo_schedule_occurrences (
      occurrence_id TEXT PRIMARY KEY, schedule_id TEXT, delivery_message_id TEXT, scheduled_at TEXT NOT NULL,
      status TEXT NOT NULL, patrol_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT`);
    const adapter = createCeoScheduleAdapter({ store, runPatrol: async () => ({ id: 'unused' }) });
    expect(adapter.getState()).toMatchObject({ enabled: false, scheduleId: 'legacy-schedule', intakeSessionId: 'legacy-session',
      selector: null, maxOccurrences: null, updatedAt: '2026-11-11T00:00:00.000Z' });
    expect(store.db.prepare('PRAGMA table_info(workbench_ceo_schedule_occurrences)').all().map((column) => column.name))
      .toContain('business_fingerprint');
    expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='workbench_ceo_schedule_occurrences_one_business_change'")
      .get()).toBeTruthy();
  });

  it('repairs the business-claim index once while preserving both single-flight constraints across restarts', () => {
    const store = openStore();
    const dependencies = { store, runPatrol: vi.fn() };
    createCeoScheduleAdapter(dependencies);
    store.db.exec(`DROP INDEX workbench_ceo_schedule_occurrences_one_business_change;
      CREATE INDEX WORKBENCH_CEO_SCHEDULE_OCCURRENCES_ONE_BUSINESS_CHANGE ON workbench_ceo_schedule_occurrences(scheduled_at);`);
    const add = store.db.prepare(`INSERT INTO workbench_ceo_schedule_occurrences
      (occurrence_id,schedule_id,scheduled_at,status,business_fingerprint,admission_unknown,created_at,updated_at)
      VALUES (?, 'schedule', '2026-11-11T00:00:00.000Z', 'processing', ?, ?, '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`);
    add.run('change', 'original', 0);
    add.run('unknown', null, 1);
    createCeoScheduleAdapter(dependencies);
    const schemaVersion = () => store.db.prepare('PRAGMA schema_version').get().schema_version;
    const beforeRestart = schemaVersion();
    const adapter = createCeoScheduleAdapter(dependencies);
    expect(schemaVersion()).toBe(beforeRestart);
    expect(adapter.getState()).toMatchObject({ enabled: false, pendingOccurrences: 2 });
    expect(() => add.run('duplicate-change', 'different', 0)).toThrow(/UNIQUE constraint failed/);
    expect(() => add.run('duplicate-unknown', null, 1)).toThrow(/UNIQUE constraint failed/);
    expect(add.run('unclaimed', null, 0).changes).toBe(1);
    expect(dependencies.runPatrol).not.toHaveBeenCalled();
  });

  it('keeps the old index and schedule history when duplicate claims prevent its upgrade', () => {
    const store = openStore();
    const dependencies = { store, runPatrol: vi.fn() };
    createCeoScheduleAdapter(dependencies);
    store.db.exec(`DROP INDEX workbench_ceo_schedule_occurrences_one_business_change;
      CREATE INDEX workbench_ceo_schedule_occurrences_one_business_change ON workbench_ceo_schedule_occurrences(scheduled_at);
      INSERT INTO workbench_ceo_schedule_occurrences (occurrence_id,schedule_id,scheduled_at,status,business_fingerprint,created_at,updated_at)
      VALUES ('one','schedule','2026-11-11T00:00:00.000Z','processing','first','2026-11-11T00:00:00.000Z','2026-11-11T00:00:00.000Z'),
        ('two','schedule','2026-11-11T00:00:00.000Z','processing','second','2026-11-11T00:00:00.000Z','2026-11-11T00:00:00.000Z');`);
    const index = () => store.db.prepare(`SELECT sql FROM sqlite_schema
      WHERE type='index' AND name='workbench_ceo_schedule_occurrences_one_business_change'`).get();
    const previous = index();
    expect(() => createCeoScheduleAdapter(dependencies)).toThrow(/UNIQUE constraint failed/);
    expect(index()).toEqual(previous);
    expect(store.db.isTransaction).toBe(false);
    expect(store.db.prepare('SELECT count(*) AS count FROM workbench_ceo_schedule_occurrences').get().count).toBe(2);
    expect(dependencies.runPatrol).not.toHaveBeenCalled();
  });

  it('starts inactive without reading schedules, uses one reducer for manual ticks, and deduplicates verified occurrences', async () => {
    const store = openStore();
    const catalog = vi.fn(async () => [{ id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active',
      lastDelivery: { messageId: 'delivery-1', scheduledAt: '2026-11-11T10:00:00.000Z' } }]);
    const runPatrol = vi.fn(async () => ({ id: 'patrol-1' }));
    const enqueuePatrol = vi.fn(async () => ({ id: 'patrol-1' }));
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog }), runPatrol, enqueuePatrol });
    expect(adapter.getState()).toMatchObject({ enabled: false, configured: false, status: 'inactive' });
    expect(catalog).not.toHaveBeenCalled();
    expect(await adapter.acceptScheduledDelivery({ scheduleId: 'schedule-synthetic', sessionId: 'intake-session', messageId: 'delivery-1', scheduledAt: '2026-11-11T10:00:00.000Z' })).toMatchObject({ status: 'disabled' });
    expect(catalog).not.toHaveBeenCalled();
    expect((await adapter.runManualTick()).id).toBe('patrol-1');
    expect(runPatrol).toHaveBeenCalledTimes(1);
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',intake_session_id='intake-session',max_occurrences=10 WHERE slot=1`).run();
    const tick = { scheduleId: 'schedule-synthetic', sessionId: 'intake-session', messageId: 'delivery-1', scheduledAt: '2026-11-11T10:00:00.000Z' };
    expect(await adapter.acceptScheduledDelivery(tick)).toMatchObject({ status: 'processed', occurrenceId: expect.any(String), patrolId: 'patrol-1' });
    expect(await adapter.acceptScheduledDelivery(tick)).toMatchObject({ status: 'duplicate' });
    expect(runPatrol).toHaveBeenCalledTimes(1);
    expect(enqueuePatrol).toHaveBeenCalledTimes(1);
    expect(adapter.getState()).toMatchObject({ enabled: true, configured: true, pendingOccurrences: 0, processedOccurrences: 1 });
    expect(catalog).toHaveBeenCalledTimes(2);
  });

  it('marks stale deliveries when catalog binding or the latest occurrence no longer matches', async () => {
    const store = openStore();
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog: async () => [] }), runPatrol: async () => ({ id: 'unused' }), enqueuePatrol: async () => ({ id: 'unused' }) });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',intake_session_id='intake-session',max_occurrences=10 WHERE slot=1`).run();
    expect(await adapter.acceptScheduledDelivery({ scheduleId: 'schedule-synthetic', sessionId: 'intake-session', messageId: 'expired', scheduledAt: '2026-11-11T09:00:00.000Z' })).toMatchObject({ status: 'stale' });
  });

  it('claims one in-flight business change across distinct committed delivery IDs', async () => {
    const store = openStore();
    const accepted = createDeferred();
    const release = createDeferred();
    const schedule = { async catalog() { return [{ id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active',
      lastDelivery: [
        { messageId: 'delivery-a', scheduledAt: '2026-11-11T10:00:00.000Z' },
        { messageId: 'delivery-b', scheduledAt: '2026-11-11T10:01:00.000Z' },
      ] }]; } };
    let enqueued = 0;
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => schedule, runPatrol: async () => ({ id: 'unused' }),
      enqueuePatrol: async () => { enqueued += 1; accepted.resolve(); await release.promise; return { id: 'patrol-change' }; },
      getBusinessFingerprint: () => 'b'.repeat(64) });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',
      intake_session_id='intake-session',max_occurrences=10,business_fingerprint=? WHERE slot=1`).run('a'.repeat(64));
    const first = adapter.acceptScheduledMessage('intake-session', 'delivery-a');
    await accepted.promise;
    const second = await adapter.acceptScheduledMessage('intake-session', 'delivery-b');
    expect(second).toMatchObject({ status: 'duplicate', reason: 'business-change-in-progress' });
    expect(enqueued).toBe(1);
    release.resolve();
    await expect(first).resolves.toMatchObject({ status: 'processed', patrolId: 'patrol-change' });
    expect(adapter.getState().businessFingerprint).toBe('b'.repeat(64));
  });

  it('keeps the business-change claim through enqueue settlement and baseline commit', async () => {
    const store = openStore();
    const firstEnqueueStarted = createDeferred();
    const releaseFirstEnqueue = createDeferred();
    const secondInnerCatalog = createDeferred();
    let catalogCalls = 0;
    let enqueueCount = 0;
    const catalogResult = [{ id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active', lastDelivery: [
      { messageId: 'settlement-a', scheduledAt: '2026-11-11T10:00:00.000Z' },
      { messageId: 'settlement-b', scheduledAt: '2026-11-11T10:01:00.000Z' },
    ] }];
    const schedule = { catalog() {
      catalogCalls += 1;
      return catalogCalls === 4 ? secondInnerCatalog.promise : Promise.resolve(catalogResult);
    } };
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => schedule, runPatrol: async () => ({ id: 'unused' }),
      enqueuePatrol: async () => { enqueueCount += 1; firstEnqueueStarted.resolve(); await releaseFirstEnqueue.promise; return { id: 'patrol-settlement' }; },
      getBusinessFingerprint: () => 'b'.repeat(64) });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',
      intake_session_id='intake-session',max_occurrences=10,business_fingerprint=? WHERE slot=1`).run('a'.repeat(64));
    const first = adapter.acceptScheduledMessage('intake-session', 'settlement-a');
    const second = adapter.acceptScheduledMessage('intake-session', 'settlement-b');
    await firstEnqueueStarted.promise;
    expect(catalogCalls).toBe(4);
    releaseFirstEnqueue.resolve();
    secondInnerCatalog.resolve(catalogResult);
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.filter((item) => item.status === 'processed')).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === 'duplicate')).toHaveLength(1);
    expect(enqueueCount).toBe(1);
    expect(adapter.getState().businessFingerprint).toBe('b'.repeat(64));
  });

  it('denies a no-change receipt when authorization validation yields after business state drifts', async () => {
    const store = openStore();
    const entered = createDeferred();
    const release = createDeferred();
    let fingerprint = 'a'.repeat(64);
    const schedule = { async catalog() { return [{ id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active',
      lastDelivery: { messageId: 'delivery-drift', scheduledAt: '2026-11-11T10:00:00.000Z' } }]; } };
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => schedule, runPatrol: async () => ({ id: 'unused' }),
      enqueueControlledPatrol: async () => ({ status: 'queued', handoffId: 'unused' }),
      getBusinessFingerprint: () => fingerprint,
      validateControlledDelivery: async () => { entered.resolve(); await release.promise; return true; } });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',
      intake_session_id='intake-session',max_occurrences=10,controlled_project_name='项目',controlled_grant_id='grant',
      controlled_enabled_at='2026-11-11T09:00:00.000Z',business_fingerprint=? WHERE slot=1`).run(fingerprint);
    const accepting = adapter.acceptScheduledMessage('intake-session', 'delivery-drift');
    await entered.promise;
    fingerprint = 'b'.repeat(64);
    release.resolve();
    await expect(accepting).resolves.toMatchObject({ status: 'blocked',
      reason: 'schedule-state-changed-during-authorization-check' });
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_schedule_occurrences').get().count).toBe(0);
    expect(store.db.prepare('SELECT outcome,reason FROM workbench_ceo_schedule_intake_receipts WHERE delivery_message_id=?')
      .get('delivery-drift')).toMatchObject({ outcome: 'denied', reason: 'schedule-state-changed-during-authorization-check' });
  });

  it('persists distinct scheduled patrol tasks while manual ticks keep their own result shape', async () => {
    const store = openStore();
    const catalog = vi.fn(async () => [
      { id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active', lastDelivery: { messageId: 'd1', scheduledAt: '2026-11-11T10:00:00.000Z' } },
      { id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active', lastDelivery: { messageId: 'd2', scheduledAt: '2026-11-11T10:01:00.000Z' } },
    ]);
    const runPatrol = vi.fn(async () => ({ id: 'manual-patrol' }));
    const enqueuePatrol = vi.fn(async ({ occurrenceId }) => ({ id: `scheduled-${occurrenceId.slice(0, 8)}` }));
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog }), runPatrol, enqueuePatrol });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',intake_session_id='intake-session',max_occurrences=10 WHERE slot=1`).run();
    const first = adapter.acceptScheduledDelivery({ scheduleId: 'schedule-synthetic', sessionId: 'intake-session', messageId: 'd1', scheduledAt: '2026-11-11T10:00:00.000Z' });
    const second = adapter.acceptScheduledDelivery({ scheduleId: 'schedule-synthetic', sessionId: 'intake-session', messageId: 'd2', scheduledAt: '2026-11-11T10:01:00.000Z' });
    const manual = adapter.runManualTick();
    const firstResult = await first;
    const secondResult = await second;
    await expect(manual).resolves.toEqual({ id: 'manual-patrol' });
    expect(firstResult.status).toBe('processed');
    expect(secondResult.status).toBe('processed');
    expect(firstResult.patrolId).not.toBe(secondResult.patrolId);
    expect(enqueuePatrol).toHaveBeenCalledTimes(2);
    expect(runPatrol).toHaveBeenCalledTimes(1);
    expect(adapter.getState()).toMatchObject({ pendingOccurrences: 0, processedOccurrences: 2 });
  });

  it('does not replay an occurrence left processing after restart and rechecks its binding after catalog read', async () => {
    const store = openStore();
    const runPatrol = vi.fn(async () => ({ id: 'must-not-run' }));
    const catalog = async () => [{ id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active', lastDelivery: { messageId: 'unknown', scheduledAt: '2026-11-11T10:00:00.000Z' } }];
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog }), runPatrol, enqueuePatrol: async () => ({ id: 'unused' }) });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',intake_session_id='intake-session',max_occurrences=10 WHERE slot=1`).run();
    const tick = { scheduleId: 'schedule-synthetic', sessionId: 'intake-session', messageId: 'unknown', scheduledAt: '2026-11-11T10:00:00.000Z' };
    const occurrenceId = (await import('node:crypto')).createHash('sha256').update(`${tick.scheduleId}:${tick.messageId}`).digest('hex');
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO workbench_ceo_schedule_occurrences(occurrence_id,schedule_id,delivery_message_id,scheduled_at,status,created_at,updated_at)
      VALUES(?,?,?,?,'processing',?,?)`).run(occurrenceId, tick.scheduleId, tick.messageId, tick.scheduledAt, now, now);
    await expect(adapter.acceptScheduledDelivery(tick)).resolves.toMatchObject({ status: 'processing', occurrenceId });
    expect(runPatrol).not.toHaveBeenCalled();

    const pending = createDeferred();
    const bindingChangeAdapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog: () => pending.promise }), runPatrol, enqueuePatrol: async () => ({ id: 'unused' }) });
    store.db.prepare('DELETE FROM workbench_ceo_schedule_occurrences WHERE occurrence_id=?').run(occurrenceId);
    const accepted = bindingChangeAdapter.acceptScheduledDelivery({ ...tick, messageId: 'binding-change' });
    store.db.prepare("UPDATE workbench_ceo_schedule_binding SET intake_session_id='new-session' WHERE slot=1").run();
    pending.resolve([{ id: tick.scheduleId, sessionId: tick.sessionId, status: 'active', lastDelivery: { messageId: 'binding-change', scheduledAt: tick.scheduledAt } }]);
    await expect(accepted).resolves.toMatchObject({ status: 'stale', reason: 'schedule-binding-changed' });
    expect(runPatrol).not.toHaveBeenCalled();
  });

  it('creates the documented DSH recurring request only from explicit frequency and task-count inputs, then deletes at the cap', async () => {
    const store = openStore();
    let catalog = [];
    const schedule = {
      async create(sessionId, request) {
        const record = { id: 'created-schedule', sessionId, status: 'active', request, lastDelivery: [] };
        catalog = [record];
        return record;
      },
      async catalog() { return catalog; },
      async delete(input) {
        expect(input).toEqual({ id: 'created-schedule', sessionId: 'intake-session' });
        catalog = [];
        return { id: input.id, deleted: true };
      },
    };
    const enqueued = vi.fn(async () => ({ id: 'pending-ceo-task' }));
    let fingerprint = 'a'.repeat(64);
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => schedule, runPatrol: async () => ({ id: 'manual' }), enqueuePatrol: enqueued,
      getBusinessFingerprint: () => fingerprint });
    store.db.prepare("UPDATE workbench_ceo_schedule_binding SET intake_session_id='intake-session' WHERE slot=1").run();
    const configured = await adapter.createSchedule({ sessionId: 'intake-session', selector: { every_seconds: 600 }, maxOccurrences: 1 });
    expect(configured).toMatchObject({ enabled: true, configured: true, scheduleId: 'created-schedule', maxOccurrences: 1,
      selector: { every_seconds: 600 } });
    expect(catalog[0].request).toEqual({ title: 'AI一人公司 CEO 巡查提醒',
      prompt: '仅调用 workbench_receive_ceo_tick，不要分析，也不要启动其他任务。', every_seconds: 600 });
    fingerprint = 'b'.repeat(64);
    catalog[0].lastDelivery = [{ messageId: 'scheduled-delivery', scheduledAt: '2026-11-11T11:00:00.000Z' }];
    await expect(adapter.acceptLatestScheduledDelivery('intake-session')).resolves.toMatchObject({ status: 'processed', patrolId: 'pending-ceo-task' });
    expect(enqueued).toHaveBeenCalledTimes(1);
    expect(catalog).toEqual([]);
    expect(adapter.getState()).toMatchObject({ enabled: false, configured: false, status: 'inactive' });
  });

  it('links each verified tick to a persisted snapshot and pending CEO task readable only from that current task', async () => {
    const store = openStore();
    ensureDefaultOrganization(store);
    const catalog = async () => [{ id: 'schedule-synthetic', sessionId: 'intake-session', status: 'active', lastDelivery: [
      { messageId: 'tick-1', scheduledAt: '2026-11-11T10:00:00.000Z' },
      { messageId: 'tick-2', scheduledAt: '2026-11-11T10:01:00.000Z' },
    ] }];
    const manual = createCeoManualOperationsService(store, { getArchiveMaintenanceQueue: () => ({ ready: true, items: [] }) });
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog }), runPatrol: () => manual.runManualPatrol(),
      enqueuePatrol: () => {
        const snapshot = manual.runManualPatrol();
        return store.getHandoff(snapshot.analysisHandoffId);
      } });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',intake_session_id='intake-session',max_occurrences=10 WHERE slot=1`).run();
    const first = await adapter.acceptScheduledDelivery({ scheduleId: 'schedule-synthetic', sessionId: 'intake-session',
      messageId: 'tick-1', scheduledAt: '2026-11-11T10:00:00.000Z' });
    expect(first).toMatchObject({ status: 'processed', patrolId: expect.any(String) });
    const task = manual.getLatest().analysisHandoffId;
    expect(task).toBeTruthy();
    expect(store.getHandoff(task).execution.status).toBe('pending');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);

    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='ceo-session',execution_request_id='ceo-request' WHERE id=?`).run(task);
    const toolDefinitions = new Map();
    const agent = { id: 'ceo-session', session: { id: 'ceo-session' }, ctx: { tools: {
      modeFor: () => 'native', register(definition) { toolDefinitions.set(definition.name, definition); return () => toolDefinitions.delete(definition.name); },
      get: (name, owner) => owner === agent ? toolDefinitions.get(name) : undefined,
    } } };
    const registry = { get: (id) => id === agent.id ? agent : null };
    const workflow = createGoalWorkflowService(store);
    const tools = createGoalWorkflowTools({ store, goalWorkflow: workflow, agentRegistry: registry,
      defineTool: (definition) => definition, ceoManualOperations: manual,
      resolveAgentContext: ({ action, handoff }) => action === 'goal-workflow-ceo-patrol-read' ? { taskId: handoff.id, handoffId: handoff.id,
        actorId: DEFAULT_CEO_AGENT_ID, role: 'ceo', sessionId: agent.id, requestId: 'ceo-request' } : null });
    const remove = tools.install(agent, task, 'ceo-request');
    const definition = toolDefinitions.get('workbench_manage_goal_workflow');
    const page = JSON.parse((await definition.execute({ operation: 'read-ceo-patrol', offset: 0, limit: 20 },
      { agent, name: definition.name })).result);
    expect(page).toMatchObject({ snapshotId: manual.getLatest().id, fingerprint: expect.any(String), archiveMaintenance: { status: 'available', scannedCount: 0 } });
    await expect(definition.execute({ operation: 'read-ceo-patrol', handoffId: 'other-task' }, { agent, name: definition.name }))
      .rejects.toThrow('ceo-manual-patrol-reader-unavailable');
    remove();

    const second = await adapter.acceptScheduledDelivery({ scheduleId: 'schedule-synthetic', sessionId: 'intake-session',
      messageId: 'tick-2', scheduledAt: '2026-11-11T10:01:00.000Z' });
    expect(second).toMatchObject({ status: 'processed', patrolId: first.patrolId });
    expect(manual.getLatest().analysisHandoffId).toBe(task);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_manual_review_handoffs').get().count).toBe(1);
    expect(store.getHandoff(task).execution.status).toBe('running');
  });

  it('includes active plan acceptance items and bound child blockers in the business fingerprint', () => {
    const store = openStore();
    ensureDefaultOrganization(store);
    const handoff = store.createHandoff({ requestId: '12345678-1234-4123-8123-123456789abc',
      cardId: 'dsh-workbench-default-card-v1-workbench', agentId: DEFAULT_CEO_AGENT_ID, goal: '验证业务计划进入机械指纹' });
    const workflow = createGoalWorkflowService(store);
    const plan = workflow.update({ handoffId: handoff.id, action: 'plan', steps: [{ title: '原动作', acceptance: '原验收范围' }] });
    const child = store.createHandoff({ requestId: '22345678-1234-4123-8123-123456789abc',
      cardId: handoff.cardId, agentId: DEFAULT_CEO_AGENT_ID, goal: '绑定的活动子任务' });
    const unrelated = store.createHandoff({ requestId: '32345678-1234-4123-8123-123456789abc',
      cardId: handoff.cardId, agentId: DEFAULT_CEO_AGENT_ID, goal: '无关任务' });
    const active = { ...plan, steps: [{ ...plan.steps[0], status: 'dispatched', attempt: 1, childHandoffId: child.id,
      acceptanceItems: [{ id: 'criterion-1', criterion: '结构化验收' }] }] };
    store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(active), handoff.id);
    store.db.exec(`CREATE TABLE workbench_context_governance (
      handoff_id TEXT PRIMARY KEY, version INTEGER NOT NULL, checkpoint_json TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT`);
    const checkpoint = { stage: 'execution', blockers: ['等待依赖'], nextStep: '复核依赖', archiveDisposition: null };
    store.db.prepare('INSERT INTO workbench_context_governance (handoff_id,version,checkpoint_json,updated_at) VALUES (?,?,?,?)')
      .run(child.id, 1, JSON.stringify(checkpoint), '2026-11-14T10:00:00.000Z');
    const manual = createCeoManualOperationsService(store, { getArchiveMaintenanceQueue: () => ({ ready: true, items: [] }) });
    const before = manual.getBusinessFingerprint();
    const changedCheckpoint = { ...checkpoint, blockers: ['仍等待依赖'] };
    store.db.prepare('UPDATE workbench_context_governance SET version=2,checkpoint_json=? WHERE handoff_id=?')
      .run(JSON.stringify(changedCheckpoint), child.id);
    const afterChildBlockerChange = manual.getBusinessFingerprint();
    expect(afterChildBlockerChange).not.toBe(before);

    store.db.prepare('INSERT INTO workbench_context_governance (handoff_id,version,checkpoint_json,updated_at) VALUES (?,?,?,?)')
      .run(unrelated.id, 1, JSON.stringify({ stage: 'other', blockers: ['无关阻塞'] }), '2026-11-14T10:00:00.000Z');
    expect(manual.getBusinessFingerprint()).toBe(afterChildBlockerChange);

    const changedPlan = { ...active, steps: [{ ...active.steps[0], acceptanceItems: [{ id: 'criterion-1', criterion: '变更后的结构化验收' }] }] };
    store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(changedPlan), handoff.id);
    expect(manual.getBusinessFingerprint()).not.toBe(afterChildBlockerChange);
  });
});

describe('controlled schedule admission settlement', () => {
  function setupControlledAdapter(store, enqueueControlledPatrol) {
    const deliveries = ['d1', 'd2', 'd3'].map((messageId, index) => ({ messageId,
      scheduledAt: `2026-11-14T10:0${index}:00.000Z` }));
    const schedule = { catalog: async () => [{ id: 'schedule-controlled', sessionId: 'intake-controlled', status: 'active', lastDelivery: deliveries }] };
    const fingerprint = 'a'.repeat(64);
    const persisted = new Map();
    store.getHandoff = (id) => persisted.get(id) ?? null;
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => schedule, runPatrol: async () => ({ id: 'unused' }),
      enqueueControlledPatrol, getBusinessFingerprint: () => fingerprint, validateControlledDelivery: async () => true });
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-controlled',intake_session_id='intake-controlled',
      max_occurrences=10,controlled_project_name='合成项目',controlled_grant_id='grant-controlled',controlled_enabled_at='2026-11-14T00:00:00.000Z'
      WHERE slot=1`).run();
    return { adapter, deliveries, fingerprint, persisted };
  }

  it('does not settle a typed busy result and retries the later delivery only after a real queued handoff', async () => {
    const store = openStore();
    let call = 0;
    const { adapter, deliveries, fingerprint, persisted } = setupControlledAdapter(store, async ({ occurrenceId }) => {
      call += 1;
      if (call === 1) return { status: 'blocked', reason: 'ceo-controlled-project-busy' };
      const handoff = { id: 'persisted-controlled-handoff' };
      persisted.set(handoff.id, handoff);
      return { status: 'queued', occurrenceId, grantId: 'grant-controlled', handoff };
    });
    await expect(adapter.acceptScheduledMessage('intake-controlled', 'd1')).resolves.toMatchObject({ status: 'blocked', reason: 'ceo-controlled-project-busy' });
    expect(adapter.getState().businessFingerprint).toBeNull();
    const firstOccurrence = store.db.prepare("SELECT status,patrol_id AS patrolId FROM workbench_ceo_schedule_occurrences WHERE delivery_message_id='d1'").get();
    expect(firstOccurrence).toEqual({ status: 'failed', patrolId: null });

    await expect(adapter.acceptScheduledMessage('intake-controlled', 'd2')).resolves.toMatchObject({ status: 'queued', patrolId: 'persisted-controlled-handoff' });
    expect(adapter.getState().businessFingerprint).toBe(fingerprint);
    expect(store.db.prepare("SELECT status,patrol_id AS patrolId FROM workbench_ceo_schedule_occurrences WHERE delivery_message_id='d2'").get())
      .toEqual({ status: 'processed', patrolId: 'persisted-controlled-handoff' });
    expect(call).toBe(2);
    expect(deliveries).toHaveLength(3);
    await expect(adapter.acceptScheduledMessage('intake-controlled', 'd3')).resolves.toMatchObject({ status: 'unchanged' });
    expect(adapter.listRecentIntakeReceipts()).toMatchObject([
      { outcome: 'accepted_unchanged', handoffId: 'persisted-controlled-handoff', currentSchedule: 1 },
      { outcome: 'accepted_change', handoffId: 'persisted-controlled-handoff', currentSchedule: 1 },
      { outcome: 'denied', handoffId: null, reason: 'ceo-controlled-project-busy', currentSchedule: 1 },
    ]);
    store.db.prepare('UPDATE workbench_ceo_schedule_binding SET enabled=0,schedule_id=NULL WHERE slot=1').run();
    expect(adapter.listRecentIntakeReceipts()[0]).toMatchObject({ outcome: 'accepted_unchanged', currentSchedule: 0 });
  });

  it('leaves a competing delivery unprocessed and retains the unknown winner claim after enqueue failure', async () => {
    const store = openStore();
    const started = createDeferred();
    let rejectEnqueue;
    const enqueueFailure = new Promise((_, reject) => { rejectEnqueue = reject; });
    const enqueue = vi.fn(() => { started.resolve(); return enqueueFailure; });
    const { adapter, fingerprint } = setupControlledAdapter(store, enqueue);
    const first = adapter.acceptScheduledMessage('intake-controlled', 'd1');
    await started.promise;
    await expect(adapter.acceptScheduledMessage('intake-controlled', 'd2')).resolves.toMatchObject({ status: 'duplicate', reason: 'business-change-in-progress' });
    expect(adapter.getState().businessFingerprint).toBeNull();
    expect(store.db.prepare("SELECT status FROM workbench_ceo_schedule_occurrences WHERE delivery_message_id='d2'").get()).toBeUndefined();
    rejectEnqueue(new Error('synthetic-admission-outcome-unknown'));
    await expect(first).resolves.toMatchObject({ status: 'outcome_unknown' });
    expect(store.db.prepare("SELECT status,patrol_id AS patrolId FROM workbench_ceo_schedule_occurrences WHERE delivery_message_id='d1'").get())
      .toEqual({ status: 'processing', patrolId: null });
    await expect(adapter.acceptScheduledMessage('intake-controlled', 'd3')).resolves.toMatchObject({ status: 'duplicate', reason: 'business-change-in-progress' });
    expect(adapter.getState().businessFingerprint).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(fingerprint).toBe('a'.repeat(64));
  });

  it('reopens the verified shared baseline and links later unchanged deliveries without consuming the schedule budget', async () => {
    const store = openStore();
    const enqueue = vi.fn(async ({ occurrenceId }, { assertAdmissionCurrent }) => {
      assertAdmissionCurrent();
      return { status: 'outcome_unknown', occurrenceId, sharedOccurrenceId: 'existing-lifecycle-patrol',
        grantId: 'grant-controlled', reason: 'ceo-controlled-shared-outcome-unknown' };
    });
    const { adapter, fingerprint, deliveries } = setupControlledAdapter(store, enqueue);
    store.db.prepare("UPDATE workbench_ceo_schedule_binding SET max_occurrences=1 WHERE slot=1").run();
    const received = await adapter.acceptScheduledMessage('intake-controlled', 'd1');
    expect(received).toMatchObject({ status: 'outcome_unknown', sharedOccurrenceId: 'existing-lifecycle-patrol' });
    expect(adapter.listRecentIntakeReceipts()).toMatchObject([{ relatedOccurrenceId: 'existing-lifecycle-patrol', outcome: 'duplicate', handoffId: null }]);
    expect(adapter.getState()).toMatchObject({ enabled: true, pendingOccurrences: 0, businessFingerprint: fingerprint });
    store.close();
    const reopened = new WorkbenchStore(directories.at(-1));
    stores.push(reopened);
    const restored = createCeoScheduleAdapter({ store: reopened, getBusinessFingerprint: () => fingerprint,
      scheduleProvider: () => ({ catalog: async () => [{ id: 'schedule-controlled', sessionId: 'intake-controlled', status: 'active', lastDelivery: deliveries }] }),
      runPatrol: async () => ({ id: 'unused' }), enqueueControlledPatrol: enqueue, validateControlledDelivery: async () => true });
    await expect(restored.acceptScheduledMessage('intake-controlled', 'd1')).resolves.toMatchObject({ status: 'duplicate', occurrenceId: received.occurrenceId });
    await expect(restored.acceptScheduledMessage('intake-controlled', 'd2')).resolves.toMatchObject({ status: 'unchanged', sharedOccurrenceId: 'existing-lifecycle-patrol' });
    expect(restored.listRecentIntakeReceipts()).toMatchObject([{ outcome: 'accepted_unchanged', relatedOccurrenceId: 'existing-lifecycle-patrol' },
      { outcome: 'duplicate', relatedOccurrenceId: 'existing-lifecycle-patrol' }, { outcome: 'duplicate', relatedOccurrenceId: 'existing-lifecycle-patrol' }]);
    expect(restored.getState()).toMatchObject({ enabled: true, pendingOccurrences: 0 });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('retains a verified correlation without overwriting a changed schedule binding', async () => {
    const store = openStore();
    const replacementFingerprint = 'b'.repeat(64);
    const { adapter } = setupControlledAdapter(store, async ({ occurrenceId }, { assertAdmissionCurrent }) => {
      assertAdmissionCurrent();
      store.db.prepare('UPDATE workbench_ceo_schedule_binding SET enabled=0,business_fingerprint=? WHERE slot=1').run(replacementFingerprint);
      return { status: 'duplicate', occurrenceId, sharedOccurrenceId: 'original-plugin-occurrence',
        grantId: 'grant-controlled', reason: 'ceo-controlled-change-already-claimed' };
    });
    await expect(adapter.acceptScheduledMessage('intake-controlled', 'd1')).resolves.toMatchObject({ status: 'duplicate' });
    expect(adapter.listRecentIntakeReceipts()).toMatchObject([{ relatedOccurrenceId: 'original-plugin-occurrence' }]);
    expect(adapter.getState()).toMatchObject({ enabled: false, businessFingerprint: replacementFingerprint, pendingOccurrences: 0 });
  });

  it('keeps unknown legacy null-fingerprint admissions locked instead of replaying them', async () => {
    const store = openStore();
    const enqueue = vi.fn(async () => { throw new Error('ambiguous-side-effect'); });
    const { adapter } = setupControlledAdapter(store, enqueue);
    await expect(adapter.acceptScheduledDelivery({ scheduleId: 'schedule-controlled', sessionId: 'intake-controlled', messageId: 'd1',
      scheduledAt: '2026-11-14T10:00:00.000Z' })).rejects.toThrow('ambiguous-side-effect');
    const first = store.db.prepare("SELECT status,business_fingerprint AS fingerprint FROM workbench_ceo_schedule_occurrences WHERE delivery_message_id='d1'").get();
    expect(first).toEqual({ status: 'processing', fingerprint: null });
    await expect(adapter.acceptScheduledDelivery({ scheduleId: 'schedule-controlled', sessionId: 'intake-controlled', messageId: 'd2',
      scheduledAt: '2026-11-14T10:01:00.000Z' })).resolves.toMatchObject({ status: 'duplicate', reason: 'business-change-in-progress' });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('schedule intake liveness and commit waiting', () => {
  function makeIntake(store, adapter) {
    const listeners = new Map();
    const definitions = new Map();
    const ctx = {
      tools: { modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
        get: (name) => definitions.get(name) },
      on(name, callback) {
        const callbacks = listeners.get(name) ?? new Set(); callbacks.add(callback); listeners.set(name, callbacks);
        return () => callbacks.delete(callback);
      },
      emit(name, payload) { for (const callback of [...(listeners.get(name) ?? [])]) callback(payload); },
    };
    const agent = { id: 'intake-live-session', session: { id: 'intake-live-session' }, ctx };
    const intake = createCeoScheduleIntake({ store, sessionController: { create: async () => ({ sessionId: 'unexpected' }) },
      agentRegistry: { get: (id) => id === agent.id ? agent : null }, defineTool: (definition) => definition,
      cwd: 'synthetic', ceoScheduleAdapter: adapter });
    expect(intake.restore()).toMatchObject({ status: 'ready', sessionId: agent.id });
    const run = (signal) => listeners.get('agent/pre-step').values().next().value({ agent,
      messages: [{ id: 'intake-delivery', source: { kind: 'schedule' } }], signal }, () => ({ kind: 'next' }));
    return { agent, ctx, intake, run };
  }

  function bindIntake(store) {
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='intake-live-schedule',
      intake_session_id='intake-live-session',max_occurrences=10 WHERE slot=1`).run();
  }

  it.each(['abort', 'dispose'])('does not enqueue when the first catalog read resolves after %s', async (change) => {
    const store = openStore();
    const catalogGate = createDeferred();
    const catalogStarted = createDeferred();
    const enqueue = vi.fn(async () => ({ id: 'must-not-enqueue' }));
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog: async () => {
      catalogStarted.resolve(); await catalogGate.promise;
      return [{ id: 'intake-live-schedule', sessionId: 'intake-live-session', status: 'active',
        lastDelivery: { messageId: 'intake-delivery', scheduledAt: '2026-11-14T10:00:00.000Z' } }];
    } }), runPatrol: async () => ({ id: 'unused' }), enqueuePatrol: enqueue, getBusinessFingerprint: () => 'a'.repeat(64) });
    bindIntake(store);
    const harness = makeIntake(store, adapter);
    const controller = new AbortController();
    const operation = harness.run(controller.signal);
    await catalogStarted.promise;
    if (change === 'abort') controller.abort(); else harness.intake.dispose();
    await expect(operation).resolves.toMatchObject({ kind: 'reject' });
    catalogGate.resolve();
    await Promise.resolve(); await Promise.resolve();
    expect(enqueue).not.toHaveBeenCalled();
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_schedule_occurrences').get().count).toBe(0);
    harness.intake.dispose();
  });

  it('continues waiting after unrelated schedule changes and accepts the target only after its delivery becomes visible', async () => {
    const store = openStore();
    let targetCommitted = false;
    let catalogCalls = 0;
    const firstRead = createDeferred();
    const secondRead = createDeferred();
    const enqueued = vi.fn(async () => ({ id: 'accepted-patrol' }));
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog: async () => {
      catalogCalls += 1;
      if (catalogCalls === 1) firstRead.resolve();
      if (catalogCalls === 2) secondRead.resolve();
      const lastDelivery = targetCommitted ? { messageId: 'intake-delivery', scheduledAt: '2026-11-14T10:00:00.000Z' } : [];
      return [{ id: 'intake-live-schedule', sessionId: 'intake-live-session', status: 'active', lastDelivery }];
    } }), runPatrol: async () => ({ id: 'unused' }), enqueuePatrol: enqueued, getBusinessFingerprint: () => 'a'.repeat(64) });
    bindIntake(store);
    const harness = makeIntake(store, adapter);
    const operation = harness.run(new AbortController().signal);
    await firstRead.promise;
    await Promise.resolve();
    harness.ctx.emit('schedule/changed');
    await secondRead.promise;
    await Promise.resolve();
    expect(enqueued).not.toHaveBeenCalled();
    targetCommitted = true;
    harness.ctx.emit('schedule/changed');
    await expect(operation).resolves.toMatchObject({ kind: 'reject' });
    expect(enqueued).toHaveBeenCalledTimes(1);
    expect(adapter.getState().businessFingerprint).toBe('a'.repeat(64));
    harness.intake.dispose();
  });
});

describe('CEO schedule intake receiver', () => {
  it('registers only on its exact native session and receives the catalog delivery without model supplied IDs', async () => {
    const store = openStore();
    let liveAgent;
    const tools = new Map();
    const handlers = new Map();
    const agentRegistry = { get: (id) => id === liveAgent?.id ? liveAgent : undefined, currentInitiator: () => liveAgent };
    const sessionController = { async create({ sessionId }) {
      liveAgent = { id: sessionId, session: { id: sessionId }, ctx: { on(name, handler) {
        const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); return () => list.splice(list.indexOf(handler), 1);
      }, tools: {
        modeFor: () => 'native', register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); },
        get: (name, agent) => agent === liveAgent ? tools.get(name) : undefined,
      } } };
      return { sessionId };
    } };
    const catalog = vi.fn(async () => [{ id: 'schedule-synthetic', sessionId: store.db.prepare('SELECT intake_session_id FROM workbench_ceo_schedule_binding WHERE slot=1').get()?.intake_session_id,
      status: 'active', lastDelivery: { messageId: 'delivery-safe', scheduledAt: '2026-11-11T10:00:00.000Z' } }]);
    const runPatrol = vi.fn(async () => ({ id: 'unused' }));
    const enqueuePatrol = vi.fn(async ({ occurrenceId }) => ({ id: `pending-${occurrenceId.slice(0, 8)}` }));
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog }), runPatrol, enqueuePatrol,
      getBusinessFingerprint: () => 'a'.repeat(64) });
    const intake = createCeoScheduleIntake({ store, sessionController, agentRegistry, defineTool: (definition) => definition,
      cwd: 'synthetic-sessions', ceoScheduleAdapter: adapter });
    const prepared = await intake.prepare();
    expect(prepared.status).toBe('ready');
    expect(intake.isManagedAgent(liveAgent, liveAgent.id)).toBe(true);
    expect(intake.isManagedAgent({ ...liveAgent }, liveAgent.id)).toBe(false);
    store.db.prepare("UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id='schedule-synthetic',max_occurrences=10 WHERE slot=1").run();
    const definition = tools.get('workbench_receive_ceo_tick');
    const receipt = JSON.parse((await definition.execute({ messageId: 'caller-forgery' }, { agent: liveAgent, name: definition.name })).result);
    expect(receipt).toMatchObject({ status: 'processed', patrolId: expect.stringMatching(/^pending-/) });
    expect(enqueuePatrol).toHaveBeenCalledTimes(1);
    expect(runPatrol).not.toHaveBeenCalled();
    expect(catalog).toHaveBeenCalledTimes(3);
    intake.dispose();
    expect(tools.has('workbench_receive_ceo_tick')).toBe(false);
  });

  it('restores the persisted receiver after restart only for its exact Agent and keeps that Session gated', async () => {
    const store = openStore();
    let liveAgent;
    let currentAgent = null;
    const tools = new Map();
    const handlers = new Map();
    const agentRegistry = { get: (id) => id === liveAgent?.id ? liveAgent : undefined, currentInitiator: () => currentAgent };
    const createAgent = (sessionId) => ({ id: sessionId, session: { id: sessionId, header: { id: sessionId } }, ctx: { on(name, handler) {
      const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); return () => list.splice(list.indexOf(handler), 1);
    }, tools: {
      modeFor: () => 'native', register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); },
      get: (name, agent) => agent === liveAgent ? tools.get(name) : undefined,
    } } });
    const controller = { async create({ sessionId }) { liveAgent = createAgent(sessionId); return { sessionId }; } };
    const catalog = vi.fn(async () => []);
    const adapter = createCeoScheduleAdapter({ store, scheduleProvider: () => ({ catalog }), runPatrol: async () => ({ id: 'unused' }),
      getBusinessFingerprint: () => 'a'.repeat(64) });
    const first = createCeoScheduleIntake({ store, sessionController: controller, agentRegistry, defineTool: (definition) => definition,
      cwd: 'synthetic-sessions', ceoScheduleAdapter: adapter });
    const prepared = await first.prepare();
    expect(prepared.status).toBe('ready');
    const sessionId = prepared.sessionId;
    first.dispose();

    liveAgent = null;
    currentAgent = null;
    const restored = createCeoScheduleIntake({ store, sessionController: controller, agentRegistry, defineTool: (definition) => definition,
      cwd: 'synthetic-sessions', ceoScheduleAdapter: adapter });
    expect(restored.restore()).toMatchObject({ status: 'blocked', reason: 'schedule-intake-native-agent-unavailable' });
    expect(restored.getState()).toEqual({ prepared: true, registered: false, sessionId });
    expect(tools.has('workbench_receive_ceo_tick')).toBe(false);

    liveAgent = createAgent(sessionId);
    currentAgent = liveAgent;
    expect(restored.isManagedAgent(liveAgent, sessionId)).toBe(true);
    expect(restored.getState()).toEqual({ prepared: true, registered: true, sessionId });
    const definition = tools.get('workbench_receive_ceo_tick');
    expect(definition).toBeTruthy();
    const gate = createWorkbenchSessionToolGuard(store, () => false, () => false,
      (agent, id) => restored.isManagedAgent(agent, id), (exec) => restored.allows(exec));
    expect(gate({ agent: liveAgent, name: 'ordinary_shell_tool' })).toBe(WORKBENCH_SESSION_TOOL_DENIAL);
    expect(gate({ agent: liveAgent, name: definition.name })).toBeUndefined();

    let onStream;
    let release;
    const pool = createRequestSlotPool(1);
    const scheduler = installWorkbenchLlmRequestScheduler({
      inject(services, callback) { expect(services).toEqual(['llm', 'agents']); release = callback({ agents: agentRegistry }); return { dispose: async () => release?.() }; },
      on(event, callback) { expect(event).toBe('llm/stream'); onStream = callback; return () => { onStream = null; }; },
    }, store, { pool, isAdditionalManagedAgent: (agent, id) => restored.isManagedAgent(agent, id) });
    let streamStarted = false;
    const stream = onStream({}, () => (async function* () { streamStarted = true; yield 'synthetic'; })());
    const iterator = stream[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: 'synthetic', done: false });
    await iterator.return();
    expect(streamStarted).toBe(true);
    expect(scheduler.diagnostics().observations).toHaveLength(1);

    await scheduler.dispose();
    restored.dispose();
    expect(tools.has('workbench_receive_ceo_tick')).toBe(false);
  });
});

function createDeferred() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}
