import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createTaskContinuationService } from '../src/host/task-continuation.mjs';

const directories = [];
const stores = [];
const table = 'workbench_owner_task_continuation_receipts';
const indexName = 'workbench_owner_task_continuation_one_open';
const expectedIndex = `CREATE UNIQUE INDEX ${indexName} ON ${table}(handoff_id)
  WHERE superseded_by_receipt_id IS NULL AND status IN ('approved','launch_claimed','bound','outcome_unknown')`;

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function makeStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'continuation-index-'));
  directories.push(directory);
  const store = new WorkbenchStore(directory);
  stores.push(store);
  return { directory, store };
}

function createService(store) {
  return createTaskContinuationService({
    store,
    sessionController: { async *follow() {}, async page() { return { records: [], hasMore: false }; } },
    agentRegistry: { get: () => null },
    contextGovernance: { get() {}, prepareRotation() {}, readResumePacket() {} },
    isOwnerAction: () => ({ authorized: true, actorId: 'synthetic-owner' }),
    authorizeOwnerContinuation: async () => ({}),
    startOwnerApprovedContinuation: async () => ({}),
  });
}

function indexRow(store) {
  return store.db.prepare("SELECT sql, rootpage FROM sqlite_schema WHERE type='index' AND name=?").get(indexName) ?? null;
}

function schemaRows(store) {
  return store.db.prepare("SELECT type, name, tbl_name, sql, rootpage FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all();
}

function schemaVersion(store) { return store.db.prepare('PRAGMA schema_version').get().schema_version; }

function insertReceipt(store, handoffId, receiptId) {
  store.db.prepare(`INSERT INTO ${table} (
    receipt_id, handoff_id, employee_id, from_session_id, from_request_id, binding_version,
    terminal_seq, terminal_reason, terminal_turn_json, snapshot_cursor, source_evidence_digest,
    checkpoint_version, packet_version, summary_digest, packet_json, owner_actor_id,
    authorization_id, authorization_json, status, created_at, updated_at
  ) VALUES (?, ?, 'agent', 'session', 'request', 1, 1, 'error', '{}', 0, ?, 1, 1, ?, '{}',
    'owner', 'grant', '{}', 'outcome_unknown', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
    .run(receiptId, handoffId, 'a'.repeat(64), 'b'.repeat(64));
}

async function createHandoff(store) {
  const card = store.saveCard({ title: 'Synthetic index fixture', projectName: 'Synthetic' });
  const agent = await store.createAgent({ name: 'Synthetic index agent' });
  return store.createHandoff({ requestId: randomUUID(), goal: 'isolated schema test', cardId: card.id, agentId: agent.id });
}

describe('task continuation startup index migration', () => {
  it('leaves the current schema and data unchanged on a second Store/service startup', async () => {
    const { directory, store } = makeStore();
    await createHandoff(store);
    createService(store);
    const before = {
      schemaVersion: schemaVersion(store),
      schema: schemaRows(store), index: indexRow(store),
      handoffs: store.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count,
    };
    store.close();
    const beforeBytes = fs.readFileSync(path.join(directory, 'dsh-workbench.sqlite3'));

    const reopened = new WorkbenchStore(directory);
    stores.push(reopened);
    createService(reopened);
    expect({
      schemaVersion: schemaVersion(reopened),
      schema: schemaRows(reopened), index: indexRow(reopened),
      handoffs: reopened.db.prepare('SELECT count(*) AS count FROM workbench_handoffs').get().count,
    }).toEqual(before);
    reopened.close();
    expect(fs.readFileSync(path.join(directory, 'dsh-workbench.sqlite3'))).toEqual(beforeBytes);
  });

  it('creates a missing index and upgrades the known older predicate atomically', async () => {
    const { store } = makeStore();
    await createHandoff(store);
    createService(store);
    store.db.exec(`DROP INDEX ${indexName}`);
    expect(indexRow(store)).toBeNull();
    createService(store);
    expect(indexRow(store).sql.replace(/\s+/g, ' ').trim())
      .toBe(expectedIndex.replace(/\s+/g, ' ').trim());

    store.db.exec(`DROP INDEX ${indexName}; CREATE UNIQUE INDEX ${indexName} ON ${table}(handoff_id)
      WHERE status IN ('approved','launch_claimed','bound')`);
    createService(store);
    expect(indexRow(store).sql.replace(/\s+/g, ' ').trim())
      .toBe(expectedIndex.replace(/\s+/g, ' ').trim());

    store.db.exec(`DROP INDEX ${indexName}; CREATE UNIQUE INDEX ${indexName} ON ${table}(handoff_id)
      WHERE status IN ('APPROVED','LAUNCH_CLAIMED','BOUND','OUTCOME_UNKNOWN')`);
    insertReceipt(store, handoffId(store), 'lowercase-outcome-unknown-1');
    createService(store);
    expect(indexRow(store).sql.replace(/\s+/g, ' ').trim())
      .toBe(expectedIndex.replace(/\s+/g, ' ').trim());

    expect(() => insertReceipt(store, handoffId(store), 'lowercase-outcome-unknown-2')).toThrow();
  });

  it('preserves the old index and rows if migration cannot enforce the new uniqueness rule', async () => {
    const { store } = makeStore();
    const handoff = await createHandoff(store);
    createService(store);
    store.db.exec(`DROP INDEX ${indexName}; CREATE UNIQUE INDEX ${indexName} ON ${table}(handoff_id)
      WHERE status IN ('approved','launch_claimed','bound')`);
    const oldSql = indexRow(store).sql;
    insertReceipt(store, handoff.id, 'legacy-unknown-1');
    insertReceipt(store, handoff.id, 'legacy-unknown-2');
    const versionBefore = schemaVersion(store);

    expect(() => createService(store)).toThrow();
    expect(indexRow(store).sql).toBe(oldSql);
    expect(schemaVersion(store)).toBe(versionBefore);
    expect(store.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE handoff_id=?`).get(handoff.id).count).toBe(2);
  });
});

function handoffId(store) { return store.db.prepare('SELECT id FROM workbench_handoffs LIMIT 1').get().id; }
