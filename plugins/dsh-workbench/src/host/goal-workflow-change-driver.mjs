import { createHash, randomUUID } from 'node:crypto';
import { taskIsHidden } from './task-archive.mjs';
import { execAtomicSchema } from './sqlite-schema-batch.mjs';

const HARD_ROOT_CHANGE_LIMIT = 100;
const hexDigest = /^[a-f0-9]{64}$/;
const DDL = `
CREATE TABLE IF NOT EXISTS workbench_goal_workflow_change_queue (
  queue_id TEXT PRIMARY KEY,
  root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  change_key TEXT NOT NULL,
  handoff_id TEXT NOT NULL,
  task_request_id TEXT NOT NULL,
  source_execution_request_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','processing','completed','unknown','blocked')),
  state_json TEXT NOT NULL,
  result_json TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS workbench_goal_workflow_change_queue_pending
  ON workbench_goal_workflow_change_queue(status,created_at);
CREATE INDEX IF NOT EXISTS workbench_goal_workflow_change_queue_scope
  ON workbench_goal_workflow_change_queue(root_handoff_id,scope_key,status);
CREATE TABLE IF NOT EXISTS workbench_goal_workflow_change_events (
  event_key TEXT PRIMARY KEY,
  root_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  change_key TEXT NOT NULL,
  task_request_id TEXT NOT NULL,
  source_execution_request_id TEXT NOT NULL,
  queue_id TEXT,
  status TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS workbench_goal_workflow_change_events_root
  ON workbench_goal_workflow_change_events(root_handoff_id,status);
`;

const digest = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const timestamp = (now) => new Date(now()).toISOString();

function validateState(handoffId, state) {
  if (!state || state.handoffId !== handoffId || typeof state.ruleVersion !== 'string'
    || !state.rootHandoffId || !state.grantId || !hexDigest.test(state.planDigest ?? '')
    || !state.stepId || !Number.isSafeInteger(state.attempt) || state.attempt < 1
    || !['executor','reviewer'].includes(state.role) || !state.taskRequestId || !state.sourceExecutionRequestId || !state.sessionId
    || !['launch_claimed','queued','running','completed','failed','unknown','cancelled'].includes(state.taskStatus)
    || !state.authorizationId || !hexDigest.test(state.changeKey ?? '')
    || !['pending','running','waiting_finalization','waiting_user','waiting_external','completed','business_complete','failed','unknown'].includes(state.status)
    || !['starting','running','completed','failed','interrupted','cancelled'].includes(state.executionStatus)
    || !['active','paused','complete','cancelled','revoked','superseded'].includes(state.grantStatus)
    || !['active','exhausted','expired','revoked'].includes(state.authorizationStatus)
    || state.captureEligible !== undefined && typeof state.captureEligible !== 'boolean'
    || !Number.isSafeInteger(state.expiresAt) || !Number.isSafeInteger(state.authorizationExpiresAt)
    || !Number.isSafeInteger(state.modelRequests) || !Number.isSafeInteger(state.maxModelRequests)
    || !Number.isSafeInteger(state.dispatches) || !Number.isSafeInteger(state.maxDispatches)
    || !Number.isSafeInteger(state.authorizationModelRequests) || !Number.isSafeInteger(state.authorizationMaxModelRequests)
    || !Number.isSafeInteger(Date.parse(state.startedAt ?? ''))) {
    throw new Error('goal-workflow-change-state-invalid');
  }
  if (['completed','waiting_user','business_complete'].includes(state.status)
    || state.captureEligible === true && state.executionStatus === 'completed') {
    if (state.executionStatus !== 'completed' || !Number.isSafeInteger(Date.parse(state.completedAt ?? ''))) {
      throw new Error('goal-workflow-change-terminal-state-invalid');
    }
  }
  if (state.status === 'failed' && !['failed','cancelled'].includes(state.executionStatus)) {
    throw new Error('goal-workflow-change-failure-state-invalid');
  }
  return state;
}

