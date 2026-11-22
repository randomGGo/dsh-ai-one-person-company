const SCHEMA = `
  CREATE TABLE IF NOT EXISTS workbench_ceo_lifecycle_patrol (
    slot INTEGER PRIMARY KEY CHECK (slot=1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
    interval_minutes INTEGER NOT NULL CHECK (interval_minutes IN (30,60)),
    grant_id TEXT,
    updated_at TEXT NOT NULL,
    last_business_fingerprint TEXT,
    last_check_at TEXT,
    last_outcome TEXT,
    last_reason TEXT,
    last_occurrence_id TEXT,
    stopped_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_ceo_lifecycle_checks (
    id INTEGER PRIMARY KEY,
    grant_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('startup','interval')),
    checked_at TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT,
    related_occurrence_id TEXT,
    delayed_intervals INTEGER NOT NULL CHECK (delayed_intervals >= 0)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_ceo_lifecycle_checks_grant
    ON workbench_ceo_lifecycle_checks(grant_id, id DESC);
`;

const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

export function createCeoLifecyclePatrol({ store, getGrant, getBusinessFingerprint, runControlledTick,
  isOwnerAction, now = Date.now, monotonicNow = () => performance.now(),
  schedule = (fn, ms) => setInterval(fn, ms), cancelSchedule = (handle) => clearInterval(handle) } = {}) {
  if (!store?.db || typeof store.transaction !== 'function' || typeof getGrant !== 'function' || typeof getBusinessFingerprint !== 'function'
    || typeof runControlledTick !== 'function' || typeof isOwnerAction !== 'function'
    || typeof now !== 'function' || typeof monotonicNow !== 'function'
    || typeof schedule !== 'function' || typeof cancelSchedule !== 'function') {
    throw new Error('ceo-lifecycle-patrol-dependencies-invalid');
  }
  store.db.exec(SCHEMA);
  if (!store.db.prepare('PRAGMA table_info(workbench_ceo_lifecycle_patrol)').all()
    .some((column) => column.name === 'last_occurrence_id')) {
    store.db.exec('ALTER TABLE workbench_ceo_lifecycle_patrol ADD COLUMN last_occurrence_id TEXT');
  }
  store.db.prepare(`INSERT INTO workbench_ceo_lifecycle_patrol
    (slot,enabled,interval_minutes,grant_id,updated_at) VALUES(1,0,60,NULL,?) ON CONFLICT(slot) DO NOTHING`)
    .run(new Date(now()).toISOString());

  let active = false;
  let disposed = false;
  let generation = 0;
  let timer = null;
  let inFlight = null;

  const readRow = () => store.db.prepare(`SELECT enabled,interval_minutes AS intervalMinutes,grant_id AS grantId,
    updated_at AS updatedAt,last_business_fingerprint AS lastBusinessFingerprint,last_check_at AS lastCheckAt,
    last_outcome AS lastOutcome,last_reason AS lastReason,last_occurrence_id AS lastOccurrenceId,stopped_at AS stoppedAt
    FROM workbench_ceo_lifecycle_patrol WHERE slot=1`).get();
  const getState = () => {
    const row = readRow();
    const recentChecks = row.grantId ? store.db.prepare(`SELECT id,trigger,checked_at AS checkedAt,outcome,reason,
      related_occurrence_id AS relatedOccurrenceId,delayed_intervals AS delayedIntervals
      FROM workbench_ceo_lifecycle_checks WHERE grant_id=? ORDER BY id DESC LIMIT 12`).all(row.grantId) : [];
    return { enabled: row.enabled === 1, intervalMinutes: row.intervalMinutes, grantId: row.grantId ?? null,
      lastCheckAt: row.lastCheckAt ?? null, lastOutcome: row.lastOutcome ?? null,
      lastReason: row.lastReason ?? null, stoppedAt: row.stoppedAt ?? null, running: active, recentChecks };
  };
  const getExecutionBinding = () => {
    const row = readRow();
    return active && row.enabled === 1 && row.grantId
      ? { enabled: true, grantId: row.grantId, updatedAt: row.updatedAt } : null;
  };
  function recordCheck({ state, trigger, delayedIntervals, result, fingerprint = null }) {
    const checkedAt = new Date(now()).toISOString();
    const outcome = result.status ?? 'unknown';
    const reason = typeof result.reason === 'string' && /^[a-z][a-z0-9-]{0,119}$/u.test(result.reason)
      ? result.reason : outcome === 'failed' ? 'ceo-lifecycle-patrol-failed' : null;
    const relatedOccurrenceId = result.sharedOccurrenceId ?? result.activeOccurrenceId ?? result.occurrenceId
      ?? (outcome === 'unchanged' ? state.lastOccurrenceId : null);
    store.transaction(() => {
      store.db.prepare(`INSERT INTO workbench_ceo_lifecycle_checks
        (grant_id,trigger,checked_at,outcome,reason,related_occurrence_id,delayed_intervals) VALUES(?,?,?,?,?,?,?)`)
        .run(state.grantId, trigger, checkedAt, outcome, reason, relatedOccurrenceId, delayedIntervals);
      if (outcome !== 'skipped') {
        store.db.prepare(`UPDATE workbench_ceo_lifecycle_patrol SET last_check_at=?,last_outcome=?,last_reason=?,
          last_occurrence_id=CASE WHEN ? IS NULL THEN last_occurrence_id ELSE ? END,
          last_business_fingerprint=COALESCE(?,last_business_fingerprint) WHERE slot=1`)
          .run(checkedAt, outcome, reason, fingerprint, relatedOccurrenceId, fingerprint);
      }
    });
    return result;
  }

  function stopTimer() {
    if (timer !== null) cancelSchedule(timer);
    timer = null;
  }

  function current(generationAtStart, updatedAt) {
    const row = readRow();
    return active && !disposed && generation === generationAtStart && row.enabled === 1
      && row.updatedAt === updatedAt && Boolean(row.grantId);
  }

  async function runCheck(trigger, generationAtStart, updatedAt, delayedIntervals = 0) {
    if (!current(generationAtStart, updatedAt)) return { status: 'cancelled' };
    const state = readRow();
    const finish = (result, fingerprint = null) => current(generationAtStart, updatedAt)
      ? recordCheck({ state, trigger, delayedIntervals, result, fingerprint }) : { status: 'cancelled' };
    if (inFlight) return finish({ status: 'skipped', reason: 'lifecycle-patrol-in-flight' });
    const operation = (async () => {
      const grant = getGrant(state.grantId);
      if (!grant || grant.status !== 'active'
        || grant.revokedAt || now() >= grant.expiresAt || grant.patrols >= grant.maxPatrols
        || grant.modelRequests >= grant.maxModelRequests) {
        return finish({ status: 'blocked', reason: 'ceo-lifecycle-authorization-or-budget-unavailable' });
      }
      let fingerprint;
      try { fingerprint = getBusinessFingerprint(); } catch { fingerprint = null; }
      if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
        return finish({ status: 'blocked', reason: 'ceo-lifecycle-business-fingerprint-unavailable' });
      }
      if (!current(generationAtStart, updatedAt)) return { status: 'cancelled' };
      if (fingerprint === state.lastBusinessFingerprint) return finish({ status: 'unchanged' });
      const assertCurrent = () => {
        if (!current(generationAtStart, updatedAt)) throw new Error('ceo-lifecycle-patrol-stopped');
      };
      let result;
      try {
        result = await runControlledTick({ trigger, businessFingerprint: fingerprint,
          scheduledAt: new Date(now()).toISOString(), assertCurrent, assertAdmissionCurrent: () => {
            if (getBusinessFingerprint() !== fingerprint) throw new Error('ceo-lifecycle-business-state-changed');
          } });
      } catch (error) {
        return finish({ status: 'failed', reason: error?.message ?? 'ceo-lifecycle-patrol-failed' });
      }
      const outcome = result?.status ?? 'unknown';
      const accepted = ['queued', 'duplicate', 'outcome_unknown'].includes(outcome);
      return finish(result ?? { status: 'unknown' }, accepted ? fingerprint : null);
    })();
    inFlight = operation;
    try { return await operation; }
    finally { if (inFlight === operation) inFlight = null; }
  }

  function arm({ startup = false } = {}) {
    stopTimer();
    const row = readRow();
    if (!active || disposed || row.enabled !== 1 || !row.grantId) return;
    const generationAtStart = generation;
    const updatedAt = row.updatedAt;
    const intervalMs = row.intervalMinutes * 60 * 1000;
    let nextDue = monotonicNow() + intervalMs;
    timer = schedule(() => {
      const observedAt = monotonicNow();
      const delayedIntervals = Math.max(0, Math.floor((observedAt - nextDue) / intervalMs));
      nextDue = observedAt + intervalMs;
      void runCheck('interval', generationAtStart, updatedAt, delayedIntervals);
    }, intervalMs);
    if (startup) void runCheck('startup', generationAtStart, updatedAt);
  }

  function configure(input) {
    let actor;
    try { actor = isOwnerAction(); } catch { actor = null; }
    if (!actor?.authorized || typeof actor.actorId !== 'string' || !actor.actorId.trim()) {
      throw new Error('ceo-lifecycle-patrol-owner-required');
    }
    if (!isRecord(input) || Reflect.ownKeys(input).some((key) => !['enabled','intervalMinutes','grantId'].includes(key))
      || typeof input.enabled !== 'boolean' || ![30, 60].includes(input.intervalMinutes)
      || (input.grantId !== null && (typeof input.grantId !== 'string' || !input.grantId.trim() || input.grantId.length > 80))) {
      throw new Error('ceo-lifecycle-patrol-configuration-invalid');
    }
    const grantId = input.grantId?.trim() ?? null;
    if (input.enabled) {
      const grant = grantId ? getGrant(grantId) : null;
      if (!grant || grant.status !== 'active' || grant.revokedAt || now() >= grant.expiresAt
        || grant.patrols >= grant.maxPatrols || grant.modelRequests >= grant.maxModelRequests) {
        throw new Error('ceo-lifecycle-patrol-active-grant-required');
      }
    }
    const prior = readRow();
    if (prior.enabled === Number(input.enabled) && prior.intervalMinutes === input.intervalMinutes && prior.grantId === grantId) {
      return getState();
    }
    const updatedAt = new Date(now()).toISOString();
    const sameGrant = prior.grantId === grantId;
    store.db.prepare(`UPDATE workbench_ceo_lifecycle_patrol SET enabled=?,interval_minutes=?,grant_id=?,updated_at=?,stopped_at=NULL,
      last_business_fingerprint=?,last_check_at=?,last_outcome=?,last_reason=?,last_occurrence_id=? WHERE slot=1`)
      .run(Number(input.enabled), input.intervalMinutes, grantId, updatedAt,
        sameGrant ? prior.lastBusinessFingerprint : null, sameGrant ? prior.lastCheckAt : null,
        sameGrant ? prior.lastOutcome : null, sameGrant ? prior.lastReason : null, sameGrant ? prior.lastOccurrenceId : null);
    generation += 1;
    if (!input.enabled) stopTimer();
    else if (active && !disposed) arm();
    return getState();
  }

  async function start() {
    if (disposed) return getState();
    if (active) return getState();
    active = true;
    generation += 1;
    arm({ startup: true });
    return getState();
  }

  async function stop() {
    if (disposed) return;
    active = false;
    generation += 1;
    stopTimer();
    if (inFlight) await inFlight;
    store.db.prepare('UPDATE workbench_ceo_lifecycle_patrol SET stopped_at=? WHERE slot=1')
      .run(new Date(now()).toISOString());
  }

  async function dispose() {
    if (disposed) return;
    await stop();
    disposed = true;
  }

  return Object.freeze({ getState, getExecutionBinding, isChecking: () => inFlight !== null, configure, start, stop, dispose });
}
