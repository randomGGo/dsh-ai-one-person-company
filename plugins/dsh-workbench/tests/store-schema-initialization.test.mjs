import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { execAtomicSchema } from '../src/host/sqlite-schema-batch.mjs';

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
