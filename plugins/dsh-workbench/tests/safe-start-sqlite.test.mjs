import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../scripts/safe-start-sqlite.py', import.meta.url));
const roots = [];
const run = (...args) => JSON.parse(execFileSync('python', [helper, ...args], { windowsHide: true, encoding: 'utf8' }));

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('creates a consistent distinct SQLite snapshot and rejects startup when the queue contains an unknown outcome', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-start-db-')));
  roots.push(root);
  const database = path.join(root, 'source.sqlite');
  const snapshot = path.join(root, 'backup.sqlite');
  const db = new DatabaseSync(database);
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE workbench_execution_queue(state TEXT);
      CREATE TABLE workbench_handoffs(execution_status TEXT);
      CREATE TABLE workbench_goal_workflow_continuation_tasks(status TEXT);
      CREATE TABLE workbench_goal_workflow_change_queue(status TEXT);
      CREATE TABLE workbench_ceo_controlled_occurrences(status TEXT);
      CREATE TABLE workbench_ceo_schedule_occurrences(status TEXT,admission_unknown INTEGER);
      CREATE TABLE workbench_ceo_schedule_binding(slot INTEGER,enabled INTEGER);
      CREATE TABLE workbench_ceo_lifecycle_patrol(slot INTEGER,enabled INTEGER,stopped_at TEXT,last_reason TEXT);
      CREATE TABLE workbench_preview_douyin_accounts(tracking_enabled INTEGER);
      CREATE TABLE workbench_native_text_authorizations(revoked_at INTEGER,expires_at INTEGER,model_requests INTEGER,max_model_requests INTEGER);
      CREATE TABLE workbench_ceo_controlled_grants(revoked_at INTEGER,expires_at INTEGER,model_requests INTEGER,max_model_requests INTEGER);
      CREATE TABLE workbench_goal_workflow_continuations(status TEXT,expires_at INTEGER,dispatches INTEGER,max_dispatches INTEGER,model_requests INTEGER,max_model_requests INTEGER);
      CREATE TABLE fixture_data(id INTEGER PRIMARY KEY, payload TEXT);
      INSERT INTO workbench_ceo_schedule_binding VALUES (1,0);
      INSERT INTO workbench_ceo_lifecycle_patrol VALUES (1,0,NULL,NULL);
      INSERT INTO workbench_execution_queue VALUES ('queued_paused');
      INSERT INTO fixture_data VALUES (1,'isolated sample');
    `);
    const before = run('inspect', database);
    expect(before.blockers).toEqual([]);
    const saved = run('backup', database, snapshot);
    expect(saved).toEqual({ ...before, backupCreated: true });
    expect(run('inspect', snapshot)).toEqual(before);
    expect(run('inspect', database)).toEqual(before);
    expect(before.ceoStorageTables).toBe(0);
    expect(before.operationsStorageTables).toBe(0);
    db.exec(`CREATE TABLE workbench_operating_projects(id TEXT);
      CREATE INDEX idx_operations_example ON workbench_operating_projects(id);
      INSERT INTO workbench_operating_projects VALUES ('new project');`);
    const operations = run('inspect', database);
    expect(operations.schemaHash).not.toBe(before.schemaHash);
    expect(operations).toMatchObject({ operationsStorageTables: 1, operationsStorageBaselineSchemaHash: before.schemaHash,
      operationsStorageBaselineDataHash: before.dataHash, operationsStorageBaselineLiveDataHash: before.liveUpdateDataHash });
    db.exec('CREATE INDEX idx_forbidden_old_table_mutation ON fixture_data(payload)');
    expect(run('inspect', database).operationsStorageBaselineSchemaHash).not.toBe(before.schemaHash);
    db.exec('DROP INDEX idx_forbidden_old_table_mutation; DROP TABLE workbench_operating_projects');
    db.exec(`CREATE TABLE workbench_ceo_goal_automation(id TEXT);
      CREATE TABLE workbench_ceo_project_workspaces(id TEXT);
      CREATE TABLE workbench_workflow_delivery_snapshots(id TEXT);
      INSERT INTO workbench_ceo_goal_automation VALUES ('post-backup')`);
    const migrated = run('inspect', database);
    expect(migrated.schemaHash).not.toBe(before.schemaHash);
    expect(migrated.dataHash).not.toBe(before.dataHash);
    expect(migrated).toMatchObject({ ceoStorageTables: 3,
      ceoStorageBaselineSchemaHash: before.schemaHash, ceoStorageBaselineDataHash: before.dataHash });
    db.exec("UPDATE workbench_ceo_lifecycle_patrol SET stopped_at='2026-11-22' WHERE slot=1");
    expect(run('inspect', database)).toMatchObject({
      ceoStorageBaselineLiveDataHash: before.liveUpdateDataHash,
    });
    expect(run('inspect', database).ceoStorageBaselineDataHash).not.toBe(before.dataHash);
    db.exec("UPDATE workbench_ceo_lifecycle_patrol SET last_reason='business-relevant change' WHERE slot=1");
    expect(run('inspect', database).ceoStorageBaselineLiveDataHash).not.toBe(before.liveUpdateDataHash);
    db.exec('UPDATE workbench_ceo_lifecycle_patrol SET stopped_at=NULL,last_reason=NULL WHERE slot=1');
    db.exec('CREATE INDEX unexpected_migration_index ON workbench_ceo_goal_automation(id)');
    expect(run('inspect', database).ceoStorageBaselineSchemaHash).not.toBe(before.schemaHash);
    db.exec(`DROP INDEX unexpected_migration_index;
      DROP TABLE workbench_ceo_goal_automation;
      DROP TABLE workbench_ceo_project_workspaces;
      DROP TABLE workbench_workflow_delivery_snapshots;`);
    db.exec("UPDATE workbench_ceo_lifecycle_patrol SET stopped_at='2026-11-22' WHERE slot=1");
    const stopped = run('inspect', database);
    expect(stopped.dataHash).not.toBe(before.dataHash);
    expect(stopped.liveUpdateDataHash).toBe(before.liveUpdateDataHash);
    db.exec("UPDATE workbench_ceo_lifecycle_patrol SET last_reason='changed state' WHERE slot=1");
    expect(run('inspect', database).liveUpdateDataHash).not.toBe(before.liveUpdateDataHash);
    db.exec("INSERT INTO fixture_data VALUES (2,'after backup')");
    expect(run('inspect', database).dataHash).not.toBe(saved.dataHash);
    expect(run('inspect', snapshot)).toEqual(before);

    db.exec("INSERT INTO workbench_goal_workflow_change_queue VALUES ('unknown')");
    const blocked = path.join(root, 'must-not-exist.sqlite');
    expect(run('backup', database, blocked).blockers).toContain('workbench_goal_workflow_change_queue');
    expect(fs.existsSync(blocked)).toBe(false);
    db.exec('DROP TABLE workbench_ceo_lifecycle_patrol');
    expect(run('inspect', database).blockers).toContain('startup-gate-schema-unsupported');
  } finally { db.close(); }
});
