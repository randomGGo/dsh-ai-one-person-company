import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { migrateHandoffCardNullable } from '../src/host/handoff-card-null-migration.mjs';

const databases = [];
const temporaryDirectories = [];

function legacyDatabase({ orphanChild = false, databasePath = ':memory:', initialize = true } = {}) {
  const db = new DatabaseSync(databasePath);
  databases.push(db);
  if (!initialize) return db;
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workbench_cards(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE agents(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE workbench_handoffs(
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, goal TEXT NOT NULL,
      card_id TEXT NOT NULL REFERENCES workbench_cards(id), agent_id TEXT NOT NULL REFERENCES agents(id),
      snapshot_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status='pending'), created_at TEXT NOT NULL,
      extension_value TEXT NOT NULL DEFAULT 'default'
    ) STRICT;
    CREATE INDEX idx_handoff_extension_value ON workbench_handoffs(extension_value);
    CREATE TABLE handoff_children(id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE) STRICT;
    CREATE TABLE handoff_audit(handoff_id TEXT NOT NULL, status TEXT NOT NULL) STRICT;
    CREATE TRIGGER workbench_handoff_status_audit AFTER UPDATE OF status ON workbench_handoffs
      BEGIN INSERT INTO handoff_audit(handoff_id,status) VALUES(NEW.id,NEW.status); END;
    INSERT INTO workbench_cards VALUES('card-1');
    INSERT INTO agents VALUES('agent-1');
    INSERT INTO workbench_handoffs VALUES('handoff-1','request-1','合成问题','card-1','agent-1','{}','pending','2026-11-12T00:00:00.000Z','extension-data');
    INSERT INTO handoff_children VALUES('child-1','handoff-1');`);
  if (orphanChild) {
    db.exec('PRAGMA foreign_keys=OFF; INSERT INTO handoff_children VALUES(\'orphan-child\',\'missing-handoff\'); PRAGMA foreign_keys=ON;');
  }
  return db;
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('nullable handoff card migration', () => {
  it('preserves legacy schema and rows across a real SQLite close/reopen without a second-start write', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-card-null-migration-'));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, 'migration.sqlite3');
    let db = legacyDatabase({ databasePath });
    const prior = db.prepare('SELECT * FROM workbench_handoffs').get();
    const originalIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_handoff_extension_value'").get().sql;
    const originalTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='workbench_handoff_status_audit'").get().sql;

    expect(migrateHandoffCardNullable(db)).toBe(true);
    expect(db.prepare("PRAGMA table_info('workbench_handoffs')").all().find((column) => column.name === 'card_id').notnull).toBe(0);
    expect(db.prepare('SELECT * FROM workbench_handoffs').get()).toEqual(prior);
    expect(db.prepare('SELECT * FROM handoff_children').get()).toEqual({ id: 'child-1', handoff_id: 'handoff-1' });
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_handoff_extension_value'").get().sql).toBe(originalIndex);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='workbench_handoff_status_audit'").get().sql).toBe(originalTrigger);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get().foreign_keys).toBe(1);

    db.prepare(`INSERT INTO workbench_handoffs
      (id,request_id,goal,card_id,agent_id,snapshot_json,status,created_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run('handoff-query', 'request-query', '纯问题', null, 'agent-1', '{}', 'pending', '2026-11-12T00:00:01.000Z');
    const afterFirstOpen = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='workbench_handoffs'").get().sql;
    const rowsAfterFirstOpen = db.prepare('SELECT * FROM workbench_handoffs ORDER BY id').all();
    const schemaVersion = db.prepare('PRAGMA schema_version').get().schema_version;
    db.close(); databases.splice(databases.indexOf(db), 1);
    const beforeReopen = fs.readFileSync(databasePath);
    db = legacyDatabase({ databasePath, initialize: false });
    db.exec('PRAGMA foreign_keys=ON');
    expect(migrateHandoffCardNullable(db)).toBe(false);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='workbench_handoffs'").get().sql).toBe(afterFirstOpen);
    expect(db.prepare('SELECT * FROM workbench_handoffs ORDER BY id').all()).toEqual(rowsAfterFirstOpen);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_handoff_extension_value'").get().sql).toBe(originalIndex);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='workbench_handoff_status_audit'").get().sql).toBe(originalTrigger);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA schema_version').get().schema_version).toBe(schemaVersion);
    db.close(); databases.splice(databases.indexOf(db), 1);
    expect(fs.readFileSync(databasePath)).toEqual(beforeReopen);
  });

  it('rolls back the table swap on a foreign-key-check failure and restores connection pragmas', () => {
    const db = legacyDatabase({ orphanChild: true });
    const prior = db.prepare('SELECT * FROM workbench_handoffs').get();
    expect(() => migrateHandoffCardNullable(db)).toThrow('handoff-card-null-migration-foreign-key-check-failed');
    expect(db.prepare("PRAGMA table_info('workbench_handoffs')").all().find((column) => column.name === 'card_id').notnull).toBe(1);
    expect(db.prepare('SELECT * FROM workbench_handoffs').get()).toEqual(prior);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_handoffs__card_nullable'").get()).toBeUndefined();
    expect(db.prepare('PRAGMA foreign_keys').get().foreign_keys).toBe(1);
  });
});
