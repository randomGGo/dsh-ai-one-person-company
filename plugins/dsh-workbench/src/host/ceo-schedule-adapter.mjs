import { createHash } from 'node:crypto';
import { ensureIndexDefinition, withSchemaSavepoint } from './sqlite-schema-batch.mjs';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS workbench_ceo_schedule_binding (
    slot INTEGER PRIMARY KEY CHECK (slot=1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
    schedule_id TEXT,
    intake_session_id TEXT,
    selector_json TEXT,
    max_occurrences INTEGER,
    controlled_project_name TEXT,
    controlled_grant_id TEXT,
    controlled_enabled_at TEXT,
    business_fingerprint TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_ceo_schedule_occurrences (
    occurrence_id TEXT PRIMARY KEY,
    schedule_id TEXT,
    delivery_message_id TEXT,
    scheduled_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('processing','processed','stale','failed')),
    patrol_id TEXT,
    shared_occurrence_id TEXT,
    business_fingerprint TEXT,
    admission_unknown INTEGER NOT NULL DEFAULT 0 CHECK(admission_unknown IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_ceo_schedule_intake_receipts (
    receipt_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    delivery_message_id TEXT,
    schedule_id TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted_change','accepted_unchanged','duplicate','denied')),
    reason TEXT,
    business_fingerprint TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
`;

const BUSINESS_CHANGE_INDEX = 'workbench_ceo_schedule_occurrences_one_business_change';
const BUSINESS_CHANGE_INDEX_SQL = `CREATE UNIQUE INDEX ${BUSINESS_CHANGE_INDEX}
    ON workbench_ceo_schedule_occurrences(schedule_id)
    WHERE status='processing' AND business_fingerprint IS NOT NULL`;

const UNKNOWN_ADMISSION_INDEX_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS workbench_ceo_schedule_occurrences_one_unknown_admission
    ON workbench_ceo_schedule_occurrences(schedule_id)
    WHERE status='processing' AND admission_unknown=1`;

export function createCeoScheduleAdapter({ store, scheduleProvider = () => null, runPatrol, enqueuePatrol, enqueueControlledPatrol = null,
  getBusinessFingerprint = () => null, validateControlledDelivery = async () => false } = {}) {
  if (!store?.db || typeof runPatrol !== 'function') throw new Error('ceo-schedule-adapter-dependencies-invalid');
  withSchemaSavepoint(store.db, () => {
    store.db.exec(SCHEMA);
    const bindingColumns = store.db.prepare('PRAGMA table_info(workbench_ceo_schedule_binding)').all().map((column) => column.name);
    if (!bindingColumns.includes('selector_json')) store.db.exec('ALTER TABLE workbench_ceo_schedule_binding ADD COLUMN selector_json TEXT');
    if (!bindingColumns.includes('max_occurrences')) store.db.exec('ALTER TABLE workbench_ceo_schedule_binding ADD COLUMN max_occurrences INTEGER');
    if (!bindingColumns.includes('controlled_project_name')) store.db.exec('ALTER TABLE workbench_ceo_schedule_binding ADD COLUMN controlled_project_name TEXT');
    if (!bindingColumns.includes('controlled_grant_id')) store.db.exec('ALTER TABLE workbench_ceo_schedule_binding ADD COLUMN controlled_grant_id TEXT');
    if (!bindingColumns.includes('controlled_enabled_at')) store.db.exec('ALTER TABLE workbench_ceo_schedule_binding ADD COLUMN controlled_enabled_at TEXT');
    if (!bindingColumns.includes('business_fingerprint')) store.db.exec('ALTER TABLE workbench_ceo_schedule_binding ADD COLUMN business_fingerprint TEXT');
    const occurrenceColumns = store.db.prepare('PRAGMA table_info(workbench_ceo_schedule_occurrences)').all().map((column) => column.name);
    if (!occurrenceColumns.includes('business_fingerprint')) store.db.exec('ALTER TABLE workbench_ceo_schedule_occurrences ADD COLUMN business_fingerprint TEXT');
    if (!occurrenceColumns.includes('admission_unknown')) store.db.exec('ALTER TABLE workbench_ceo_schedule_occurrences ADD COLUMN admission_unknown INTEGER NOT NULL DEFAULT 0 CHECK(admission_unknown IN (0,1))');
    if (!occurrenceColumns.includes('shared_occurrence_id')) store.db.exec('ALTER TABLE workbench_ceo_schedule_occurrences ADD COLUMN shared_occurrence_id TEXT');
    ensureIndexDefinition(store.db, BUSINESS_CHANGE_INDEX, BUSINESS_CHANGE_INDEX_SQL);
    store.db.exec(UNKNOWN_ADMISSION_INDEX_SQL);
    store.db.prepare(`INSERT INTO workbench_ceo_schedule_binding(slot,enabled,schedule_id,intake_session_id,selector_json,max_occurrences,updated_at)
      VALUES(1,0,NULL,NULL,NULL,NULL,?) ON CONFLICT(slot) DO NOTHING`).run(new Date().toISOString());
  });
  const getState = () => {
    const row = store.db.prepare('SELECT enabled,schedule_id AS scheduleId,intake_session_id AS intakeSessionId,selector_json AS selectorJson,max_occurrences AS maxOccurrences,controlled_project_name AS controlledProjectName,controlled_grant_id AS controlledGrantId,controlled_enabled_at AS controlledEnabledAt,business_fingerprint AS businessFingerprint,updated_at AS updatedAt FROM workbench_ceo_schedule_binding WHERE slot=1').get();
    const pending = store.db.prepare("SELECT COUNT(*) AS count FROM workbench_ceo_schedule_occurrences WHERE status='processing'").get().count;
    const processed = store.db.prepare("SELECT COUNT(*) AS count FROM workbench_ceo_schedule_occurrences WHERE status='processed'").get().count;
    return { enabled: row.enabled === 1, configured: Boolean(row.scheduleId && row.intakeSessionId && Number.isSafeInteger(row.maxOccurrences)), scheduleId: row.scheduleId,
      intakeSessionId: row.intakeSessionId, selector: row.selectorJson ? JSON.parse(row.selectorJson) : null, maxOccurrences: row.maxOccurrences,
      controlledProjectName: row.controlledProjectName ?? null, controlledGrantId: row.controlledGrantId ?? null,
      controlledEnabledAt: row.controlledEnabledAt ?? null,
      businessFingerprint: row.businessFingerprint ?? null,
      pendingOccurrences: pending, processedOccurrences: processed,
      status: row.enabled === 1 ? 'active' : 'inactive', updatedAt: row.updatedAt };
  };
  const sameBinding = (left, right) => left.enabled === right.enabled && left.scheduleId === right.scheduleId
    && left.intakeSessionId === right.intakeSessionId && JSON.stringify(left.selector) === JSON.stringify(right.selector)
    && left.maxOccurrences === right.maxOccurrences && left.controlledProjectName === right.controlledProjectName
    && left.controlledGrantId === right.controlledGrantId && left.controlledEnabledAt === right.controlledEnabledAt
    && left.businessFingerprint === right.businessFingerprint && left.updatedAt === right.updatedAt;
  const updateBusinessFingerprint = (state, fingerprint) => store.db.prepare(`UPDATE workbench_ceo_schedule_binding
    SET business_fingerprint=? WHERE slot=1 AND schedule_id=? AND intake_session_id=? AND controlled_grant_id IS ?
      AND business_fingerprint IS ? AND updated_at=?`)
    .run(fingerprint, state.scheduleId, state.intakeSessionId, state.controlledGrantId, state.businessFingerprint, state.updatedAt);
  const recordIntakeReceipt = ({ sessionId, messageId = null, scheduleId = null, outcome, reason = null, fingerprint = null }) => {
    const receiptId = createHash('sha256').update(`${sessionId}:${messageId ?? 'missing'}:${outcome}:${reason ?? ''}`).digest('hex');
    store.db.prepare(`INSERT INTO workbench_ceo_schedule_intake_receipts
      (receipt_id,session_id,delivery_message_id,schedule_id,outcome,reason,business_fingerprint,created_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(receipt_id) DO NOTHING`)
      .run(receiptId, sessionId, messageId, scheduleId, outcome, reason, fingerprint, new Date().toISOString());
    return receiptId;
  };
  const recordIntakeDenied = ({ sessionId, messageId = null, reason }) => recordIntakeReceipt({ sessionId, messageId,
    scheduleId: getState().scheduleId, outcome: 'denied', reason });

  const listRecentIntakeReceipts = () => store.db.prepare(`SELECT receipt.receipt_id AS id,
    receipt.created_at AS checkedAt, receipt.outcome, receipt.reason,
    COALESCE(occurrence.shared_occurrence_id, original.shared_occurrence_id, original.occurrence_id, occurrence.occurrence_id) AS relatedOccurrenceId,
    COALESCE(original.patrol_id, occurrence.patrol_id) AS handoffId, occurrence.admission_unknown AS admissionUnknown,
    CASE WHEN binding.schedule_id=receipt.schedule_id THEN 1 ELSE 0 END AS currentSchedule
    FROM workbench_ceo_schedule_intake_receipts AS receipt
    JOIN workbench_ceo_schedule_binding AS binding ON binding.slot=1 AND binding.intake_session_id=receipt.session_id
    LEFT JOIN workbench_ceo_schedule_occurrences AS occurrence ON occurrence.schedule_id=receipt.schedule_id
      AND occurrence.delivery_message_id=receipt.delivery_message_id
    LEFT JOIN workbench_ceo_schedule_occurrences AS original ON receipt.outcome='accepted_unchanged'
      AND original.occurrence_id=(SELECT prior.occurrence_id FROM workbench_ceo_schedule_occurrences AS prior
        WHERE prior.schedule_id=receipt.schedule_id AND prior.business_fingerprint=receipt.business_fingerprint
          AND prior.status='processed' AND (prior.patrol_id IS NOT NULL OR prior.shared_occurrence_id IS NOT NULL)
          AND prior.rowid<occurrence.rowid AND prior.updated_at<=receipt.created_at
        ORDER BY prior.rowid DESC LIMIT 1)
    WHERE receipt.schedule_id IS NOT NULL
    ORDER BY receipt.created_at DESC, receipt.rowid DESC LIMIT 12`).all().map((receipt) => ({
      ...receipt, reason: /^[a-z][a-z0-9_-]{0,119}$/u.test(receipt.reason ?? '') ? receipt.reason : null,
    }));

  async function createSchedule({ sessionId, selector, maxOccurrences, controlledProjectName = null, controlledGrantId = null } = {}) {
    const state = getState();
    if (state.enabled || state.scheduleId) throw new Error('ceo-schedule-already-configured');
    if (typeof sessionId !== 'string' || sessionId !== state.intakeSessionId || !Number.isSafeInteger(maxOccurrences)
      || maxOccurrences < 1 || maxOccurrences > 1000) throw new Error('ceo-schedule-configuration-invalid');
    if ((controlledProjectName === null) !== (controlledGrantId === null)
      || controlledProjectName !== null && (typeof controlledProjectName !== 'string' || !controlledProjectName.trim()
        || typeof controlledGrantId !== 'string' || !controlledGrantId.trim())) throw new Error('ceo-schedule-controlled-binding-invalid');
    if (!selector || typeof selector !== 'object' || Array.isArray(selector)) throw new Error('ceo-schedule-selector-invalid');
    let scheduleSelector;
    if (Object.keys(selector).length === 1 && Number.isSafeInteger(selector.every_seconds)
      && selector.every_seconds >= 60 && selector.every_seconds <= 31536000) scheduleSelector = { every_seconds: selector.every_seconds };
    else if (Object.keys(selector).length === 1 && selector.daily && typeof selector.daily === 'object'
      && Object.keys(selector.daily).length === 2 && typeof selector.daily.time === 'string'
      && /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/u.test(selector.daily.time)
      && typeof selector.daily.time_zone === 'string' && selector.daily.time_zone.length <= 80) {
      try { new Intl.DateTimeFormat('en-US', { timeZone: selector.daily.time_zone }); } catch { throw new Error('ceo-schedule-time-zone-invalid'); }
      scheduleSelector = { daily: { time: selector.daily.time, time_zone: selector.daily.time_zone } };
    } else throw new Error('ceo-schedule-selector-invalid');
    const schedule = scheduleProvider();
    if (!schedule || typeof schedule.create !== 'function' || typeof schedule.catalog !== 'function' || typeof schedule.delete !== 'function') throw new Error('schedule-service-unavailable');
    const request = { title: 'AI一人公司 CEO 巡查提醒', prompt: '仅调用 workbench_receive_ceo_tick，不要分析，也不要启动其他任务。', ...scheduleSelector };
    const created = await schedule.create(sessionId, request);
    const scheduleId = created?.id;
    if (typeof scheduleId !== 'string' || !scheduleId.trim() || created.sessionId !== sessionId) throw new Error('ceo-schedule-create-result-invalid');
    const catalog = await schedule.catalog();
    const latest = getState();
    if (latest.intakeSessionId !== sessionId || latest.scheduleId || !Array.isArray(catalog)
      || !catalog.some((item) => item.id === scheduleId && item.sessionId === sessionId && item.status === 'active')) {
      try { await schedule.delete({ id: scheduleId, sessionId }); } catch {}
      throw new Error('ceo-schedule-create-readback-invalid');
    }
    const controlledEnabledAt = controlledGrantId ? new Date().toISOString() : null;
    const businessFingerprint = getBusinessFingerprint();
    if (typeof businessFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(businessFingerprint)) {
      try { await schedule.delete({ id: scheduleId, sessionId }); } catch {}
      throw new Error('ceo-schedule-business-fingerprint-unavailable');
    }
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET enabled=1,schedule_id=?,selector_json=?,max_occurrences=?,
      controlled_project_name=?,controlled_grant_id=?,controlled_enabled_at=?,business_fingerprint=?,updated_at=? WHERE slot=1`)
      .run(scheduleId, JSON.stringify(scheduleSelector), maxOccurrences, controlledProjectName, controlledGrantId, controlledEnabledAt,
        businessFingerprint, new Date().toISOString());
    return getState();
  }

  async function acceptLatestScheduledDelivery(sessionId) {
    const state = getState();
    if (sessionId !== state.intakeSessionId) return { status: 'blocked', reason: 'schedule-intake-session-mismatch' };
    if (!state.enabled || !state.scheduleId || !state.intakeSessionId) return { status: 'disabled', reason: 'schedule-not-configured' };
    const schedule = scheduleProvider();
    if (!schedule || typeof schedule.catalog !== 'function') return { status: 'blocked', reason: 'schedule-service-unavailable' };
    const catalog = await schedule.catalog();
    const currentState = getState();
    if (!sameBinding(state, currentState) || !currentState.enabled || currentState.intakeSessionId !== sessionId) {
      return { status: 'stale', reason: 'schedule-binding-changed' };
    }
    if (!Array.isArray(catalog)) return { status: 'blocked', reason: 'schedule-catalog-invalid' };
    const current = catalog.find((item) => item.id === state.scheduleId && item.sessionId === sessionId && item.status === 'active');
    const delivery = Array.isArray(current?.lastDelivery) ? current.lastDelivery.at(-1) : current?.lastDelivery;
    if (!delivery || typeof delivery.messageId !== 'string' || typeof delivery.scheduledAt !== 'string') return { status: 'empty' };
    return acceptScheduledMessage(sessionId, delivery.messageId);
  }

  async function acceptScheduledMessage(sessionId, messageId, { signal, isActive = () => true } = {}) {
    const live = () => !signal?.aborted && isActive() === true;
    const assertCurrent = () => {
      if (live()) return;
      const error = new Error('schedule-intake-lifecycle-invalid');
      error.code = 'SCHEDULE_INTAKE_LIFECYCLE';
      throw error;
    };
    const state = getState();
    if (!live()) {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-intake-lifecycle-invalid' });
      return { status: 'blocked', reason: 'schedule-intake-lifecycle-invalid' };
    }
    if (sessionId !== state.intakeSessionId || !state.enabled || !state.scheduleId) {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-binding-changed' });
      return { status: 'stale', reason: 'schedule-binding-changed' };
    }
    if (typeof messageId !== 'string' || !messageId.trim()) {
      recordIntakeReceipt({ sessionId, outcome: 'denied', reason: 'schedule-message-id-invalid' });
      return { status: 'blocked', reason: 'schedule-message-id-invalid' };
    }
    const schedule = scheduleProvider();
    if (!schedule || typeof schedule.catalog !== 'function') {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-service-unavailable' });
      return { status: 'blocked', reason: 'schedule-service-unavailable' };
    }
    const catalog = await schedule.catalog();
    if (!live()) {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-intake-lifecycle-invalid' });
      return { status: 'blocked', reason: 'schedule-intake-lifecycle-invalid' };
    }
    const latest = getState();
    if (!sameBinding(state, latest) || !latest.enabled || latest.intakeSessionId !== sessionId) {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-binding-changed' });
      return { status: 'stale', reason: 'schedule-binding-changed' };
    }
    if (!Array.isArray(catalog)) {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-catalog-invalid' });
      return { status: 'blocked', reason: 'schedule-catalog-invalid' };
    }
    const current = catalog.find((item) => item.id === state.scheduleId && item.sessionId === sessionId && item.status === 'active');
    const deliveries = Array.isArray(current?.lastDelivery) ? current.lastDelivery : [current?.lastDelivery];
    const delivery = deliveries.find((item) => item?.messageId === messageId && typeof item?.scheduledAt === 'string');
    if (!delivery) return { status: 'uncommitted' };
    const fingerprint = getBusinessFingerprint();
    if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-business-fingerprint-unavailable' });
      return { status: 'blocked', reason: 'schedule-business-fingerprint-unavailable' };
    }
    const occurrenceId = createHash('sha256').update(`${state.scheduleId}:${messageId}`).digest('hex');
    const prior = store.db.prepare(`SELECT status,patrol_id AS patrolId,shared_occurrence_id AS sharedOccurrenceId
      FROM workbench_ceo_schedule_occurrences WHERE occurrence_id=?`).get(occurrenceId);
    if (prior) {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'duplicate', reason: prior.status });
      return { status: prior.status === 'processed' ? 'duplicate' : prior.status, occurrenceId, patrolId: prior.patrolId,
        ...(prior.sharedOccurrenceId ? { sharedOccurrenceId: prior.sharedOccurrenceId } : {}) };
    }
    if (state.controlledGrantId) {
      const valid = await validateControlledDelivery({ state, delivery, occurrenceId, assertCurrent: () => {
        if (!live()) throw new Error('schedule-intake-lifecycle-invalid');
      } });
      if (!live()) {
        recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-intake-lifecycle-invalid', fingerprint });
        return { status: 'blocked', reason: 'schedule-intake-lifecycle-invalid', occurrenceId };
      }
      const currentState = getState();
      const currentFingerprint = getBusinessFingerprint();
      if (!valid || !sameBinding(state, currentState) || !currentState.enabled || currentState.intakeSessionId !== sessionId
        || currentFingerprint !== fingerprint) {
        const reason = valid ? 'schedule-state-changed-during-authorization-check' : 'controlled-grant-or-scope-unavailable';
        recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason, fingerprint });
        return { status: 'blocked', reason, occurrenceId };
      }
    }
    if (state.businessFingerprint === fingerprint) {
      const now = new Date().toISOString();
      const original = store.db.prepare(`SELECT shared_occurrence_id AS sharedOccurrenceId
        FROM workbench_ceo_schedule_occurrences WHERE schedule_id=? AND business_fingerprint=? AND status='processed'
        AND (patrol_id IS NOT NULL OR shared_occurrence_id IS NOT NULL) ORDER BY rowid DESC LIMIT 1`).get(state.scheduleId, fingerprint);
      store.db.prepare(`INSERT INTO workbench_ceo_schedule_occurrences
        (occurrence_id,schedule_id,delivery_message_id,scheduled_at,status,shared_occurrence_id,business_fingerprint,created_at,updated_at)
        VALUES(?,?,?,?, 'processed',?,?,?,?) ON CONFLICT(occurrence_id) DO NOTHING`)
        .run(occurrenceId, state.scheduleId, messageId, delivery.scheduledAt, original?.sharedOccurrenceId ?? null, fingerprint, now, now);
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'accepted_unchanged', fingerprint });
      return { status: 'unchanged', occurrenceId, businessFingerprint: fingerprint,
        ...(original?.sharedOccurrenceId ? { sharedOccurrenceId: original.sharedOccurrenceId } : {}) };
    }
    let accepted;
    try {
      accepted = await acceptScheduledDelivery({ scheduleId: state.scheduleId, sessionId, messageId, scheduledAt: delivery.scheduledAt },
        { expectedBusinessFingerprint: fingerprint, assertCurrent });
    } catch (error) {
      if (error?.code === 'SCHEDULE_INTAKE_LIFECYCLE') {
        recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-intake-lifecycle-invalid', fingerprint });
        return { status: 'blocked', reason: 'schedule-intake-lifecycle-invalid' };
      }
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-enqueue-outcome-unknown', fingerprint });
      return { status: 'outcome_unknown' };
    }
    const ownOccurrence = store.db.prepare(`SELECT status,delivery_message_id AS messageId,business_fingerprint AS fingerprint
      FROM workbench_ceo_schedule_occurrences WHERE occurrence_id=?`).get(occurrenceId);
    const admitted = state.controlledGrantId
      ? accepted?.status === 'queued' && accepted.occurrenceId === occurrenceId
        && typeof accepted.patrolId === 'string' && accepted.handoff?.id === accepted.patrolId
        && accepted.grantId === state.controlledGrantId && store.getHandoff?.(accepted.patrolId)?.id === accepted.patrolId
      : accepted?.status === 'processed' && accepted.occurrenceId === occurrenceId && typeof accepted.patrolId === 'string';
    if (admitted && ownOccurrence?.status === 'processing' && ownOccurrence.messageId === messageId
      && ownOccurrence.fingerprint === fingerprint) {
      const stillCurrent = getBusinessFingerprint() === fingerprint && sameBinding(state, getState());
      let baselineUpdated = false;
      try {
        store.db.exec('BEGIN IMMEDIATE');
        if (stillCurrent) {
          baselineUpdated = Number(updateBusinessFingerprint(state, fingerprint).changes) === 1;
        }
        const settled = store.db.prepare(`UPDATE workbench_ceo_schedule_occurrences SET status='processed',patrol_id=?,business_fingerprint=?,updated_at=?
          WHERE occurrence_id=? AND delivery_message_id=? AND status='processing' AND business_fingerprint=?`)
          .run(accepted.patrolId, fingerprint, new Date().toISOString(), occurrenceId, messageId, fingerprint);
        if (Number(settled.changes) !== 1) throw new Error('schedule-occurrence-claim-lost');
        store.db.exec('COMMIT');
      } catch (error) {
        try { store.db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      if (stillCurrent && !baselineUpdated) {
        recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: 'schedule-baseline-claim-lost', fingerprint });
        return { status: 'stale', reason: 'schedule-baseline-claim-lost' };
      }
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'accepted_change', fingerprint });
      return { ...accepted, businessFingerprint: fingerprint };
    }
    if (accepted?.status === 'blocked' && accepted.reason === 'ceo-controlled-project-busy'
      && ownOccurrence?.status === 'processing' && ownOccurrence.messageId === messageId) {
      store.db.prepare(`UPDATE workbench_ceo_schedule_occurrences SET status='failed',updated_at=?
        WHERE occurrence_id=? AND delivery_message_id=? AND status='processing'`)
        .run(new Date().toISOString(), occurrenceId, messageId);
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: accepted.reason, fingerprint });
      return accepted;
    }
    if (accepted?.sharedOccurrenceId || accepted?.status === 'duplicate' && accepted.reason === 'business-change-in-progress') {
      recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'duplicate', reason: accepted.reason, fingerprint });
      return accepted;
    }
    recordIntakeReceipt({ sessionId, messageId, scheduleId: state.scheduleId, outcome: 'denied', reason: accepted?.reason ?? accepted?.status ?? 'schedule-delivery-not-accepted', fingerprint });
    return accepted;
  }

  async function disable() {
    const state = getState();
    store.db.prepare('UPDATE workbench_ceo_schedule_binding SET enabled=0,updated_at=? WHERE slot=1').run(new Date().toISOString());
    if (!state.scheduleId) return getState();
    const schedule = scheduleProvider();
    if (!schedule || typeof schedule.delete !== 'function') throw new Error('schedule-delete-unavailable');
    const result = await schedule.delete({ id: state.scheduleId, sessionId: state.intakeSessionId });
    if (result?.deleted !== true) throw new Error('schedule-delete-not-confirmed');
    store.db.prepare(`UPDATE workbench_ceo_schedule_binding SET schedule_id=NULL,selector_json=NULL,max_occurrences=NULL,
      controlled_project_name=NULL,controlled_grant_id=NULL,controlled_enabled_at=NULL,updated_at=? WHERE slot=1`)
      .run(new Date().toISOString());
    return getState();
  }

  async function acceptScheduledDelivery(input, { expectedBusinessFingerprint = null, assertCurrent = () => {} } = {}) {
    assertCurrent();
    const state = getState();
    if (!state.enabled || !state.scheduleId || !state.intakeSessionId) return { status: 'disabled', reason: 'schedule-not-configured' };
    if (!input || input.scheduleId !== state.scheduleId || input.sessionId !== state.intakeSessionId
      || typeof input.messageId !== 'string' || !input.messageId.trim()
      || typeof input.scheduledAt !== 'string' || !Number.isFinite(Date.parse(input.scheduledAt))) return { status: 'blocked', reason: 'schedule-delivery-binding-invalid' };
    const schedule = scheduleProvider();
    if (!schedule || typeof schedule.catalog !== 'function') return { status: 'blocked', reason: 'schedule-service-unavailable' };
    const catalog = await schedule.catalog();
    assertCurrent();
    const latestState = getState();
    if (!sameBinding(state, latestState) || !latestState.enabled || latestState.intakeSessionId !== state.intakeSessionId) {
      return { status: 'stale', reason: 'schedule-binding-changed' };
    }
    if (!Array.isArray(catalog)) return { status: 'blocked', reason: 'schedule-catalog-invalid' };
    const current = catalog.find((item) => {
      const deliveries = Array.isArray(item.lastDelivery) ? item.lastDelivery : [item.lastDelivery];
      return item.id === state.scheduleId && item.sessionId === state.intakeSessionId && item.status === 'active'
        && deliveries.some((delivery) => delivery?.messageId === input.messageId && delivery?.scheduledAt === input.scheduledAt);
    });
    const occurrenceId = createHash('sha256').update(`${state.scheduleId}:${input.messageId}`).digest('hex');
    if (!current) {
      store.db.prepare(`INSERT INTO workbench_ceo_schedule_occurrences(occurrence_id,schedule_id,delivery_message_id,scheduled_at,status,created_at,updated_at)
        VALUES(?,?,?,?,'stale',?,?) ON CONFLICT(occurrence_id) DO NOTHING`)
        .run(occurrenceId, state.scheduleId, input.messageId, input.scheduledAt, new Date().toISOString(), new Date().toISOString());
      return { status: 'stale', occurrenceId };
    }
    if (expectedBusinessFingerprint !== null && getBusinessFingerprint() !== expectedBusinessFingerprint) {
      return { status: 'stale', reason: 'schedule-business-state-changed', occurrenceId };
    }
    assertCurrent();
    const prior = store.db.prepare('SELECT status,patrol_id AS patrolId FROM workbench_ceo_schedule_occurrences WHERE occurrence_id=?').get(occurrenceId);
    if (prior) return { status: prior.status === 'processed' ? 'duplicate' : prior.status, occurrenceId, patrolId: prior.patrolId };
    const unknown = store.db.prepare(`SELECT occurrence_id AS occurrenceId FROM workbench_ceo_schedule_occurrences
      WHERE schedule_id=? AND status='processing' AND admission_unknown=1 LIMIT 1`).get(state.scheduleId);
    if (unknown) return { status: 'duplicate', reason: 'business-change-in-progress', occurrenceId: unknown.occurrenceId };
    const accepted = store.db.prepare("SELECT COUNT(*) AS count FROM workbench_ceo_schedule_occurrences WHERE schedule_id=? AND (status='processing' OR status='processed' AND patrol_id IS NOT NULL)")
      .get(state.scheduleId).count;
    if (!Number.isSafeInteger(state.maxOccurrences) || accepted >= state.maxOccurrences) {
      try { await disable(); } catch {}
      return { status: 'budget-exhausted', occurrenceId };
    }
    const now = new Date().toISOString();
    let reserved;
    try {
      reserved = store.db.prepare(`INSERT INTO workbench_ceo_schedule_occurrences
        (occurrence_id,schedule_id,delivery_message_id,scheduled_at,status,business_fingerprint,created_at,updated_at)
        VALUES(?,?,?,?,'processing',?,?,?) ON CONFLICT(occurrence_id) DO NOTHING`)
        .run(occurrenceId, state.scheduleId, input.messageId, input.scheduledAt, expectedBusinessFingerprint, now, now);
    } catch (error) {
      const competing = store.db.prepare(`SELECT occurrence_id AS occurrenceId FROM workbench_ceo_schedule_occurrences
        WHERE schedule_id=? AND status='processing' AND (admission_unknown=1 OR (? IS NOT NULL AND business_fingerprint IS NOT NULL))
        LIMIT 1`).get(state.scheduleId, expectedBusinessFingerprint);
      if (!competing) throw error;
      return { status: 'duplicate', reason: 'business-change-in-progress', occurrenceId: competing.occurrenceId };
    }
    if (Number(reserved.changes) !== 1) return { status: 'duplicate', occurrenceId };
    try {
      if (state.controlledGrantId) {
        if (typeof enqueueControlledPatrol !== 'function') throw new Error('ceo-controlled-patrol-unavailable');
        assertCurrent();
        const assertAdmissionCurrent = () => {
          if (expectedBusinessFingerprint !== null
            && (!sameBinding(state, getState()) || getBusinessFingerprint() !== expectedBusinessFingerprint)) {
            throw new Error('schedule-business-state-changed');
          }
        };
        const result = await enqueueControlledPatrol({ occurrenceId, scheduleId: state.scheduleId, scheduledAt: input.scheduledAt },
          { assertCurrent, assertAdmissionCurrent, businessFingerprint: expectedBusinessFingerprint });
        if (!result || typeof result.status !== 'string') throw new Error('ceo-controlled-patrol-result-invalid');
        if (expectedBusinessFingerprint !== null && ['duplicate','outcome_unknown'].includes(result.status)
          && result.grantId === state.controlledGrantId && result.occurrenceId === occurrenceId
          && typeof result.sharedOccurrenceId === 'string' && result.sharedOccurrenceId && result.sharedOccurrenceId !== occurrenceId) {
          store.transaction(() => {
            const linked = store.db.prepare(`UPDATE workbench_ceo_schedule_occurrences SET status='processed',shared_occurrence_id=?,updated_at=?
              WHERE occurrence_id=? AND status='processing' AND business_fingerprint=? AND patrol_id IS NULL`)
              .run(result.sharedOccurrenceId, new Date().toISOString(), occurrenceId, expectedBusinessFingerprint);
            if (Number(linked.changes) !== 1) throw new Error('schedule-occurrence-claim-lost');
            let currentFingerprint;
            try { currentFingerprint = getBusinessFingerprint(); } catch { /* Keep the verified link if the current fingerprint cannot be read. */ }
            if (currentFingerprint === expectedBusinessFingerprint && sameBinding(state, getState())) {
              updateBusinessFingerprint(state, expectedBusinessFingerprint);
            }
          });
          return result;
        }
        if (result.status === 'blocked' && ['ceo-controlled-project-busy','schedule-business-state-changed'].includes(result.reason)) {
          store.db.prepare("UPDATE workbench_ceo_schedule_occurrences SET status='failed',updated_at=? WHERE occurrence_id=? AND status='processing'")
            .run(new Date().toISOString(), occurrenceId);
          return { status: 'blocked', occurrenceId, reason: result.reason };
        }
        if (result.status === 'blocked' && result.reason === 'schedule-intake-lifecycle-invalid') {
          store.db.prepare("UPDATE workbench_ceo_schedule_occurrences SET status='failed',updated_at=? WHERE occurrence_id=? AND status='processing'")
            .run(new Date().toISOString(), occurrenceId);
          return { status: 'blocked', occurrenceId, reason: result.reason };
        }
        const handoffId = result.handoff?.id;
        const persistedHandoff = typeof handoffId === 'string' ? store.getHandoff?.(handoffId) : null;
        if (result.status !== 'queued' || result.occurrenceId !== occurrenceId || result.grantId !== state.controlledGrantId
          || !persistedHandoff || persistedHandoff.id !== handoffId) {
          store.db.prepare("UPDATE workbench_ceo_schedule_occurrences SET admission_unknown=1,updated_at=? WHERE occurrence_id=? AND status='processing'")
            .run(new Date().toISOString(), occurrenceId);
          return { status: result.status === 'duplicate' ? 'duplicate' : 'outcome_unknown', occurrenceId,
            reason: result.reason ?? 'controlled-admission-unverified' };
        }
        if (expectedBusinessFingerprint === null) {
          store.db.prepare("UPDATE workbench_ceo_schedule_occurrences SET status='processed',patrol_id=?,updated_at=? WHERE occurrence_id=? AND status='processing'")
            .run(handoffId, new Date().toISOString(), occurrenceId);
        }
        if (accepted + 1 >= state.maxOccurrences) { try { await disable(); } catch {} }
        return { status: 'queued', occurrenceId, patrolId: handoffId, handoff: persistedHandoff, grantId: result.grantId };
      }
      if (typeof enqueuePatrol !== 'function') throw new Error('ceo-schedule-patrol-enqueue-unavailable');
      const patrol = await enqueuePatrol({ occurrenceId, scheduleId: state.scheduleId, scheduledAt: input.scheduledAt });
      if (!patrol || typeof patrol.id !== 'string') throw new Error('ceo-schedule-patrol-handoff-invalid');
      if (expectedBusinessFingerprint === null) {
        store.db.prepare("UPDATE workbench_ceo_schedule_occurrences SET status='processed',patrol_id=?,updated_at=? WHERE occurrence_id=? AND status='processing'")
          .run(patrol.id, new Date().toISOString(), occurrenceId);
      }
      if (accepted + 1 >= state.maxOccurrences) {
        try { await disable(); } catch {}
      }
      return { status: 'processed', occurrenceId, patrolId: patrol.id };
    } catch (error) {
      if (error?.code === 'SCHEDULE_INTAKE_LIFECYCLE') {
        store.db.prepare("UPDATE workbench_ceo_schedule_occurrences SET status='failed',updated_at=? WHERE occurrence_id=? AND status='processing'")
          .run(new Date().toISOString(), occurrenceId);
      } else {
        store.db.prepare("UPDATE workbench_ceo_schedule_occurrences SET admission_unknown=1,updated_at=? WHERE occurrence_id=? AND status='processing'")
          .run(new Date().toISOString(), occurrenceId);
      }
      throw error;
    }
  }

  async function runManualTick() {
    return runPatrol();
  }

  const readOccurrenceBusinessFingerprint = ({ occurrenceId, scheduleId, scheduledAt }) => store.db.prepare(`SELECT business_fingerprint AS fingerprint
    FROM workbench_ceo_schedule_occurrences WHERE occurrence_id=? AND schedule_id=? AND scheduled_at=? AND shared_occurrence_id IS NULL`)
    .get(occurrenceId, scheduleId, scheduledAt)?.fingerprint ?? null;

  return Object.freeze({ getState, createSchedule, acceptScheduledDelivery, acceptLatestScheduledDelivery, readOccurrenceBusinessFingerprint,
    acceptScheduledMessage, recordIntakeDenied, listRecentIntakeReceipts, disable, runManualTick });
}