function scopeFor(state) {
  return digest({ rootHandoffId: state.rootHandoffId, grantId: state.grantId, planDigest: state.planDigest,
    handoffId: state.handoffId, taskRequestId: state.taskRequestId,
    sourceExecutionRequestId: state.sourceExecutionRequestId, sessionId: state.sessionId,
    authorizationId: state.authorizationId, stepId: state.stepId, attempt: state.attempt,
    decisionVersion: state.decisionVersion ?? null });
}

function terminalEligible(state) {
  if (state.status === 'failed') return state.taskStatus !== 'unknown';
  if (state.captureEligible === true && state.executionStatus === 'completed') return true;
  return ['completed','waiting_user','business_complete'].includes(state.status)
    && state.executionStatus === 'completed' && state.captureEligible !== false;
}

function blockedReasonFor(state) {
  if (state.status === 'unknown' && !terminalEligible(state)) return state.blockedReason ?? 'change-state-unknown';
  if (state.status === 'failed') return terminalEligible(state) ? null : state.blockedReason ?? 'source-terminal-already-unknown';
  if (!terminalEligible(state)) return state.blockedReason ?? 'source-not-terminal';
  const startedAt = Date.parse(state.startedAt);
  if (state.authorizationStatus === 'revoked' && (!state.authorizationRevokedAt || Date.parse(state.authorizationRevokedAt) <= startedAt)) {
    return 'native-authorization-revoked-before-start';
  }
  if (state.authorizationExpiresAt <= startedAt) return 'native-authorization-expired-before-start';
  if (state.authorizationModelRequests > state.authorizationMaxModelRequests) return 'native-authorization-budget-invalid';
  return null;
}

