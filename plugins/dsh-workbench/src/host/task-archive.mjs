import { execAtomicSchema } from './sqlite-schema-batch.mjs';

const TABLE = 'workbench_task_archive';

export function initializeTaskArchive(db) {
  execAtomicSchema(db, [
    'CREATE TABLE IF NOT EXISTS ' + TABLE + ' (',
    "kind TEXT NOT NULL CHECK (kind IN ('target','handoff')),",
    'task_id TEXT NOT NULL,',
    "root_kind TEXT NOT NULL CHECK (root_kind IN ('target','handoff')),",
    'root_id TEXT NOT NULL,',
    "disposition TEXT NOT NULL CHECK (disposition IN ('archived','deleted')),",
    'changed_at TEXT NOT NULL, PRIMARY KEY(kind,task_id)) STRICT;',
    'CREATE INDEX IF NOT EXISTS idx_workbench_task_archive_root ON ' + TABLE + '(root_kind,root_id);',
  ].join('\n'));
}

const targetLinks = [
  ['workbench_unassigned_target_handoffs', 'handoff_id'],
  ['workbench_unassigned_target_attribution_handoffs', 'handoff_id'],
  ['workbench_ceo_goal_plans', 'handoff_id'],
  ['workbench_ceo_goal_plans', 'previous_handoff_id'],
  ['workbench_ceo_goal_automation', 'staff_handoff_id'],
];
const workflowLinks = [
  ['workbench_goal_workflow_reviews', 'review_handoff_id'],
  ['workbench_goal_workflow_collections', 'task_handoff_id'],
  ['workbench_goal_workflow_continuation_tasks', 'handoff_id'],
];

function hasTable(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
}

export function taskArchiveAvailable(db) {
  return hasTable(db, TABLE);
}

export function taskArchiveFilter(db, kind, idExpression) {
  return taskArchiveAvailable(db)
    ? 'NOT EXISTS (SELECT 1 FROM ' + TABLE + " hidden WHERE hidden.kind='" + kind + "' AND hidden.task_id=" + idExpression + ')'
    : '1=1';
}

export function taskIsHidden(db, kind, id) {
  return taskArchiveAvailable(db) && Boolean(db.prepare('SELECT 1 FROM ' + TABLE + ' WHERE kind=? AND task_id=?').get(kind, id ?? null));
}

function workflowChildren(db, rootId) {
  if (!hasTable(db, 'workbench_goal_workflows')) return [];
  const row = db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(rootId);
  if (!row) return [];
  const workflow = JSON.parse(row.workflow_json);
  return workflow.steps.flatMap(step => [step.childHandoffId, ...(step.attempts ?? []).map(attempt => attempt.childHandoffId)]).filter(Boolean);
}

function workflowRoot(db, id) {
  for (const [table, column] of workflowLinks) {
    if (!hasTable(db, table)) continue;
    const row = db.prepare('SELECT root_handoff_id AS id FROM ' + table + ' WHERE ' + column + '=?').get(id);
    if (row) return row.id;
  }
  if (!hasTable(db, 'workbench_goal_workflows')) return id;
  const rows = db.prepare('SELECT handoff_id AS id FROM workbench_goal_workflows WHERE instr(workflow_json, ?) > 0').all(JSON.stringify(id));
  return rows.find(root => root.id !== id && workflowChildren(db, root.id).includes(id))?.id ?? id;
}

function taskGroup(db, kind, id) {
  const existing = kind === 'target'
    ? db.prepare('SELECT 1 FROM workbench_unassigned_targets WHERE id=?').get(id)
    : db.prepare('SELECT 1 FROM workbench_handoffs WHERE id=?').get(id);
  if (!existing) throw new Error('task-lifecycle-missing');
  const handoffs = new Set();
  if (kind === 'handoff') {
    const source = db.prepare('SELECT source_handoff_id AS id FROM workbench_os_action_proposals WHERE child_handoff_id=?');
    const visited = new Set();
    while (!visited.has(id)) {
      visited.add(id);
      const parent = source.get(id)?.id ?? workflowRoot(db, id);
      if (parent === id) break;
      id = parent;
    }
    const thread = db.prepare('SELECT t.root_handoff_id AS id FROM workbench_query_turns u JOIN workbench_query_threads t ON t.thread_id=u.thread_id WHERE u.handoff_id=?').get(id);
    id = thread?.id ?? id;
    for (const [table, column] of targetLinks) {
      if (!hasTable(db, table)) continue;
      const target = db.prepare('SELECT target_id FROM ' + table + ' WHERE ' + column + '=?').get(id);
      if (target) { kind = 'target'; id = target.target_id; break; }
    }
  }
  if (kind === 'target') {
    for (const [table, column] of targetLinks) {
      if (!hasTable(db, table)) continue;
      for (const row of db.prepare('SELECT ' + column + ' AS id FROM ' + table + ' WHERE target_id=?').all(id)) {
        if (row.id) handoffs.add(row.id);
      }
    }
  } else handoffs.add(id);

  for (const rootId of handoffs) {
    for (const child of workflowChildren(db, rootId)) handoffs.add(child);
    for (const child of db.prepare('SELECT child_handoff_id AS id FROM workbench_os_action_proposals WHERE source_handoff_id=?').all(rootId)) {
      if (child.id) handoffs.add(child.id);
    }
    for (const [table, column] of workflowLinks) {
      if (!hasTable(db, table)) continue;
      for (const child of db.prepare('SELECT ' + column + ' AS id FROM ' + table + ' WHERE root_handoff_id=?').all(rootId)) {
        if (child.id) handoffs.add(child.id);
      }
    }
    for (const child of db.prepare('SELECT u.handoff_id AS id FROM workbench_query_turns u JOIN workbench_query_threads t ON t.thread_id=u.thread_id WHERE t.root_handoff_id=?').all(rootId)) {
      handoffs.add(child.id);
    }
  }
  return { kind, id, handoffs: [...handoffs] };
}

