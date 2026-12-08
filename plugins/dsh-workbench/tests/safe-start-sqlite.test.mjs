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
const operationId = '11111111-1111-4111-8111-111111111111';
const sqlText = (value) => `'${String(value).replaceAll("'", "''")}'`;

function createRotationFixture(root, { pauseReason = `workbench-live-rotation:${operationId}`, parkRequestId = 'request-1',
  allowArchive = 0, allowFileTools = 0, modelRequests = 1, maxModelRequests = 3,
  controlled = false, workflowStage = false, reuse = false, agentSelected = false, nativeSettings = null,
  unrelatedActiveGrant = false, cardId = 'card-1', purpose = 'ordinary', archiveRecovery = false,
  ceoPlanScope = false, ceoStaffingScope = false, targetAttribution = false,
  workflowChild = false, workflowRoot = false } = {}) {
  const database = path.join(root, 'rotation.sqlite');
  const db = new DatabaseSync(database);
  const digest = 'a'.repeat(64);
  const packet = JSON.stringify({ status: 'ready', checkpointVersion: 4, summaryDigest: digest,
    executionBinding: { status: 'running', sessionId: 'session-1', requestId: 'request-1' } });
  db.exec(`
    CREATE TABLE workbench_execution_queue(handoff_id TEXT,state TEXT,pause_reason TEXT,scope_binding_sha256 TEXT);
    CREATE TABLE workbench_handoffs(id TEXT,card_id TEXT,agent_id TEXT,snapshot_json TEXT,execution_status TEXT,execution_result_json TEXT,execution_source_id TEXT,
      execution_session_id TEXT,execution_request_id TEXT,execution_prompt_intent_at TEXT,execution_prompt_intent_authorization_id TEXT,
      execution_prompt_intent_session_id TEXT,execution_prompt_intent_request_id TEXT);
    CREATE TABLE workbench_execution_slot_parks(handoff_id TEXT,status TEXT,session_id TEXT,request_id TEXT,terminal_seq INTEGER,terminal_turn TEXT);
    CREATE TABLE workbench_agent_session_bindings(employee_id TEXT,task_id TEXT,session_id TEXT,binding_version INTEGER);
    CREATE TABLE workbench_agent_session_switch_intents(intent_id TEXT,employee_id TEXT,task_id TEXT,expected_binding_version INTEGER,
      from_session_id TEXT,status TEXT,target_session_id TEXT,target_request_id TEXT,resume_packet_json TEXT);
    CREATE TABLE workbench_context_governance(handoff_id TEXT,version INTEGER);
    CREATE TABLE workbench_native_text_authorizations(authorization_id TEXT,handoff_id TEXT,employee_id TEXT,model_requests INTEGER,
      max_model_requests INTEGER,expires_at INTEGER,revoked_at TEXT,allow_archive_excerpts INTEGER,allow_dsh_file_tools INTEGER,
      target_attribution_scope_digest TEXT,target_attribution_scope_json TEXT);
    CREATE TABLE workbench_ceo_controlled_occurrences(handoff_id TEXT,status TEXT);
    CREATE TABLE workbench_goal_workflow_continuation_tasks(handoff_id TEXT,root_handoff_id TEXT,status TEXT);
    CREATE TABLE workbench_managed_session_execution_choices(handoff_id TEXT,mode TEXT,choice_source TEXT,native_session_settings_json TEXT);
    CREATE TABLE workbench_goal_workflow_change_queue(status TEXT);
    CREATE TABLE workbench_ceo_schedule_occurrences(status TEXT,admission_unknown INTEGER);
    CREATE TABLE workbench_ceo_schedule_binding(slot INTEGER,enabled INTEGER);
    CREATE TABLE workbench_ceo_lifecycle_patrol(slot INTEGER,enabled INTEGER,stopped_at TEXT,last_reason TEXT);
    CREATE TABLE workbench_preview_douyin_accounts(tracking_enabled INTEGER);
    CREATE TABLE workbench_ceo_controlled_grants(revoked_at INTEGER,expires_at INTEGER,model_requests INTEGER,max_model_requests INTEGER);
    CREATE TABLE workbench_goal_workflow_continuations(status TEXT,expires_at INTEGER,dispatches INTEGER,max_dispatches INTEGER,model_requests INTEGER,max_model_requests INTEGER);
    INSERT INTO workbench_execution_queue VALUES ('task-1','claimed',${sqlText(pauseReason)},NULL);
    INSERT INTO workbench_handoffs VALUES ('task-1',${cardId === null ? 'NULL' : sqlText(cardId)},'employee-1',${sqlText(JSON.stringify({
      purpose, ...(archiveRecovery && { archiveRecovery: { id: 'source-task' } }),
      ...(ceoPlanScope && { ceoPlanScope: { planId: 'plan-1' } }),
      ...(ceoStaffingScope && { ceoStaffingScope: { staffingId: 'staffing-1' } }),
    }))},'interrupted',NULL,NULL,'session-1','request-1','now','native-1','session-1','request-1');
    INSERT INTO workbench_execution_slot_parks VALUES ('task-1','parked','session-1',${sqlText(parkRequestId)},7,'turn-7');
    INSERT INTO workbench_agent_session_bindings VALUES ('employee-1','task-1','session-1',2);
    INSERT INTO workbench_agent_session_switch_intents VALUES ('intent-1','employee-1','task-1',2,'session-1','ready',NULL,NULL,${sqlText(packet)});
    INSERT INTO workbench_context_governance VALUES ('task-1',4);
    INSERT INTO workbench_native_text_authorizations VALUES ('native-1','task-1','employee-1',${modelRequests},${maxModelRequests},${Date.now() + 60000},NULL,${allowArchive},${allowFileTools},
      ${targetAttribution ? sqlText('a'.repeat(64)) : 'NULL'},${targetAttribution ? sqlText('{"scope":"target"}') : 'NULL'});
    INSERT INTO workbench_ceo_schedule_binding VALUES (1,0);
    INSERT INTO workbench_ceo_lifecycle_patrol VALUES (1,0,NULL,NULL);
  `);
  if (controlled) db.prepare('INSERT INTO workbench_ceo_controlled_occurrences VALUES (?,?)').run('task-1', 'completed');
  if (workflowStage || workflowChild || workflowRoot) db.prepare('INSERT INTO workbench_goal_workflow_continuation_tasks VALUES (?,?,?)')
    .run(workflowStage || workflowChild ? 'task-1' : null, workflowRoot ? 'task-1' : null, 'completed');
  if (unrelatedActiveGrant) db.prepare('INSERT INTO workbench_native_text_authorizations VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('native-2', 'task-1', 'employee-1', 1, 3, Date.now() + 60000, null, 0, 0, null, null);
  if (reuse || agentSelected || nativeSettings !== null) {
    db.prepare('INSERT INTO workbench_managed_session_execution_choices VALUES (?,?,?,?)')
      .run('task-1', reuse ? 'reuse' : 'new', agentSelected ? 'agent' : 'owner', nativeSettings);
  }
  return { database, db };
}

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

it('allows only the exact parked live-rotation queue row and its own exhausted-on-update Native grant', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-start-rotation-')));
  roots.push(root);
  const { database, db } = createRotationFixture(root);
  try {
    expect(run('inspect', database, '--live-checkpoint', operationId).blockers).toEqual([]);
    expect(run('inspect', database).blockers).toEqual(expect.arrayContaining([
      'workbench_execution_queue', 'workbench_native_text_authorizations',
    ]));
    expect(run('inspect', database, '--live-checkpoint', '22222222-2222-4222-8222-222222222222').blockers)
      .toEqual(expect.arrayContaining(['workbench_execution_queue', 'workbench_native_text_authorizations']));
  } finally { db.close(); }
});

