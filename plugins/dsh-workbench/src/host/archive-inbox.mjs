import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { stableJsonString } from '../shared/stable-json.mjs';

const schema = `CREATE TABLE IF NOT EXISTS workbench_archive_inbox (
  delivery_id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,
  sender_agent_id TEXT NOT NULL,
  source_task_id TEXT NOT NULL,
  project_name TEXT,
  recipient_agent_id TEXT NOT NULL,
  recipient_task_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','claimed','acknowledged','outcome_unknown','blocked')),
  claim_id TEXT,
  receipt_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT`;

const validId = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 120;
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function createArchiveInboxService({ store, resolveEmployeeIdentity = null } = {}) {
  if (!store?.db?.exec || !store.db.prepare || typeof store.listAgents !== 'function' || typeof resolveEmployeeIdentity !== 'function') {
    throw new Error('archive-inbox-dependencies-invalid');
  }
  store.db.exec(schema);
  const columns = new Set(store.db.prepare('PRAGMA table_info(workbench_archive_inbox)').all().map((column) => column.name));
  if (!columns.has('source_task_id')) store.db.exec("ALTER TABLE workbench_archive_inbox ADD COLUMN source_task_id TEXT NOT NULL DEFAULT ''");
  if (!columns.has('project_name')) store.db.exec('ALTER TABLE workbench_archive_inbox ADD COLUMN project_name TEXT');
  if (!columns.has('recipient_task_id')) store.db.exec("ALTER TABLE workbench_archive_inbox ADD COLUMN recipient_task_id TEXT NOT NULL DEFAULT ''");
  store.db.prepare("UPDATE workbench_archive_inbox SET status='outcome_unknown',updated_at=? WHERE status='claimed'").run(new Date().toISOString());

  function actor() {
    const identity = resolveEmployeeIdentity();
    if (!identity || !validId(identity.employeeId) || !validId(identity.taskId)) throw new Error('archive-inbox-identity-unavailable');
    const employee = store.listAgents().find((item) => item.id === identity.employeeId && item.status === 'enabled');
    const handoff = store.getHandoff?.(identity.taskId);
    if (!employee || !handoff || handoff.agentId !== identity.employeeId || !['pending','queued','queued_paused','running','completed'].includes(handoff.execution?.status)) throw new Error('archive-inbox-employee-unavailable');
    const projectName = handoff.snapshot?.card?.projectName ?? null;
    if (identity.projectName !== undefined && identity.projectName !== projectName) throw new Error('archive-inbox-task-binding-mismatch');
    return { employeeId: identity.employeeId, taskId: identity.taskId, projectName, employee, handoff };
  }

  function get(deliveryId) {
    if (!validId(deliveryId)) throw new Error('archive-inbox-delivery-id-invalid');
    const row = store.db.prepare(`SELECT delivery_id AS deliveryId,dedup_key AS dedupKey,sender_agent_id AS senderAgentId,
      recipient_agent_id AS recipientAgentId,source_task_id AS sourceTaskId,project_name AS projectName,recipient_task_id AS recipientTaskId,payload_digest AS payloadDigest,payload_json AS payload,status,claim_id AS claimId,
      receipt_json AS receipt,created_at AS createdAt,updated_at AS updatedAt FROM workbench_archive_inbox WHERE delivery_id=?`).get(deliveryId);
    return row ? { ...row, payload: JSON.parse(row.payload), receipt: row.receipt ? JSON.parse(row.receipt) : null } : null;
  }

  return Object.freeze({
    receive(input) {
      if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['deliveryId','dedupKey','recipientAgentId','recipientTaskId','payload'].includes(key))
        || !validId(input.deliveryId) || !validId(input.dedupKey) || !validId(input.recipientAgentId) || !validId(input.recipientTaskId)) throw new Error('archive-inbox-delivery-invalid');
      const sender = actor();
      const senderAgentId = sender.employeeId;
      const recipient = store.listAgents().find((item) => item.id === input.recipientAgentId && item.status === 'enabled');
      if (!recipient) throw new Error('archive-inbox-recipient-unavailable');
      const recipientTask = store.getHandoff(input.recipientTaskId);
      if (!recipientTask || recipientTask.agentId !== recipient.id || !['pending','queued','queued_paused','running'].includes(recipientTask.execution?.status)) throw new Error('archive-inbox-recipient-task-invalid');
      const globalRecipient = recipient.id === DEFAULT_CEO_AGENT_ID || recipient.id === DEFAULT_ARCHIVE_AGENT_ID;
      if (sender.projectName === null && senderAgentId !== DEFAULT_CEO_AGENT_ID && senderAgentId !== DEFAULT_ARCHIVE_AGENT_ID) throw new Error('archive-inbox-project-binding-required');
      if (!globalRecipient && recipient.projectName !== sender.projectName) throw new Error('archive-inbox-project-scope-denied');
      const payload = input.payload;
      const targetHandoff = payload && store.getHandoff(payload.targetTaskId);
      const targetProject = targetHandoff?.snapshot?.card?.projectName ?? null;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).some((key) => !['kind','taskId','targetTaskId','projectName','summary','summaryDigest','evidenceRefs'].includes(key))
        || payload.kind !== 'archive_handoff' || payload.taskId !== sender.taskId || !validId(payload.targetTaskId)
        || !targetHandoff || !['pending','queued','queued_paused','running'].includes(targetHandoff.execution?.status)
        || targetProject !== sender.projectName || payload.projectName !== sender.projectName
        || typeof payload.summary !== 'string' || !payload.summary.trim() || payload.summary.length > 4000
        || !Array.isArray(payload.evidenceRefs) || payload.evidenceRefs.length > 30
        || payload.evidenceRefs.some((ref) => typeof ref !== 'string' || !ref.trim() || ref.length > 500 || pathIsAbsolute(ref))) throw new Error('archive-inbox-payload-invalid');
      const summaryDigest = sha256(stableJsonString({ taskId: payload.taskId, targetTaskId: payload.targetTaskId, projectName: payload.projectName, summary: payload.summary, evidenceRefs: payload.evidenceRefs }));
      if (payload.summaryDigest !== summaryDigest) throw new Error('archive-inbox-payload-digest-invalid');
      let payloadJson;
      try { payloadJson = stableJsonString(input.payload); } catch { throw new Error('archive-inbox-payload-invalid'); }
      if (!payloadJson || Buffer.byteLength(payloadJson, 'utf8') > 256 * 1024) throw new Error('archive-inbox-payload-invalid');
      const payloadDigest = sha256(payloadJson);
      const prior = store.db.prepare(`SELECT delivery_id AS deliveryId,dedup_key AS dedupKey,sender_agent_id AS senderAgentId,
        recipient_agent_id AS recipientAgentId,recipient_task_id AS recipientTaskId,payload_digest AS payloadDigest FROM workbench_archive_inbox WHERE dedup_key=? OR delivery_id=?`).all(input.dedupKey, input.deliveryId);
      if (prior.length) {
        if (prior.length !== 1 || prior[0].deliveryId !== input.deliveryId || prior[0].dedupKey !== input.dedupKey
          || prior[0].senderAgentId !== senderAgentId || prior[0].recipientAgentId !== input.recipientAgentId || prior[0].recipientTaskId !== input.recipientTaskId || prior[0].payloadDigest !== payloadDigest) throw new Error('archive-inbox-dedup-conflict');
        return get(input.deliveryId);
      }
      const at = new Date().toISOString();
      store.db.prepare(`INSERT INTO workbench_archive_inbox(delivery_id,dedup_key,sender_agent_id,source_task_id,project_name,recipient_agent_id,recipient_task_id,payload_digest,payload_json,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(input.deliveryId, input.dedupKey, senderAgentId, sender.taskId, sender.projectName, input.recipientAgentId, input.recipientTaskId, payloadDigest, payloadJson, at, at);
      return get(input.deliveryId);
    },
    claim(deliveryId) {
      const employeeId = actor().employeeId;
      const row = get(deliveryId);
      if (!row) throw new Error('archive-inbox-delivery-not-found');
      if (row.recipientAgentId !== employeeId || row.recipientTaskId !== actor().taskId) throw new Error('archive-inbox-recipient-mismatch');
      if (row.status !== 'pending') throw new Error(row.status === 'outcome_unknown' ? 'archive-inbox-outcome-unknown' : 'archive-inbox-not-pending');
      const claimId = randomUUID();
      const changed = store.db.prepare("UPDATE workbench_archive_inbox SET status='claimed',claim_id=?,updated_at=? WHERE delivery_id=? AND status='pending'")
        .run(claimId, new Date().toISOString(), deliveryId);
      if (Number(changed.changes) !== 1) throw new Error('archive-inbox-not-pending');
      return get(deliveryId);
    },
    acknowledge(input) {
      const employeeId = actor().employeeId;
      if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['deliveryId','claimId','receipt'].includes(key))
        || !validId(input.deliveryId) || !validId(input.claimId)) throw new Error('archive-inbox-ack-invalid');
      const row = get(input.deliveryId);
      if (!row) throw new Error('archive-inbox-delivery-not-found');
      if (row.recipientAgentId !== employeeId || row.recipientTaskId !== actor().taskId) throw new Error('archive-inbox-recipient-mismatch');
      const receipt = input.receipt ?? { deliveryId: row.deliveryId, payloadDigest: row.payloadDigest };
      const receiptJson = stableJsonString(receipt);
      if (Buffer.byteLength(receiptJson, 'utf8') > 16 * 1024 || receipt?.deliveryId !== row.deliveryId || receipt?.payloadDigest !== row.payloadDigest) throw new Error('archive-inbox-receipt-invalid');
      if (row.status === 'acknowledged' && row.claimId === input.claimId) {
        if (stableJsonString(row.receipt) !== receiptJson) throw new Error('archive-inbox-receipt-conflict');
        return row;
      }
      if (!['claimed','outcome_unknown'].includes(row.status) || row.claimId !== input.claimId) throw new Error('archive-inbox-claim-mismatch');
      store.db.prepare("UPDATE workbench_archive_inbox SET status='acknowledged',receipt_json=?,updated_at=? WHERE delivery_id=? AND claim_id=? AND status IN ('claimed','outcome_unknown')")
        .run(receiptJson, new Date().toISOString(), row.deliveryId, input.claimId);
      return get(row.deliveryId);
    },
    reconcile(input) {
      const employeeId = actor().employeeId;
      if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['deliveryId','claimId','receipt'].includes(key)) || !validId(input.deliveryId) || !validId(input.claimId)) throw new Error('archive-inbox-reconcile-invalid');
      const row = get(input.deliveryId);
      if (!row) throw new Error('archive-inbox-delivery-not-found');
      if (row.recipientAgentId !== employeeId || row.recipientTaskId !== actor().taskId) throw new Error('archive-inbox-recipient-mismatch');
      if (row.status !== 'outcome_unknown') throw new Error('archive-inbox-reconcile-not-required');
      const receiptJson = input.receipt && stableJsonString(input.receipt);
      if (input.claimId !== row.claimId || !receiptJson || Buffer.byteLength(receiptJson, 'utf8') > 16 * 1024
        || input.receipt.deliveryId !== row.deliveryId || input.receipt.payloadDigest !== row.payloadDigest || !validId(row.claimId)) throw new Error('archive-inbox-reconcile-evidence-required');
      const changed = store.db.prepare("UPDATE workbench_archive_inbox SET status='acknowledged',receipt_json=?,updated_at=? WHERE delivery_id=? AND claim_id=? AND status='outcome_unknown'")
        .run(receiptJson, new Date().toISOString(), row.deliveryId, input.claimId);
      if (Number(changed.changes) !== 1) throw new Error('archive-inbox-reconcile-conflict');
      return get(row.deliveryId);
    },
    get(deliveryId) {
      const employeeId = actor().employeeId;
      const item = get(deliveryId);
      if (!item) return null;
      const current = actor();
      const senderAccess = item.senderAgentId === employeeId && item.sourceTaskId === current.taskId;
      const recipientAccess = item.recipientAgentId === employeeId && item.recipientTaskId === current.taskId;
      if (!senderAccess && !recipientAccess) throw new Error('archive-inbox-access-denied');
      return item;
    },
    list({ status = null } = {}) {
      const employeeId = actor().employeeId;
      if (status !== null && !['pending','claimed','acknowledged','outcome_unknown','blocked'].includes(status)) throw new Error('archive-inbox-status-invalid');
      const rows = store.db.prepare(`SELECT delivery_id AS deliveryId FROM workbench_archive_inbox
        WHERE recipient_agent_id=? AND recipient_task_id=? AND (? IS NULL OR status=?) ORDER BY created_at,delivery_id`).all(employeeId, actor().taskId, status, status);
      return rows.map((row) => get(row.deliveryId));
    },
    resolveAssignment({ archiveTaskId, targetHandoffId }) {
      const current = actor();
      if (current.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || current.taskId !== archiveTaskId || !validId(targetHandoffId)) throw new Error('archive-inbox-assignment-identity-mismatch');
      const row = store.db.prepare(`SELECT delivery_id AS assignmentId,project_name AS projectName,status AS queueStatus,payload_json AS payload
        FROM workbench_archive_inbox WHERE recipient_agent_id=? AND recipient_task_id=? AND status='acknowledged' ORDER BY created_at DESC`).all(DEFAULT_ARCHIVE_AGENT_ID, archiveTaskId)
        .map((item) => ({ ...item, payload: JSON.parse(item.payload) }))
        .find((item) => item.payload.targetTaskId === targetHandoffId);
      if (!row) return null;
      const target = store.getHandoff(targetHandoffId);
      if (!target || (target.snapshot?.card?.projectName ?? null) !== row.projectName) throw new Error('archive-inbox-assignment-project-mismatch');
      return { assignmentId: row.assignmentId, projectName: row.projectName, targetTaskId: targetHandoffId, queueStatus: row.queueStatus };
    },
  });
}

function pathIsAbsolute(value) { return /^[a-zA-Z]:[\\/]|^\\\\|^\//.test(value); }
