import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';

const resources = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const { store, stateDir } of resources.splice(0)) {
    store.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

async function fixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mobile-preview-'));
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  resources.push({ store, stateDir });
  const card = store.saveCard({ title: 'Synthetic card', description: 'PRIVATE card body' });
  const agent = await store.createAgent({ name: 'Synthetic Agent', instructions: 'PRIVATE instructions' });
  const createTask = () => store.createHandoff({ requestId: randomUUID(), goal: 'PRIVATE goal', cardId: card.id, agentId: agent.id });
  return { store, createTask };
}

it('reads only status metadata, tolerates unreadable task bodies, and returns a fixed local preview', async () => {
  const { store, createTask } = await fixture();
  const handoff = createTask();
  const queued = createTask();
  store.db.prepare("UPDATE workbench_handoffs SET created_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(queued.id);
  store.db.prepare(`INSERT INTO workbench_execution_queue(handoff_id,state,requested_at,pause_reason)
    VALUES(?,'queued_paused','2026-11-16T00:00:30.000Z','PRIVATE queue reason')`).run(queued.id);
  store.db.prepare(`UPDATE workbench_handoffs SET snapshot_json='unreadable body',
    execution_status='running',execution_session_id='PRIVATE-session',execution_request_id='PRIVATE-request',
    execution_started_at='2026-11-16T00:00:00.000Z',execution_telemetry_json=? WHERE id=?`).run(JSON.stringify({
    sessionId: 'PRIVATE-session', requestId: 'PRIVATE-request', requestStartedAt: '2026-11-16T00:00:00.000Z',
    tokenUsage: { source: 'openai-compatible-local', inputTokens: 12, outputTokens: 0, totalTokens: 12 },
    nativeModelUsage: { version: 1, source: 'dsh-native-llm-stream', status: 'complete', usage: { inputTokens: 999 } },
  }), handoff.id);
  const prepare = store.db.prepare.bind(store.db);
  const sql = [];
  vi.spyOn(store.db, 'prepare').mockImplementation((query) => { sql.push(query); return prepare(query); });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-16T00:01:00.000Z'));
  const changes = prepare('SELECT total_changes() AS count').get().count;
  const preview = store.getMobileSharingPreview();
  expect(preview).toMatchObject({ mode: 'local-preview-only', coverage: { limit: 100, hasMore: false }, snapshot: {
    asOf: '2026-11-16T00:01:00.000Z', tasks: [{ agentName: 'Synthetic Agent', cardTitle: 'Synthetic card',
      status: 'running', elapsedMilliseconds: 60_000,
      usage: { source: 'openai-compatible-local', inputTokens: 12, outputTokens: 0, totalTokens: 12 } },
      { status: 'queued_paused', elapsedMilliseconds: null }],
  } });
  expect(prepare('SELECT total_changes() AS count').get().count).toBe(changes);
  expect(JSON.stringify(preview)).not.toMatch(/PRIVATE|999|unreadable|snapshot_json/);
  expect(sql.join('\n')).not.toMatch(/\bh\.\*|\bsnapshot_json\b|\bgoal\b|\bdescription\b|\binstructions\b|\bexecution_error\b|\bpause_reason\b/);
  expect(store.db.isTransaction).toBe(false);
  vi.setSystemTime(new Date('2026-11-16T00:02:00.000Z'));
  expect(store.getMobileSharingPreview().snapshot.asOf).toBe('2026-11-16T00:02:00.000Z');
  expect(preview.snapshot.asOf).toBe('2026-11-16T00:01:00.000Z');
});

it('bounds the preview and keeps an older active task ahead of newer completed tasks', async () => {
  const { store, createTask } = await fixture();
  const active = createTask();
  store.db.prepare(`UPDATE workbench_handoffs SET created_at='2020-01-01T00:00:00.000Z',execution_status='running' WHERE id=?`).run(active.id);
  for (let index = 0; index < 100; index++) {
    const task = createTask();
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed' WHERE id=?").run(task.id);
  }
  const preview = store.getMobileSharingPreview();
  expect(preview.coverage).toEqual({ limit: 100, hasMore: true });
  expect(preview.snapshot.tasks).toHaveLength(100);
  expect(preview.snapshot.tasks[0].status).toBe('running');
  expect(preview.snapshot.tasks.slice(1).every((task) => task.status === 'completed')).toBe(true);
});
