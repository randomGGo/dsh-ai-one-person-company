import { createHash } from 'node:crypto';

const STATE = 'workbench_archive_health_state';
const FINDINGS = 'workbench_archive_health_findings';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const VALID_STATUS = new Set(['idle', 'running', 'passed', 'issues', 'incomplete', 'failed']);

const iso = (value) => value == null ? null : new Date(value).toISOString();
const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
function uuidFrom(value) {
  const bytes = Buffer.from(digest(value).slice(0, 32), 'hex');
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function safeError(error) {
  const code = typeof error?.code === 'string' ? error.code : typeof error?.message === 'string' ? error.message : '';
  return /^[a-z0-9][a-z0-9-]{0,79}$/.test(code) ? code : 'archive-health-check-failed';
}
function normalizeIssue(bindingId, issue) {
  if (!issue || typeof issue !== 'object' || typeof issue.code !== 'string' || typeof issue.path !== 'string'
    || typeof issue.message !== 'string' || !issue.code.trim() || !issue.path.trim() || !issue.message.trim()) {
    throw new Error('archive-health-issue-invalid');
  }
  const code = issue.code.trim().slice(0, 120);
  const path = issue.path.trim().slice(0, 1000);
  const message = issue.message.trim().slice(0, 2000);
  const identity = typeof issue.identity === 'string' && issue.identity.trim()
    ? issue.identity.trim().slice(0, 1200) : `finding:${code}:${path}`;
  return { id: digest(JSON.stringify([bindingId, code, path, identity])), code, path, message, identity };
}

function legacyIdentity(code, path, message) {
  const match = code === 'broken-link' && /^未找到相对链接目标 (.+)。$/u.exec(message);
  return match ? `targets:${match[1]}` : `finding:${code}:${path}`;
}

export function createArchiveHealth({ store, archiveWorkspace, scan, dispatch, now = Date.now, schema = 'main' } = {}) {
  if (!store?.db || typeof store.transaction !== 'function' || typeof archiveWorkspace?.getArchiveLocation !== 'function'
    || typeof scan !== 'function' || typeof dispatch !== 'function' || typeof now !== 'function') {
    throw new Error('archive-health-dependencies-invalid');
  }
  if (schema !== 'main' && schema !== 'archive_governance') throw new Error('archive-health-schema-invalid');
  const stateTable = `${schema}.${STATE}`;
  const findingsTable = `${schema}.${FINDINGS}`;
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${stateTable} (
    binding_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
    status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','running','passed','issues','incomplete','failed')),
    last_checked_at TEXT,
    next_check_at TEXT,
    error TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ${findingsTable} (
    id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL,
    code TEXT NOT NULL,
    path TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','resolved')),
    handoff_id TEXT,
    dispatch_request_id TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    resolved_at TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ${schema}.workbench_archive_health_findings_open
    ON ${FINDINGS}(binding_id,status,handoff_id);`);

  let closed = false;
  let timer = null;
  let inFlight = null;
  let inFlightBinding = null;

  const stateRow = (bindingId) => store.db.prepare(`SELECT * FROM ${stateTable} WHERE binding_id=?`).get(bindingId);
  const ensureState = (bindingId, at = iso(now())) => store.db.prepare(`INSERT INTO ${stateTable}
    (binding_id,enabled,status,last_checked_at,next_check_at,error,updated_at) VALUES(?,0,'idle',NULL,NULL,NULL,?) ON CONFLICT(binding_id) DO NOTHING`).run(bindingId, at);
  const activeLocation = async (bindingId) => {
    const location = await archiveWorkspace.getArchiveLocation();
    if (!location?.identityValid || location.accessDenied || !bindingId || location.bindingId !== bindingId) {
      throw new Error('archive-health-binding-stale');
    }
    return location;
  };
  const publicState = (bindingId, row, includeRunning = true) => {
    const findings = bindingId ? store.db.prepare(`SELECT id,code,path,message,handoff_id AS handoffId FROM ${findingsTable}
      WHERE binding_id=? AND status='open' ORDER BY first_seen_at,id`).all(bindingId) : [];
    return {
      bindingId: bindingId ?? null,
      enabled: row?.enabled === 1,
      status: includeRunning && inFlight && inFlightBinding === bindingId ? 'running' : VALID_STATUS.has(row?.status) ? row.status : 'idle',
      lastCheckedAt: row?.last_checked_at ?? null,
      nextCheckAt: row?.next_check_at ?? null,
      issues: findings,
      error: row?.error ?? null,
    };
  };
  const currentPublicState = async () => {
    const location = await archiveWorkspace.getArchiveLocation();
    const bindingId = location?.bindingId ?? null;
    const row = bindingId ? stateRow(bindingId) : null;
    return publicState(bindingId, row);
  };
  const bindingStillCurrent = async (bindingId) => {
    if (closed) return false;
    const location = await archiveWorkspace.getArchiveLocation();
    return location?.identityValid === true && !location.accessDenied && location.bindingId === bindingId;
  };

  async function performRun(bindingId, manual) {
    if (closed) return currentPublicState();
    const location = await activeLocation(bindingId);
    if (closed) return currentPublicState();
    let prior = stateRow(bindingId);
    if (!manual && (!prior?.enabled || (prior.next_check_at && Date.parse(prior.next_check_at) > now()))) return publicState(bindingId, prior, false);
    let result;
    try {
      result = await scan(bindingId);
      if (!result || !Array.isArray(result.issues)) throw new Error('archive-health-scan-result-invalid');
      result = { ...result, issues: result.issues.map((issue) => normalizeIssue(bindingId, issue)) };
    } catch (error) {
      if (closed || !await bindingStillCurrent(bindingId)) return currentPublicState();
      const checkedAt = iso(now());
      const code = safeError(error);
      store.transaction(() => {
        ensureState(bindingId, checkedAt);
        store.db.prepare(`UPDATE ${stateTable} SET status='failed',last_checked_at=?,next_check_at=?,error=?,updated_at=? WHERE binding_id=?`)
          .run(checkedAt, stateRow(bindingId)?.enabled === 1 ? iso(now() + HOUR) : null, code, checkedAt, bindingId);
      });
      return publicState(bindingId, stateRow(bindingId), false);
    }

    if (closed || !await bindingStillCurrent(bindingId)) return currentPublicState();
    const checkedAt = iso(now());
    const complete = result.incomplete !== true;
    const currentIds = new Set(result.issues.map((issue) => issue.id));
    let openRows;
    store.transaction(() => {
      ensureState(bindingId, checkedAt);
      for (const issue of result.issues) {
        const oldRows = store.db.prepare(`SELECT id,code,path,message,handoff_id,dispatch_request_id FROM ${findingsTable}
          WHERE binding_id=? AND code=? AND path=? AND status='open' AND id<>?`)
          .all(bindingId, issue.code, issue.path, issue.id)
          .filter((row) => legacyIdentity(row.code, row.path, row.message) === issue.identity);
        const existing = store.db.prepare(`SELECT handoff_id,dispatch_request_id FROM ${findingsTable} WHERE id=?`).get(issue.id);
        store.db.prepare(`INSERT INTO ${findingsTable}
          (id,binding_id,code,path,message,status,handoff_id,dispatch_request_id,first_seen_at,last_seen_at,resolved_at)
          VALUES(?,?,?,?,?,'open',NULL,NULL,?,?,NULL)
          ON CONFLICT(id) DO UPDATE SET code=excluded.code,path=excluded.path,message=excluded.message,status='open',last_seen_at=excluded.last_seen_at,resolved_at=NULL`)
          .run(issue.id, bindingId, issue.code, issue.path, issue.message, checkedAt, checkedAt);
        if (!existing?.handoff_id && oldRows.some((row) => row.handoff_id)) {
          const prior = oldRows.find((row) => row.handoff_id);
          store.db.prepare(`UPDATE ${findingsTable} SET handoff_id=?,dispatch_request_id=? WHERE id=?`)
            .run(prior.handoff_id, prior.dispatch_request_id, issue.id);
        }
        for (const old of oldRows) store.db.prepare(`UPDATE ${findingsTable} SET status='resolved',resolved_at=? WHERE id=?`)
          .run(checkedAt, old.id);
      }
      if (complete) {
        const existing = store.db.prepare(`SELECT id FROM ${findingsTable} WHERE binding_id=? AND status='open'`).all(bindingId);
        for (const item of existing) if (!currentIds.has(item.id)) {
          store.db.prepare(`UPDATE ${findingsTable} SET status='resolved',resolved_at=? WHERE id=?`).run(checkedAt, item.id);
        }
      }
      const status = result.incomplete === true ? 'incomplete' : result.issues.length ? 'issues' : 'passed';
      const next = iso(now() + (complete ? DAY : HOUR));
      store.db.prepare(`UPDATE ${stateTable} SET status=?,last_checked_at=?,next_check_at=?,error=NULL,updated_at=? WHERE binding_id=?`)
        .run(status, checkedAt, stateRow(bindingId)?.enabled === 1 ? next : null, checkedAt, bindingId);
      openRows = store.db.prepare(`SELECT id,code,path,message FROM ${findingsTable}
        WHERE binding_id=? AND status='open' AND handoff_id IS NULL ORDER BY first_seen_at,id`).all(bindingId);
    });

    prior = stateRow(bindingId);
    if (openRows.length && prior?.enabled === 1 && await bindingStillCurrent(bindingId) && stateRow(bindingId)?.enabled === 1) {
      const issueIds = openRows.map((item) => item.id);
      const requestId = uuidFrom(`archive-health-dispatch:v1\n${bindingId}\n${issueIds.join('\n')}`);
      try {
        let callbackHandoffId = null;
        const onCreated = (handoffId) => {
          if (!store.db.isTransaction || typeof handoffId !== 'string' || !handoffId.trim() || callbackHandoffId) {
            throw new Error('archive-health-dispatch-transaction-invalid');
          }
          callbackHandoffId = handoffId;
          for (const item of openRows) store.db.prepare(`UPDATE ${findingsTable} SET handoff_id=?,dispatch_request_id=?
            WHERE id=? AND binding_id=? AND status='open' AND handoff_id IS NULL`)
            .run(handoffId, requestId, item.id, bindingId);
          store.db.prepare(`UPDATE ${stateTable} SET error=NULL,updated_at=? WHERE binding_id=?`).run(iso(now()), bindingId);
        };
        const receipt = dispatch({ bindingId, issueIds, issues: openRows, requestId, onCreated });
        if (receipt && typeof receipt.then === 'function') throw new Error('archive-health-dispatch-must-be-synchronous');
        if (closed || !await bindingStillCurrent(bindingId)) return currentPublicState();
        if (receipt?.handoffId) {
          if (callbackHandoffId !== receipt.handoffId) throw new Error('archive-health-dispatch-receipt-invalid');
        } else if (callbackHandoffId) {
          throw new Error('archive-health-dispatch-receipt-invalid');
        } else {
          const retriedAt = iso(now());
          store.transaction(() => store.db.prepare(`UPDATE ${stateTable} SET next_check_at=?,error='archive-agent-unavailable',updated_at=? WHERE binding_id=?`)
            .run(iso(now() + HOUR), retriedAt, bindingId));
        }
      } catch (error) {
        if (!closed && await bindingStillCurrent(bindingId)) {
          const failedAt = iso(now());
          store.transaction(() => store.db.prepare(`UPDATE ${stateTable} SET next_check_at=?,error=?,updated_at=? WHERE binding_id=?`)
            .run(iso(now() + HOUR), safeError(error), failedAt, bindingId));
        }
      }
    }
    return publicState(bindingId, stateRow(bindingId), false);
  }

  function run(bindingId, { manual = true } = {}) {
    if (typeof bindingId !== 'string' || !bindingId.trim()) return Promise.reject(new Error('archive-health-binding-invalid'));
    if (closed) return currentPublicState();
    if (inFlight) {
      if (inFlightBinding !== bindingId) return Promise.reject(new Error('archive-health-check-running'));
      return inFlight;
    }
    inFlightBinding = bindingId;
    inFlight = performRun(bindingId, manual).finally(() => { inFlight = null; inFlightBinding = null; });
    return inFlight;
  }

  return Object.freeze({
    async getState() { return currentPublicState(); },
    async configure({ bindingId, enabled } = {}) {
      if (typeof enabled !== 'boolean' || typeof bindingId !== 'string' || !bindingId.trim()) throw new Error('archive-health-configuration-invalid');
      if (closed) throw new Error('archive-health-closed');
      await activeLocation(bindingId);
      if (closed) throw new Error('archive-health-closed');
      const at = iso(now());
      store.transaction(() => {
        ensureState(bindingId, at);
        store.db.prepare(`UPDATE ${stateTable} SET enabled=?,next_check_at=?,error=NULL,updated_at=? WHERE binding_id=?`)
          .run(enabled ? 1 : 0, enabled ? at : null, at, bindingId);
      });
      return publicState(bindingId, stateRow(bindingId));
    },
    run,
    start() {
      if (closed) throw new Error('archive-health-closed');
      if (timer) return;
      const tick = async () => {
        if (closed || inFlight) return;
        const location = await archiveWorkspace.getArchiveLocation();
        const bindingId = location?.bindingId;
        if (!bindingId || !location.identityValid || location.accessDenied) return;
        const row = stateRow(bindingId);
        if (row?.enabled !== 1 || (row.next_check_at && Date.parse(row.next_check_at) > now())) return;
        await run(bindingId, { manual: false }).catch(() => {});
      };
      void tick().catch(() => {});
      timer = setInterval(() => { void tick().catch(() => {}); }, HOUR);
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = null;
      await inFlight?.catch(() => {});
    },
  });
}