export function createGoalWorkflowChangeDriver({ store, readState, onChange, now = Date.now }) {
  if (!store?.db || typeof readState !== 'function' || typeof onChange !== 'function' || typeof now !== 'function') {
    throw new Error('goal-workflow-change-driver-dependencies-invalid');
  }
  execAtomicSchema(store.db, DDL);
  store.transaction(() => store.db.prepare(`UPDATE workbench_goal_workflow_change_queue
    SET status='unknown',reason='host-restarted-during-change',updated_at=? WHERE status='processing'`).run(timestamp(now)));
  let flushing = false;

  const insertEvent = (state, scopeKey, eventKey, status, queueId = null, reason = null) => {
    const receipt = { eventKey, rootHandoffId: state.rootHandoffId, handoffId: state.handoffId,
      taskRequestId: state.taskRequestId, sourceExecutionRequestId: state.sourceExecutionRequestId, status, queueId, reason };
    store.db.prepare(`INSERT OR IGNORE INTO workbench_goal_workflow_change_events
      (event_key,root_handoff_id,scope_key,change_key,task_request_id,source_execution_request_id,queue_id,status,receipt_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(eventKey, state.rootHandoffId, scopeKey, state.changeKey, state.taskRequestId, state.sourceExecutionRequestId,
        queueId, status, JSON.stringify(receipt), timestamp(now));
    return receipt;
  };

  const enqueue = (state) => {
    const scopeKey = scopeFor(state);
    const eventKey = digest({ scopeKey, changeKey: state.changeKey });
    const prior = store.db.prepare('SELECT * FROM workbench_goal_workflow_change_events WHERE event_key=?').get(eventKey);
    if (prior) {
      const queue = prior.queue_id && store.db.prepare('SELECT status,reason FROM workbench_goal_workflow_change_queue WHERE queue_id=?').get(prior.queue_id);
      return { ...JSON.parse(prior.receipt_json), eventKey: prior.event_key, taskRequestId: prior.task_request_id,
        sourceExecutionRequestId: prior.source_execution_request_id,
        ...(queue ? { status: queue.status, reason: queue.reason } : {}) };
    }
    const rootEvents = store.db.prepare(`SELECT count(*) AS count FROM workbench_goal_workflow_change_events
      WHERE root_handoff_id=? AND status!='blocked'`).get(state.rootHandoffId).count;
    if (rootEvents >= HARD_ROOT_CHANGE_LIMIT) {
      return insertEvent(state, scopeKey, eventKey, 'blocked', null, 'root-change-limit-reached');
    }
    if (!terminalEligible(state) && !state.blockedReason) {
      return insertEvent(state, scopeKey, eventKey, 'observed');
    }
    const reason = blockedReasonFor(state);
    if (reason) return insertEvent(state, scopeKey, eventKey, state.status === 'unknown' ? 'unknown' : 'blocked', null, reason);

    const pending = store.db.prepare(`SELECT queue_id FROM workbench_goal_workflow_change_queue
      WHERE root_handoff_id=? AND scope_key=? AND status='queued' ORDER BY rowid DESC LIMIT 1`).get(state.rootHandoffId, scopeKey);
    if (pending) {
      store.db.prepare(`UPDATE workbench_goal_workflow_change_queue SET change_key=?,handoff_id=?,task_request_id=?,source_execution_request_id=?,state_json=?,updated_at=?
        WHERE queue_id=? AND status='queued'`).run(state.changeKey, state.handoffId, state.taskRequestId,
        state.sourceExecutionRequestId, JSON.stringify(state), timestamp(now), pending.queue_id);
      return insertEvent(state, scopeKey, eventKey, 'queued', pending.queue_id);
    }
    const queueId = randomUUID();
    const at = timestamp(now);
    store.db.prepare(`INSERT INTO workbench_goal_workflow_change_queue
      (queue_id,root_handoff_id,scope_key,change_key,handoff_id,task_request_id,source_execution_request_id,status,state_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'queued',?,?,?)`).run(queueId, state.rootHandoffId, scopeKey, state.changeKey, state.handoffId,
      state.taskRequestId, state.sourceExecutionRequestId, JSON.stringify(state), at, at);
    return insertEvent(state, scopeKey, eventKey, 'queued', queueId);
  };

  async function notify(handoffId) {
    if (typeof handoffId !== 'string' || !handoffId) throw new Error('goal-workflow-change-source-required');
    const state = await readState(handoffId);
    if (state === null) return { status: 'ignored', handoffId, reason: 'no-continuation-task' };
    validateState(handoffId, state);
    return store.transaction(() => taskIsHidden(store.db, 'handoff', state.rootHandoffId)
      ? { status: 'ignored', handoffId, reason: 'task-archived' } : enqueue(state));
  }

  async function flush() {
    if (flushing) return { processed: 0, receipts: [] };
    flushing = true;
    const receipts = [];
    try {
      while (true) {
        const queue = store.transaction(() => {
          const next = store.db.prepare(`SELECT candidate.* FROM workbench_goal_workflow_change_queue candidate
            WHERE candidate.status='queued' AND NOT EXISTS (
              SELECT 1 FROM workbench_goal_workflow_change_queue active
              WHERE active.root_handoff_id=candidate.root_handoff_id AND active.status='processing')
            ORDER BY candidate.rowid LIMIT 1`).get();
          if (!next) return null;
          const claimed = store.db.prepare(`UPDATE workbench_goal_workflow_change_queue SET status='processing',updated_at=?
            WHERE queue_id=? AND status='queued'`).run(timestamp(now), next.queue_id);
          return Number(claimed.changes) === 1 ? next : null;
        });
        if (!queue) break;

        let state;
        try {
          state = await readState(queue.handoff_id);
          if (state !== null) validateState(queue.handoff_id, state);
        } catch (error) {
          state = null;
          receipts.push(settle(queue, 'unknown', null, error?.message ?? 'change-state-read-failed'));
          continue;
        }
        if (!state) {
          receipts.push(settle(queue, 'unknown', null, 'change-source-no-longer-bound'));
          continue;
        }
        const liveScope = scopeFor(state);
        if (liveScope !== queue.scope_key) {
          receipts.push(settle(queue, 'unknown', null, 'change-source-scope-changed'));
          store.transaction(() => enqueue(state));
          continue;
        }
        if (state.changeKey !== queue.change_key) {
          store.transaction(() => {
            const eventKey = digest({ scopeKey: liveScope, changeKey: state.changeKey });
            const reason = blockedReasonFor(state);
            const rootEvents = store.db.prepare(`SELECT count(*) AS count FROM workbench_goal_workflow_change_events
              WHERE root_handoff_id=? AND status!='blocked'`).get(state.rootHandoffId).count;
            const capReason = rootEvents >= HARD_ROOT_CHANGE_LIMIT ? 'root-change-limit-reached' : null;
            if (reason || capReason || !terminalEligible(state)) {
              const status = state.status === 'unknown' && reason ? 'unknown' : 'blocked';
              store.db.prepare('UPDATE workbench_goal_workflow_change_queue SET status=?,reason=?,state_json=?,change_key=?,updated_at=? WHERE queue_id=? AND status=\'processing\'')
                .run(status, reason ?? capReason ?? 'source-no-longer-terminal', JSON.stringify(state), state.changeKey, timestamp(now), queue.queue_id);
              insertEvent(state, liveScope, eventKey, status, queue.queue_id, reason ?? capReason ?? 'source-no-longer-terminal');
              return;
            }
            store.db.prepare(`UPDATE workbench_goal_workflow_change_queue SET status='queued',state_json=?,change_key=?,task_request_id=?,source_execution_request_id=?,updated_at=? WHERE queue_id=? AND status='processing'`)
              .run(JSON.stringify(state), state.changeKey, state.taskRequestId, state.sourceExecutionRequestId, timestamp(now), queue.queue_id);
            insertEvent(state, liveScope, eventKey, 'queued', queue.queue_id);
          });
          continue;
        }
        const reason = blockedReasonFor(state);
        if (reason) {
          receipts.push(settle(queue, state.status === 'unknown' ? 'unknown' : 'blocked', null, reason));
          continue;
        }
        try {
          const result = await onChange(state.handoffId);
          receipts.push(settle(queue, 'completed', result ?? null, null));
        } catch (error) {
          receipts.push(settle(queue, 'unknown', null, error?.message ?? 'change-callback-failed'));
        }
      }
      return { processed: receipts.length, receipts };
    } finally { flushing = false; }
  }

  function settle(queue, status, result, reason) {
    const eventKey = digest({ scopeKey: queue.scope_key, changeKey: queue.change_key });
    let receipt;
    store.transaction(() => {
      store.db.prepare(`UPDATE workbench_goal_workflow_change_queue SET status=?,result_json=?,reason=?,updated_at=?
        WHERE queue_id=? AND status='processing'`).run(status, result === null ? null : JSON.stringify(result), reason, timestamp(now), queue.queue_id);
      const events = store.db.prepare(`SELECT event_key,task_request_id,source_execution_request_id,receipt_json
        FROM workbench_goal_workflow_change_events WHERE queue_id=? ORDER BY rowid`)
        .all(queue.queue_id);
      const updateEvent = store.db.prepare('UPDATE workbench_goal_workflow_change_events SET status=?,receipt_json=? WHERE event_key=? AND queue_id=?');
      let lastReceipt;
      for (const event of events) {
        const eventReceipt = { ...JSON.parse(event.receipt_json), eventKey: event.event_key,
          taskRequestId: event.task_request_id, sourceExecutionRequestId: event.source_execution_request_id, status, reason,
          coalesced: event.event_key !== eventKey };
        updateEvent.run(status, JSON.stringify(eventReceipt), event.event_key, queue.queue_id);
        if (event.event_key === eventKey) receipt = eventReceipt;
        lastReceipt = eventReceipt;
      }
      receipt ??= lastReceipt;
    });
    return receipt ?? { queueId: queue.queue_id, rootHandoffId: queue.root_handoff_id,
      handoffId: queue.handoff_id, eventKey, status, reason };
  }

  return { notify, flush };
}
