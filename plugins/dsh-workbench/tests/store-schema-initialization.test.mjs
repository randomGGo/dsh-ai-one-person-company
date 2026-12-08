import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { execAtomicSchema } from '../src/host/sqlite-schema-batch.mjs';
import { createUpdateMaintenance } from '../src/host/update-maintenance.mjs';

it('rolls back base schema creation if an incompatible existing table prevents initialization', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-schema-initialization-'));
  const database = path.join(stateDir, 'dsh-workbench.sqlite3');
  try {
    const existing = new DatabaseSync(database);
    try {
      existing.exec("CREATE TABLE agents (id TEXT PRIMARY KEY) STRICT; INSERT INTO agents VALUES ('legacy-agent');");
    } finally {
      existing.close();
    }

    expect(() => new WorkbenchStore(stateDir)).toThrow(/manager_id/u);

    const reopened = new DatabaseSync(database, { readOnly: true });
    try {
      expect(reopened.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all())
        .toEqual([{ name: 'agents' }]);
      expect(reopened.prepare('SELECT id FROM agents').get()).toEqual({ id: 'legacy-agent' });
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

it('rolls back a product schema batch without discarding its caller transaction', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE prior (value TEXT); BEGIN; INSERT INTO prior VALUES ('retained')");
    expect(() => execAtomicSchema(db, 'CREATE TABLE first (id INTEGER); CREATE INDEX broken ON first(missing)'))
      .toThrow(/no such column: missing/u);
    expect(db.isTransaction).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='first'").get()).toBeUndefined();
    db.exec('COMMIT');
    expect(db.prepare('SELECT value FROM prior').get()).toEqual({ value: 'retained' });
  } finally {
    db.close();
  }
});

it('initializes CEO automation, workspace grants and delivery copies in the same schema transaction', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-ceo-storage-'));
  const database = path.join(stateDir, 'dsh-workbench.sqlite3');
  const tables = ['workbench_ceo_goal_automation', 'workbench_ceo_project_workspaces', 'workbench_workflow_delivery_snapshots'];
  let reopened;
  try {
    const original = new WorkbenchStore(stateDir);
    let card;
    try { card = original.saveCard({ title: 'Existing project' }); }
    finally { original.close(); }
    const prepare = new DatabaseSync(database);
    try {
      for (const table of tables) prepare.exec(`DROP TABLE ${table}`);
      prepare.exec('CREATE INDEX workbench_workflow_delivery_snapshots ON workbench_handoffs(goal)');
    } finally { prepare.close(); }

    expect(() => new WorkbenchStore(stateDir)).toThrow(/already an index named workbench_workflow_delivery_snapshots/u);
    reopened = new DatabaseSync(database);
    const listTables = () => reopened.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name);
    const existingTitle = () => reopened.prepare('SELECT title FROM workbench_cards WHERE id=?').get(card.id)?.title;
    expect(listTables().filter(name => tables.includes(name))).toEqual([]);
    expect(existingTitle()).toBe(card.title);
    reopened.exec('DROP INDEX workbench_workflow_delivery_snapshots');
    new WorkbenchStore(stateDir).close();
    expect(listTables().filter(name => tables.includes(name))).toEqual(tables);
    expect(existingTitle()).toBe(card.title);
    expect(reopened.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally {
    reopened?.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

it('defers the additive CEO schema until the live coordinator releases maintenance and retries atomically', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-held-ceo-storage-'));
  const tables = ['workbench_ceo_goal_automation', 'workbench_ceo_project_workspaces', 'workbench_workflow_delivery_snapshots'];
  const operationId = 'update-operation';
  let hold = operationId;
  let store;
  try {
    store = new WorkbenchStore(stateDir, { deferCeoStorage: true });
    const card = store.saveCard({ title: 'Existing project' });
    const existingTables = () => store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all().map(row => row.name).filter(name => tables.includes(name));
    const maintenance = createUpdateMaintenance({
      initialOperationId: operationId,
      readPersistentOperation: () => hold,
      prepareToResume: () => store.initializeCeoStorage(),
    });
    expect(existingTables()).toEqual([]);
    expect(() => maintenance.end(operationId)).toThrow(/held-by-coordinator/u);
    expect(existingTables()).toEqual([]);

    hold = null;
    store.db.exec('CREATE INDEX workbench_workflow_delivery_snapshots ON workbench_handoffs(goal)');
    expect(() => maintenance.end(operationId)).toThrow(/already an index/u);
    expect(maintenance.isActive()).toBe(true);
    expect(existingTables()).toEqual([]);

    store.db.exec('DROP INDEX workbench_workflow_delivery_snapshots');
    expect(maintenance.end(operationId)).toBe(true);
    expect(maintenance.end(operationId)).toBe(false);
    expect(existingTables()).toEqual(tables);
    expect(store.db.prepare('SELECT title FROM workbench_cards WHERE id=?').get(card.id)).toEqual({ title: card.title });
    expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    store?.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
