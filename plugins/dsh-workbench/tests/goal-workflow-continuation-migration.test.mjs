import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';

const directories = [];
const stores = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-workflow-migration-'));
  directories.push(directory);
  const store = new WorkbenchStore(directory);
  stores.push(store);
  ensureDefaultOrganization(store);
  const workflow = createGoalWorkflowService(store);
  createGoalWorkflowContinuation({ store, workflow,
    resolveRoute: async () => null, issueNativeAuthorization: async () => null, startHandoff: async () => null });
  const card = store.saveCard({ title: 'migration fixture' });
  const agentId = store.listAgents().find((agent) => agent.status === 'enabled').id;
  const root = store.createHandoff({ requestId: randomUUID(), goal: 'migration root', cardId: card.id, agentId });
  const task = store.createHandoff({ requestId: randomUUID(), goal: 'migration task', cardId: card.id, agentId });
  const grantId = randomUUID();
  store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
    (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,created_at,updated_at)
    VALUES(?,?,?,?,?,4,1,8,2,'paused','2026-11-14T00:00:00.000Z','2026-11-14T00:00:00.000Z')`)
    .run(grantId, root.id, 'a'.repeat(64), '{}', Date.now() + 60_000);
  return { store, workflow, root, task, grantId };
}

function createLegacyTaskTable(store, withAppendedSessionId) {
  store.db.exec(`DROP INDEX workbench_goal_workflow_continuation_tasks_root;
    DROP TABLE workbench_goal_workflow_continuation_tasks;
    CREATE TABLE workbench_goal_workflow_continuation_tasks (
      request_id TEXT PRIMARY KEY,
      handoff_id TEXT UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
      root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL REFERENCES workbench_goal_workflow_continuations(grant_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('executor','reviewer')),
      agent_id TEXT NOT NULL, authorization_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('launch_claimed','queued','running','completed','unknown','cancelled')),
      UNIQUE(root_handoff_id,step_id,attempt,role)) STRICT;`);
  if (withAppendedSessionId) store.db.exec('ALTER TABLE workbench_goal_workflow_continuation_tasks ADD COLUMN session_id TEXT');
  store.db.exec('CREATE INDEX workbench_goal_workflow_continuation_tasks_root ON workbench_goal_workflow_continuation_tasks(root_handoff_id,status)');
}

function insertLegacyTask(f, sessionId, withAppendedSessionId) {
  const columns = ['request_id','handoff_id','root_handoff_id','grant_id','step_id','attempt','role','agent_id','authorization_id','status'];
  const values = ['stable-task-request', f.task.id, f.root.id, f.grantId, 'step-legacy', 2, 'executor', 'agent-legacy', 'auth-legacy', 'completed'];
  if (withAppendedSessionId) { columns.push('session_id'); values.push(sessionId); }
  f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
    .run(...values);
}

function create480cfTaskTableWithActivation(store) {
  store.db.exec(`DROP INDEX workbench_goal_workflow_continuation_tasks_root;
    DROP TABLE workbench_goal_workflow_continuation_tasks;
    CREATE TABLE workbench_goal_workflow_continuation_tasks (
      request_id TEXT PRIMARY KEY,
      handoff_id TEXT UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
      root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL REFERENCES workbench_goal_workflow_continuations(grant_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('executor','reviewer')),
      agent_id TEXT NOT NULL, pending_only INTEGER NOT NULL DEFAULT 0 CHECK(pending_only IN (0,1)), activation_claim_id TEXT,
      activation_state TEXT, authorization_id TEXT, session_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('launch_claimed','queued','running','completed','unknown','cancelled')),
      UNIQUE(root_handoff_id,step_id,attempt,role)) STRICT;
    CREATE INDEX workbench_goal_workflow_continuation_tasks_root ON workbench_goal_workflow_continuation_tasks(root_handoff_id,status);`);
}

function migrate(f) {
  return createGoalWorkflowContinuation({ store: f.store, workflow: f.workflow,
    resolveRoute: async () => null, issueNativeAuthorization: async () => null, startHandoff: async () => null });
}

describe('goal workflow continuation task schema migration', () => {
  it.each([{ withAppendedSessionId: false, sessionId: null },
    { withAppendedSessionId: true, sessionId: 'session-legacy-layout' }])(
  'preserves task values and recreates the root index for the 5b legacy column layout ($withAppendedSessionId)', ({ withAppendedSessionId, sessionId }) => {
    const f = fixture();
    createLegacyTaskTable(f.store, withAppendedSessionId);
    insertLegacyTask(f, sessionId, withAppendedSessionId);
    migrate(f);
    expect(f.store.db.prepare(`SELECT request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,role,agent_id,authorization_id,session_id,status
      FROM workbench_goal_workflow_continuation_tasks WHERE request_id='stable-task-request'`).get())
      .toEqual({ request_id: 'stable-task-request', handoff_id: f.task.id, root_handoff_id: f.root.id, grant_id: f.grantId,
        step_id: 'step-legacy', attempt: 2, role: 'executor', agent_id: 'agent-legacy', authorization_id: 'auth-legacy',
        session_id: sessionId, status: 'completed' });
    expect(f.store.db.prepare('PRAGMA index_list(workbench_goal_workflow_continuation_tasks)').all()
      .map((index) => index.name)).toContain('workbench_goal_workflow_continuation_tasks_root');
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks_old'").get()).toBeUndefined();
  });

  it('rolls back the rename, copy, and index changes when legacy references prevent dropping the old table', () => {
    const f = fixture();
    createLegacyTaskTable(f.store, true);
    insertLegacyTask(f, 'session-legacy-layout', true);
    f.store.db.exec(`CREATE TABLE workbench_test_legacy_task_reference (
      request_id TEXT REFERENCES workbench_goal_workflow_continuation_tasks(request_id)) STRICT;
      INSERT INTO workbench_test_legacy_task_reference VALUES('stable-task-request');`);
    expect(() => migrate(f)).toThrow();
    const task = f.store.db.prepare('SELECT request_id,session_id,status FROM workbench_goal_workflow_continuation_tasks').get();
    expect(task).toEqual({ request_id: 'stable-task-request', session_id: 'session-legacy-layout', status: 'completed' });
    expect(f.store.db.prepare('PRAGMA index_list(workbench_goal_workflow_continuation_tasks)').all()
      .map((index) => index.name)).toContain('workbench_goal_workflow_continuation_tasks_root');
    expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_continuation_tasks_old'").get()).toBeUndefined();
  });

  it('preserves 480cf pending activation claim metadata across the failed-status table rebuild', () => {
    const f = fixture();
    create480cfTaskTableWithActivation(f.store);
    f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
      (request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,role,agent_id,pending_only,activation_claim_id,activation_state,authorization_id,session_id,status)
      VALUES('activation-task',?,?,?,'step-discovery',3,'executor','discovery-agent',1,'claim-preserve-me','started','auth-preserve-me','session-preserve-me','queued')`)
      .run(f.task.id, f.root.id, f.grantId);
    migrate(f);
    expect(f.store.db.prepare(`SELECT request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,role,agent_id,pending_only,
      activation_claim_id,activation_state,authorization_id,session_id,status
      FROM workbench_goal_workflow_continuation_tasks WHERE request_id='activation-task'`).get())
      .toEqual({ request_id: 'activation-task', handoff_id: f.task.id, root_handoff_id: f.root.id, grant_id: f.grantId,
        step_id: 'step-discovery', attempt: 3, role: 'executor', agent_id: 'discovery-agent', pending_only: 1,
        activation_claim_id: 'claim-preserve-me', activation_state: 'started', authorization_id: 'auth-preserve-me',
        session_id: 'session-preserve-me', status: 'queued' });
  });
});