it('allows the ordinary agent-selected new-session choice because it carries no Native file settings', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-start-rotation-agent-choice-')));
  roots.push(root);
  const { database, db } = createRotationFixture(root, { agentSelected: true });
  try {
    expect(run('inspect', database, '--live-checkpoint', operationId).blockers).toEqual([]);
  } finally { db.close(); }
});

it('keeps an unrelated active Native grant as a blocker for the same operation', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-start-rotation-other-grant-')));
  roots.push(root);
  const { database, db } = createRotationFixture(root, { unrelatedActiveGrant: true });
  try {
    const blockers = run('inspect', database, '--live-checkpoint', operationId).blockers;
    expect(blockers).not.toContain('workbench_execution_queue');
    expect(blockers).toContain('workbench_native_text_authorizations');
  } finally { db.close(); }
});

it.each([
  ['mismatched original request', { parkRequestId: 'other-request' }, 'workbench_execution_queue'],
  ['archive excerpt permission', { allowArchive: 1 }, 'workbench_execution_queue'],
  ['file permission', { allowFileTools: 1 }, 'workbench_execution_queue'],
  ['no remaining budget', { modelRequests: 3, maxModelRequests: 3 }, 'workbench_execution_queue'],
  ['missing task card', { cardId: null }, 'workbench_execution_queue'],
  ['query task', { purpose: 'query' }, 'workbench_execution_queue'],
  ['archive recovery task', { archiveRecovery: true }, 'workbench_execution_queue'],
  ['CEO plan scope', { ceoPlanScope: true }, 'workbench_execution_queue'],
  ['CEO staffing scope', { ceoStaffingScope: true }, 'workbench_execution_queue'],
  ['target attribution grant', { targetAttribution: true }, 'workbench_execution_queue'],
  ['CEO-controlled task', { controlled: true }, 'workbench_execution_queue'],
  ['workflow stage', { workflowStage: true }, 'workbench_execution_queue'],
  ['workflow root task', { workflowRoot: true }, 'workbench_execution_queue'],
  ['reused session', { reuse: true }, 'workbench_execution_queue'],
  ['Native session settings', { nativeSettings: '{"files":true}' }, 'workbench_execution_queue'],
])('keeps the live-rotation startup gate closed for %s', (_label, options, expectedBlocker) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-start-rotation-blocked-')));
  roots.push(root);
  const { database, db } = createRotationFixture(root, options);
  try {
    const blockers = run('inspect', database, '--live-checkpoint', operationId).blockers;
    expect(blockers).toContain(expectedBlocker);
    if (options.allowFileTools || options.allowArchive) expect(blockers).toContain('workbench_native_text_authorizations');
  } finally { db.close(); }
});