function taskGroupBusy(db, ids) {
  const members = JSON.stringify(ids);
  const execution = db.prepare([
    'SELECT 1 FROM workbench_handoffs h LEFT JOIN workbench_execution_queue q ON q.handoff_id=h.id',
    'WHERE h.id IN (SELECT value FROM json_each(?))',
    "AND (h.execution_status IN ('starting','running','interrupted') OR q.state IN ('queued','queued_paused','claimed')) LIMIT 1",
  ].join(' ')).get(members);
  if (execution) return true;
  if (hasTable(db, 'workbench_agent_subagent_runs') && db.prepare("SELECT 1 FROM workbench_agent_subagent_runs WHERE task_id IN (SELECT value FROM json_each(?)) AND status NOT IN ('completed','failed','canceled') LIMIT 1").get(members)) return true;
  if (hasTable(db, 'workbench_owner_task_continuation_receipts') && db.prepare("SELECT 1 FROM workbench_owner_task_continuation_receipts WHERE handoff_id IN (SELECT value FROM json_each(?)) AND status IN ('launch_claimed','bound','outcome_unknown') LIMIT 1").get(members)) return true;
  if (hasTable(db, 'workbench_goal_workflow_change_queue') && db.prepare("SELECT 1 FROM workbench_goal_workflow_change_queue WHERE root_handoff_id IN (SELECT value FROM json_each(?)) AND status IN ('queued','processing') LIMIT 1").get(members)) return true;
  return hasTable(db, 'workbench_goal_workflow_continuation_tasks')
    && Boolean(db.prepare("SELECT 1 FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id IN (SELECT value FROM json_each(?)) AND status IN ('launch_claimed','queued','running') LIMIT 1").get(members));
}

export function changeTaskArchive(store, { kind, id, action }) {
  const { db } = store;
  return store.transaction(() => {
    const previous = db.prepare('SELECT * FROM ' + TABLE + ' WHERE kind=? AND task_id=?').get(kind, id);
    if (previous?.disposition === 'deleted') {
      if (action === 'delete') return { status: 'deleted' };
      throw new Error('task-lifecycle-deleted');
    }
    if (action === 'restore') {
      if (previous) db.prepare('DELETE FROM ' + TABLE + ' WHERE root_kind=? AND root_id=? AND disposition=?').run(previous.root_kind, previous.root_id, 'archived');
      else taskGroup(db, kind, id);
      return { status: 'restored' };
    }
    if (previous && action === 'archive') return { status: 'archived' };
    const disposition = action === 'archive' ? 'archived' : 'deleted';
    const changedAt = new Date().toISOString();
    if (previous) {
      db.prepare('UPDATE ' + TABLE + ' SET disposition=?,changed_at=? WHERE root_kind=? AND root_id=?').run(disposition, changedAt, previous.root_kind, previous.root_id);
    } else {
      const group = taskGroup(db, kind, id);
      if (taskGroupBusy(db, group.handoffs)) throw new Error('task-lifecycle-busy');
      const insert = db.prepare('INSERT INTO ' + TABLE + ' (kind,task_id,root_kind,root_id,disposition,changed_at) VALUES (?,?,?,?,?,?)');
      if (group.kind === 'target') insert.run('target', group.id, group.kind, group.id, disposition, changedAt);
      for (const handoffId of group.handoffs) insert.run('handoff', handoffId, group.kind, group.id, disposition, changedAt);
    }
    return { status: disposition };
  });
}

export function listArchivedTasks(db) {
  return db.prepare([
    'SELECT a.kind,a.task_id AS id,a.changed_at AS archivedAt,COALESCE(t.goal,h.goal) AS goal,COALESCE(t.created_at,h.created_at) AS createdAt FROM ' + TABLE + ' a',
    "LEFT JOIN workbench_unassigned_targets t ON a.kind='target' AND t.id=a.task_id",
    "LEFT JOIN workbench_handoffs h ON a.kind='handoff' AND h.id=a.task_id",
    "WHERE a.disposition='archived' AND a.kind=a.root_kind AND a.task_id=a.root_id ORDER BY a.changed_at DESC,a.task_id",
  ].join(' ')).all();
}

export function readArchivedTask(store, { kind, id }) {
  const { db } = store;
  if (!taskArchiveAvailable(db)) throw new Error('task-lifecycle-unavailable');
  const root = listArchivedTasks(db).find(task => task.kind === kind && task.id === id);
  if (!root) throw new Error('task-lifecycle-missing');
  const rows = db.prepare("SELECT h.id,h.goal,h.created_at AS createdAt,h.execution_status AS status FROM " + TABLE + " a JOIN workbench_handoffs h ON h.id=a.task_id WHERE a.root_kind=? AND a.root_id=? AND a.kind='handoff' ORDER BY h.created_at,h.id").all(kind, id);
  return { ...root, handoffs: rows.map(row => {
    try {
      const task = store.getHandoff(row.id, { includeHidden: true });
      return { ...row, agent: task?.snapshot?.agent?.name ?? null, summary: task?.execution?.result?.summary ?? null };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { ...row, unreadable: true };
    }
  }) };
}
