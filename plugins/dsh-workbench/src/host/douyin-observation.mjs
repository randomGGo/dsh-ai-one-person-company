import { createHash, randomUUID } from 'node:crypto';
import { DOUYIN_AUDIENCE_METRICS, DOUYIN_PROJECT_METRICS, DOUYIN_WORK_METRICS, isDouyinReleaseTime, latestThreeDouyinWorks, sameObservedWork, verifiedLatestThreeDouyinWorks } from '../shared/douyin-observation.mjs';
import { ensureIndexDefinition } from './sqlite-schema-batch.mjs';

const AUTO_DAY_INDEX = "CREATE UNIQUE INDEX idx_workbench_preview_douyin_auto_day ON workbench_preview_douyin_sync_attempts(attempt_day,account_identity) WHERE attempt_kind='auto'";

const TABLES = `
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_accounts (
    account_identity TEXT PRIMARY KEY CHECK (length(trim(account_identity)) BETWEEN 1 AND 100),
    card_id TEXT,
    reader_scope TEXT NOT NULL,
    selected_work_json TEXT,
    tracking_enabled INTEGER NOT NULL CHECK (tracking_enabled IN (0,1)),
    last_attempt_day TEXT,
    last_status TEXT NOT NULL,
    last_success_at TEXT,
    last_snapshot_id TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
    next_allowed_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_preview_douyin_accounts_card ON workbench_preview_douyin_accounts(card_id,account_identity);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_preview_douyin_card_unique ON workbench_preview_douyin_accounts(card_id) WHERE card_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_probes (
    card_id TEXT PRIMARY KEY,
    account_identity TEXT,
    account_display_name TEXT,
    status TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_binding (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    account_identity TEXT NOT NULL CHECK (length(trim(account_identity)) BETWEEN 1 AND 100),
    selected_work_json TEXT,
    tracking_enabled INTEGER NOT NULL CHECK (tracking_enabled IN (0,1)),
    last_attempt_day TEXT,
    last_status TEXT NOT NULL,
    last_success_at TEXT,
    last_snapshot_id TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
    next_allowed_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_probe (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    account_identity TEXT,
    account_display_name TEXT,
    status TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_sync_attempts (
    attempt_id TEXT PRIMARY KEY,
    attempt_day TEXT NOT NULL,
    account_identity TEXT NOT NULL,
    attempt_kind TEXT NOT NULL CHECK (attempt_kind IN ('auto','manual')),
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    account_identity TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    audience_period TEXT NOT NULL,
    works_coverage TEXT NOT NULL,
    audience_json TEXT NOT NULL,
    works_json TEXT NOT NULL,
    quality TEXT NOT NULL CHECK (quality IN ('complete','partial')),
    created_at TEXT NOT NULL,
    source_json TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_preview_douyin_snapshots ON workbench_preview_douyin_snapshots(account_identity, observed_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_project_douyin_settings (
    card_id TEXT PRIMARY KEY REFERENCES workbench_cards(id),
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_project_douyin_accounts (
    card_id TEXT NOT NULL REFERENCES workbench_cards(id),
    account_identity TEXT NOT NULL,
    PRIMARY KEY(card_id,account_identity)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_handoff_drafts (
    draft_id TEXT PRIMARY KEY,
    account_identity TEXT NOT NULL,
    snapshot_id TEXT NOT NULL REFERENCES workbench_preview_douyin_snapshots(snapshot_id),
    work_key TEXT NOT NULL,
    draft_json TEXT NOT NULL,
    linked_handoff_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (snapshot_id, work_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_preview_douyin_trial_records (
    trial_id TEXT PRIMARY KEY,
    account_identity TEXT NOT NULL,
    trial_snapshot_id TEXT NOT NULL REFERENCES workbench_preview_douyin_snapshots(snapshot_id),
    baseline_snapshot_id TEXT REFERENCES workbench_preview_douyin_snapshots(snapshot_id),
    draft_id TEXT NOT NULL REFERENCES workbench_preview_douyin_handoff_drafts(draft_id),
    comparability TEXT NOT NULL CHECK (comparability IN ('comparable','baseline_missing','not_aligned')),
    record_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_preview_douyin_trials ON workbench_preview_douyin_trial_records(account_identity, created_at DESC);
`;

const AUDIENCE_KEYS = Object.keys(DOUYIN_AUDIENCE_METRICS);
const WORK_KEYS = Object.keys(DOUYIN_WORK_METRICS);
const LOCAL_SCOPES = { manual: 'manual-import', sample: 'sample-import' };
const SAMPLE_OBSERVATION = {
  sourceLabel: '演练样例：三步整理拍摄素材',
  observedAt: '2025-01-08T12:00:00+08:00',
  audiencePeriod: '2025-01-01 至 2025-01-07',
  audience: { totalFollowers: 128, netFollowerChange: 0 },
  works: [{ title: '三步整理拍摄素材（演练作品）', releaseDate: '2025-01-07', metrics: { playCount: 80, likeCount: 3, completionRate: 25 } }],
};

export function createDouyinObservationService({ store, reader, now = () => new Date() } = {}) {
  if (!store?.db || typeof store.transaction !== 'function') throw new Error('douyin-observation-store-required');
  if (!reader || (typeof reader !== 'function' && typeof reader.read !== 'function' && typeof reader.forAccount !== 'function')) throw new Error('douyin-observation-reader-required');
  store.transaction(() => {
    store.db.exec(TABLES);
    ensureIndexDefinition(store.db, 'idx_workbench_preview_douyin_auto_day', AUTO_DAY_INDEX);
  });
  if (!store.db.prepare('PRAGMA table_info(workbench_preview_douyin_snapshots)').all().some((column) => column.name === 'source_json')) {
    store.db.exec('ALTER TABLE workbench_preview_douyin_snapshots ADD COLUMN source_json TEXT');
  }
  migrateLegacyBinding();
  const inFlight = new Set();
  recoverInterruptedAttempts();

  function track(promise) {
    const pending = Promise.resolve(promise);
    inFlight.add(pending);
    pending.then(() => inFlight.delete(pending), () => inFlight.delete(pending));
    return pending;
  }

  function recoverInterruptedAttempts() {
    const interrupted = store.db.prepare("SELECT attempt_id,account_identity FROM workbench_preview_douyin_sync_attempts WHERE status='reading'").all();
    const probe = store.db.prepare("SELECT 1 FROM workbench_preview_douyin_probes WHERE status='reading' LIMIT 1").get();
    if (!interrupted.length && !probe) return;
    const at = now().toISOString();
    store.transaction(() => {
      store.db.prepare("UPDATE workbench_preview_douyin_sync_attempts SET status='interrupted',finished_at=? WHERE status='reading'").run(at);
      const affectedAccounts = [...new Set(interrupted.map((row) => row.account_identity))];
      for (const accountIdentity of affectedAccounts) store.db.prepare("UPDATE workbench_preview_douyin_accounts SET last_status='interrupted',failure_count=failure_count+1,next_allowed_at=?,updated_at=? WHERE account_identity=?")
        .run(new Date(now().getTime() + 15 * 60 * 1000).toISOString(), at, accountIdentity);
      store.db.prepare("UPDATE workbench_preview_douyin_probes SET account_identity=NULL,status='interrupted',observed_at=? WHERE status='reading'").run(at);
    });
  }

  function migrateLegacyBinding() {
    store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_preview_douyin_migrations (migration_id TEXT PRIMARY KEY) STRICT`);
    const accountColumns = new Set(store.db.prepare('PRAGMA table_info(workbench_preview_douyin_accounts)').all().map((column) => column.name));
    if (!accountColumns.has('reader_scope')) store.db.exec("ALTER TABLE workbench_preview_douyin_accounts ADD COLUMN reader_scope TEXT NOT NULL DEFAULT 'legacy'");
    const migrated = store.db.prepare("SELECT 1 FROM workbench_preview_douyin_migrations WHERE migration_id='singleton-binding-v1'").get();
    const legacy = migrated ? null : store.db.prepare('SELECT * FROM workbench_preview_douyin_binding WHERE singleton=1').get();
    if (legacy) {
      store.db.prepare(`INSERT OR IGNORE INTO workbench_preview_douyin_accounts
        (account_identity,card_id,reader_scope,selected_work_json,tracking_enabled,last_attempt_day,last_status,last_success_at,last_snapshot_id,failure_count,next_allowed_at,updated_at)
        VALUES (?,NULL,'legacy',?,?,?,?,?,?,?,?,?)`).run(legacy.account_identity, legacy.selected_work_json, legacy.tracking_enabled, legacy.last_attempt_day,
        legacy.last_status, legacy.last_success_at, legacy.last_snapshot_id, legacy.failure_count, legacy.next_allowed_at, legacy.updated_at);
      store.db.prepare("INSERT INTO workbench_preview_douyin_migrations (migration_id) VALUES ('singleton-binding-v1')").run();
    }
    if (!migrated) {
      const probe = store.db.prepare('SELECT * FROM workbench_preview_douyin_probe WHERE singleton=1').get();
      if (probe) store.db.prepare(`INSERT OR IGNORE INTO workbench_preview_douyin_probes
        (card_id,account_identity,account_display_name,status,observed_at) VALUES ('legacy',?,?,?,?)`)
        .run(probe.account_identity, probe.account_display_name, probe.status, probe.observed_at);
    }
    store.db.prepare("INSERT OR IGNORE INTO workbench_preview_douyin_migrations (migration_id) VALUES ('singleton-binding-v1')").run();
  }

  function listAccounts() {
    return store.db.prepare('SELECT * FROM workbench_preview_douyin_accounts ORDER BY card_id,account_identity').all().map(toBinding);
  }

  function getBinding(accountIdentity = null, cardId = null) {
    if (!accountIdentity && !cardId && store.db.prepare('SELECT COUNT(*) AS count FROM workbench_preview_douyin_accounts').get().count !== 1) return null;
    const row = accountIdentity ? store.db.prepare('SELECT * FROM workbench_preview_douyin_accounts WHERE account_identity=?').get(accountIdentity)
      : cardId ? store.db.prepare('SELECT * FROM workbench_preview_douyin_accounts WHERE card_id=?').get(cardId)
        : store.db.prepare('SELECT * FROM workbench_preview_douyin_accounts ORDER BY account_identity LIMIT 1').get();
    if (!row || (cardId && row.card_id !== cardId)) return null;
    return toBinding(row);
  }

  function getSnapshot(snapshotId) {
    const row = store.db.prepare('SELECT * FROM workbench_preview_douyin_snapshots WHERE snapshot_id=?').get(snapshotId);
    return row ? toSnapshot(row) : null;
  }

  function getState(accountIdentity = null, cardId = null) {
    const binding = getBinding(accountIdentity, cardId);
    const probeRow = store.db.prepare('SELECT * FROM workbench_preview_douyin_probes WHERE card_id=?').get(cardId ?? binding?.cardId ?? 'legacy');
    return {
      binding,
      accounts: listAccounts(),
      probe: probeRow ? { accountIdentity: probeRow.account_identity, accountDisplayName: probeRow.account_display_name, status: probeRow.status, observedAt: probeRow.observed_at } : null,
      latestSnapshot: binding ? listSnapshots(1, binding.accountIdentity)[0] ?? null : null,
      drafts: binding ? listVideoHandoffDrafts(binding.accountIdentity) : [],
    };
  }

  function listSnapshots(limit = 30, accountIdentity = null) {
    const boundedLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 30;
    const binding = getBinding(accountIdentity);
    if (!binding) return [];
    return store.db.prepare('SELECT * FROM workbench_preview_douyin_snapshots WHERE account_identity=? ORDER BY observed_at DESC, created_at DESC, rowid DESC LIMIT ?').all(binding.accountIdentity, boundedLimit).map(toSnapshot);
  }

  function importObservation(input) {
    if (!hasOnlyKeys(input, ['cardId', 'accountIdentity', 'kind', 'data'])
      || typeof input.kind !== 'string' || !Object.hasOwn(LOCAL_SCOPES, input.kind)
      || typeof input.cardId !== 'string' || !input.cardId.trim() || input.cardId.length > 80
      || (input.accountIdentity !== null && (typeof input.accountIdentity !== 'string' || !input.accountIdentity || input.accountIdentity.length > 100))
      || (input.kind === 'sample' && Object.hasOwn(input, 'data'))) throw new Error('douyin-import-input-invalid');
    const at = now().toISOString();
    const { label, observedAt, audiencePeriod, audience, works } = normalizeImportedObservation(
      input.kind === 'sample' ? SAMPLE_OBSERVATION : input.data, at,
    );
    return store.transaction(() => {
      const card = store.getCard(input.cardId);
      if (!card || card.deletedAt || !card.responsibleAgentId) throw new Error('douyin-import-card-required');
      const binding = getBinding(null, card.id);
      const localScope = LOCAL_SCOPES[input.kind];
      const localIdentity = `${localScope}:${card.id}`;
      const accountIdentity = binding?.accountIdentity ?? localIdentity;
      const digest = createHash('sha256').update(JSON.stringify([accountIdentity, input.kind, label, observedAt, audiencePeriod, audience, works])).digest('hex');
      const id = `import:${digest}`;
      if ((binding?.accountIdentity ?? null) !== input.accountIdentity) {
        // A response lost after creating the local binding can only replay that exact snapshot.
        const prior = input.accountIdentity === null && binding?.readerScope === localScope && accountIdentity === localIdentity ? getSnapshot(id) : null;
        if (prior) return { snapshot: prior, duplicate: true };
        throw new Error('douyin-import-binding-changed');
      }
      if ((isLocalScope(binding?.readerScope) && binding.readerScope !== localScope) || (input.kind === 'sample' && binding && binding.readerScope !== localScope)) {
        throw new Error('douyin-import-separate-sample-card');
      }
      if (!binding) {
        ensureNoActiveAttempt(null, card.id);
        store.db.prepare(`INSERT INTO workbench_preview_douyin_accounts
          (account_identity,card_id,reader_scope,tracking_enabled,last_status,updated_at)
          VALUES (?,?,?,0,'local_import',?)`).run(accountIdentity, card.id, localScope, at);
      }
      const source = { kind: input.kind, label, importedAt: at };
      const quality = AUDIENCE_KEYS.every((key) => Object.hasOwn(audience, key)) ? 'complete' : 'partial';
      const inserted = store.db.prepare(`INSERT INTO workbench_preview_douyin_snapshots
        (snapshot_id,account_identity,observed_at,audience_period,works_coverage,audience_json,works_json,quality,created_at,source_json)
        VALUES (?,?,?,?,'imported_rows_only',?,?,?,?,?) ON CONFLICT(snapshot_id) DO NOTHING`)
        .run(id, accountIdentity, observedAt, audiencePeriod, JSON.stringify(audience), JSON.stringify(works), quality, at, JSON.stringify(source));
      return { snapshot: getSnapshot(id), duplicate: inserted.changes === 0 };
    });
  }

  function listVideoHandoffDrafts(accountIdentity = null) {
    const binding = getBinding(accountIdentity);
    if (!binding) return [];
    return store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE account_identity=? ORDER BY updated_at DESC').all(binding.accountIdentity).map(toDraftRow);
  }

  function listVideoTrialRecords(accountIdentity = null) {
    const binding = getBinding(accountIdentity);
    if (!binding) return [];
    return store.db.prepare('SELECT * FROM workbench_preview_douyin_trial_records WHERE account_identity=? ORDER BY created_at DESC').all(binding.accountIdentity).map((row) => ({
      ...parseJson(row.record_json),
      id: row.trial_id,
      draftId: row.draft_id,
      comparability: row.comparability,
      createdAt: row.created_at,
    }));
  }

  function bindAccount({ accountIdentity, cardId = null, claimExisting = false, confirmed = false } = {}) {
    if (confirmed !== true) throw new Error('douyin-account-binding-confirmation-required');
    const identity = clean(accountIdentity);
    if (!identity || identity.length > 100) throw new Error('douyin-account-identity-invalid');
    const card = cardId === null ? 'legacy' : clean(cardId);
    if (!card || card.length > 80) throw new Error('douyin-account-card-invalid');
    const at = now().toISOString();
    return store.transaction(() => {
      ensureNoActiveAttempt(identity, card);
      const existing = getBinding(identity);
      if (isLocalScope(existing?.readerScope)) throw new Error('douyin-local-import-only');
      const targetCard = card === 'legacy' ? null : card;
      if (existing && existing.cardId !== null && existing.cardId !== targetCard) throw new Error('douyin-account-already-bound-to-card');
      if (store.db.prepare('SELECT 1 FROM workbench_preview_douyin_accounts WHERE card_id=? AND account_identity<>?').get(targetCard, identity)) throw new Error('douyin-card-already-has-account');
      if (existing?.readerScope === 'legacy' && existing.cardId === null && targetCard !== null && claimExisting === true) {
        store.db.prepare('UPDATE workbench_preview_douyin_accounts SET card_id=?,updated_at=? WHERE account_identity=?').run(targetCard, at, identity);
        return getBinding(identity);
      }
      if (claimExisting === true) throw new Error('douyin-legacy-account-claim-invalid');
      const probe = store.db.prepare('SELECT account_identity,observed_at,status FROM workbench_preview_douyin_probes WHERE card_id=?').get(card);
      if (!probe || probe.status !== 'ok' || probe.account_identity !== identity || Date.parse(probe.observed_at) < now().getTime() - 15 * 60 * 1000) throw new Error('douyin-recent-account-probe-required');
      if (!existing && store.db.prepare("SELECT 1 FROM workbench_preview_douyin_accounts WHERE reader_scope NOT IN ('manual-import','sample-import') LIMIT 1").get()
        && typeof reader !== 'function' && typeof reader.forAccount !== 'function') throw new Error('douyin-multi-account-reader-isolation-unavailable');
      if (existing && existing.cardId === null && targetCard !== null) store.db.prepare('UPDATE workbench_preview_douyin_accounts SET card_id=?,updated_at=? WHERE account_identity=?').run(targetCard, at, identity);
      else if (!existing) store.db.prepare(`INSERT INTO workbench_preview_douyin_accounts
        (account_identity,card_id,reader_scope,selected_work_json,tracking_enabled,last_status,updated_at)
        VALUES (?,?,?,NULL,0,'not_synced',?)`).run(identity, targetCard, card === 'legacy' ? 'legacy' : card, at);
      if (targetCard && store.getCard?.(targetCard)?.projectName) store.db.prepare('INSERT OR IGNORE INTO workbench_project_douyin_accounts VALUES(?,?)').run(targetCard, identity);
      return getBinding(identity);
    });
  }

  function clearAccountBinding({ accountIdentity, confirmed = false } = {}) {
    if (confirmed !== true) throw new Error('douyin-account-unbind-confirmation-required');
    const binding = getBinding(accountIdentity);
    if (!binding) return null;
    return store.transaction(() => {
      ensureNoActiveAttempt(binding.accountIdentity, binding.cardId ?? 'legacy');
      if (binding.cardId && store.getCard?.(binding.cardId)?.projectName) store.db.prepare('INSERT OR IGNORE INTO workbench_project_douyin_accounts VALUES(?,?)').run(binding.cardId, binding.accountIdentity);
      store.db.prepare('DELETE FROM workbench_preview_douyin_accounts WHERE account_identity=?').run(binding.accountIdentity);
      store.db.prepare('DELETE FROM workbench_preview_douyin_probes WHERE card_id=?').run(binding.cardId ?? 'legacy');
      if (!isLocalScope(binding.readerScope)) resolveReader(binding.cardId, binding.accountIdentity)?.resetIdentityGuard?.();
      return null;
    });
  }

  function enableTracking({ accountIdentity, confirmed = false } = {}) {
    if (confirmed !== true) throw new Error('douyin-tracking-confirmation-required');
    const binding = getBinding(accountIdentity);
    if (!binding) throw new Error('douyin-account-binding-required');
    if (isLocalScope(binding.readerScope)) throw new Error('douyin-local-import-only');
    store.db.prepare('UPDATE workbench_preview_douyin_accounts SET tracking_enabled=1,updated_at=? WHERE account_identity=?').run(now().toISOString(), binding.accountIdentity);
    return getBinding(binding.accountIdentity);
  }

  function disableTracking(accountIdentity = null) {
    const binding = getBinding(accountIdentity);
    if (!binding) return null;
    store.db.prepare('UPDATE workbench_preview_douyin_accounts SET tracking_enabled=0,updated_at=? WHERE account_identity=?').run(now().toISOString(), binding.accountIdentity);
    return getBinding(binding.accountIdentity);
  }

  function setSelectedWork(selection = null, accountIdentity = null) {
    const binding = getBinding(accountIdentity);
    if (!binding) throw new Error('douyin-account-binding-required');
    const selectedWork = normalizeSelection(selection);
    store.db.prepare('UPDATE workbench_preview_douyin_accounts SET selected_work_json=?,updated_at=? WHERE account_identity=?')
      .run(selectedWork ? JSON.stringify(selectedWork) : null, now().toISOString(), binding.accountIdentity);
    return getBinding(binding.accountIdentity);
  }

  function resolveReader(cardId = null, accountIdentity = null) {
    if (typeof reader === 'function') return reader({ cardId, accountIdentity });
    if (typeof reader.forAccount === 'function') return reader.forAccount({ cardId, accountIdentity });
    return reader;
  }

  function readerScopeForCard(card) {
    const bound = store.db.prepare('SELECT reader_scope FROM workbench_preview_douyin_accounts WHERE card_id=?').get(card);
    if (bound) return bound.reader_scope;
    return card;
  }

  async function openLogin(cardId = 'legacy') {
    const card = cardId === 'legacy' ? null : clean(cardId);
    const scope = card ? readerScopeForCard(card) : 'legacy';
    if (isLocalScope(scope)) throw new Error('douyin-local-import-only');
    const scopedReader = resolveReader(scope === 'legacy' ? null : scope, null);
    if (typeof scopedReader?.openLogin !== 'function') throw new Error('douyin-login-window-unavailable');
    const result = await scopedReader.openLogin();
    const binding = listAccounts().find((item) => item.cardId === card);
    if (binding && !isLocalScope(binding.readerScope)) store.db.prepare("UPDATE workbench_preview_douyin_accounts SET last_status='login_window_open',updated_at=? WHERE account_identity=?").run(now().toISOString(), binding.accountIdentity);
    return result;
  }

  async function probeAccount({ cardId = 'legacy' } = {}) {
    const card = cardId === null ? 'legacy' : clean(cardId) || 'legacy';
    const bound = store.db.prepare('SELECT account_identity,reader_scope FROM workbench_preview_douyin_accounts WHERE card_id=?').get(card);
    const scope = bound?.reader_scope ?? card;
    if (isLocalScope(scope)) throw new Error('douyin-local-import-only');
    const scopedReader = resolveReader(scope === 'legacy' ? null : scope, bound?.account_identity ?? null);
    const beganAt = now().toISOString();
    store.transaction(() => {
      ensureNoActiveAttempt(null, card);
      store.db.prepare(`INSERT INTO workbench_preview_douyin_probes (card_id,account_identity,account_display_name,status,observed_at)
        VALUES (?,NULL,NULL,'reading',?) ON CONFLICT(card_id) DO UPDATE SET account_identity=NULL,account_display_name=NULL,status='reading',observed_at=excluded.observed_at`).run(card, beganAt);
    });
    let result;
    try { result = await scopedReader.read(); }
    catch { result = { status: 'read_error' }; }
    const identity = clean(result?.accountIdentity || result?.observedAccountIdentity) || null;
    const status = result?.status === 'ok' && identity ? 'ok' : result?.status === 'ok' ? 'account_identity_unknown' : safeStatus(result?.status);
    const displayName = clean(result?.accountDisplayName) || null;
    const at = now().toISOString();
    store.db.prepare(`INSERT INTO workbench_preview_douyin_probes (card_id,account_identity,account_display_name,status,observed_at)
      VALUES (?,?,?,?,?) ON CONFLICT(card_id) DO UPDATE SET account_identity=excluded.account_identity,account_display_name=excluded.account_display_name,status=excluded.status,observed_at=excluded.observed_at`)
      .run(card, identity, displayName, status, at);
    const binding = listAccounts().find((item) => item.cardId === (card === 'legacy' ? null : card));
    if (binding && status === 'ok' && identity === binding.accountIdentity) {
      store.db.prepare("UPDATE workbench_preview_douyin_accounts SET last_status='account_ready',failure_count=0,next_allowed_at=NULL,updated_at=? WHERE account_identity=?").run(at, binding.accountIdentity);
    } else if (binding && ['login_required', 'login_window_open', 'verification_required', 'account_changed', 'account_identity_unknown'].includes(status)) {
      store.db.prepare('UPDATE workbench_preview_douyin_accounts SET last_status=?,updated_at=? WHERE account_identity=?').run(status, at, binding.accountIdentity);
    }
    return { status, ...(identity ? { accountIdentity: identity } : {}), ...(displayName ? { accountDisplayName: displayName } : {}), observedAt: at };
  }

  function today() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now());
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function beginAttempt(kind, accountIdentity = null, latestThree = false) {
    const at = now();
    const iso = at.toISOString();
    const day = today();
    return store.transaction(() => {
      const binding = getBinding(accountIdentity);
      if (!binding) return { blocked: 'account_unbound' };
      if (isLocalScope(binding.readerScope)) return { blocked: 'local_import' };
      const card = binding.cardId ?? 'legacy';
      if (latestThree && store.db.prepare("SELECT 1 FROM workbench_preview_douyin_sync_attempts WHERE account_identity=? AND status='reading'").get(binding.accountIdentity)) {
        return { blocked: 'reading' };
      }
      if (store.db.prepare("SELECT 1 FROM workbench_preview_douyin_probes WHERE card_id=? AND status='reading'").get(card)) return { blocked: 'account_probe_in_progress' };
      if (store.db.prepare('SELECT enabled FROM workbench_project_douyin_settings WHERE card_id=?').get(card)?.enabled === 0) return { blocked: 'tracking_disabled' };
      if (kind === 'auto' && !binding.trackingEnabled) return { blocked: 'tracking_disabled' };
      if (kind === 'auto' && ['login_required', 'login_window_open', 'verification_required', 'account_changed', 'account_identity_unknown'].includes(binding.lastStatus)) return { blocked: 'automatic_paused' };
      if (kind === 'auto' && binding.nextAllowedAt && Date.parse(binding.nextAllowedAt) > at.getTime()) return { blocked: 'backoff', nextAllowedAt: binding.nextAllowedAt };
      if (kind === 'auto' && store.db.prepare("SELECT 1 FROM workbench_preview_douyin_sync_attempts WHERE attempt_day=? AND account_identity=? AND attempt_kind='auto'").get(day, binding.accountIdentity)) return { blocked: 'already_attempted_today' };
      const attemptId = randomUUID();
      try {
        store.db.prepare(`INSERT INTO workbench_preview_douyin_sync_attempts (attempt_id,attempt_day,account_identity,attempt_kind,status,started_at)
          VALUES (?,?,?,?, 'reading',?)`).run(attemptId, day, binding.accountIdentity, kind, iso);
      } catch (error) {
        if (kind === 'auto' && String(error).includes('UNIQUE')) return { blocked: 'already_attempted_today' };
        throw error;
      }
      store.db.prepare('UPDATE workbench_preview_douyin_accounts SET last_attempt_day=?,last_status=\'reading\',updated_at=? WHERE account_identity=?').run(day, iso, binding.accountIdentity);
      return { attemptId, day, startedAt: iso, binding };
    });
  }

  function syncResult(status, attemptId, accountIdentity, data = {}) {
    const at = now();
    const iso = at.toISOString();
    return store.transaction(() => {
      const binding = getBinding(accountIdentity);
      if (!binding) return { status };
      const failure = status !== 'ok';
      const failureCount = failure ? binding.failureCount + 1 : 0;
      const backoffMs = failure ? Math.min(24 * 60 * 60 * 1000, 15 * 60 * 1000 * (2 ** Math.min(failureCount - 1, 7))) : 0;
      const nextAllowedAt = failure ? new Date(at.getTime() + backoffMs).toISOString() : null;
      if (data.snapshot) {
        const snapshot = data.snapshot;
        store.db.prepare(`INSERT INTO workbench_preview_douyin_snapshots
          (snapshot_id,account_identity,observed_at,audience_period,works_coverage,audience_json,works_json,quality,created_at)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(snapshot.id, snapshot.accountIdentity, snapshot.observedAt, snapshot.audiencePeriod, snapshot.worksCoverage, JSON.stringify(snapshot.audience), JSON.stringify(snapshot.works), snapshot.quality, iso);
      }
      store.db.prepare('UPDATE workbench_preview_douyin_sync_attempts SET status=?,finished_at=? WHERE attempt_id=?').run(status, iso, attemptId);
      store.db.prepare(`UPDATE workbench_preview_douyin_accounts SET last_status=?,failure_count=?,next_allowed_at=?,
        last_success_at=COALESCE(?,last_success_at),last_snapshot_id=COALESCE(?,last_snapshot_id),updated_at=? WHERE account_identity=?`)
        .run(status, failureCount, nextAllowedAt, data.successAt ?? null, data.snapshotId ?? null, iso, accountIdentity);
      return { status, snapshot: data.snapshot ?? null, state: getState(accountIdentity) };
    });
  }

  async function syncKind(kind, accountIdentity = null, latestThree = false) {
    const attempt = beginAttempt(kind, accountIdentity, latestThree);
    if (attempt.blocked) return { status: attempt.blocked, nextAllowedAt: attempt.nextAllowedAt ?? null, state: getState(accountIdentity) };
    const scopedReader = resolveReader(attempt.binding.cardId, attempt.binding.accountIdentity);
    let result;
    try {
      result = await resolveReader(attempt.binding.readerScope ?? attempt.binding.cardId, attempt.binding.accountIdentity).read({ selectedWork: latestThree ? null : attempt.binding.selectedWork, expectedAccountIdentity: attempt.binding.accountIdentity, ...(latestThree && { latestThree: true }) });
    } catch {
      return syncResult('read_error', attempt.attemptId, attempt.binding.accountIdentity);
    }
    if (!result || result.status !== 'ok') return syncResult(safeStatus(result?.status), attempt.attemptId, attempt.binding.accountIdentity);
    if (!result.accountIdentity) return syncResult('account_identity_unknown', attempt.attemptId, attempt.binding.accountIdentity);
    if (result.accountIdentity !== attempt.binding.accountIdentity) return syncResult('account_changed', attempt.attemptId, attempt.binding.accountIdentity);
    try {
      const observedAt = validIso(result.observedAt);
      if (!observedAt) return syncResult('observation_time_invalid', attempt.attemptId, attempt.binding.accountIdentity);
      if (Math.abs(Date.parse(observedAt) - now().getTime()) > 30 * 60 * 1000) return syncResult('observation_time_invalid', attempt.attemptId, attempt.binding.accountIdentity);
      const coverage = latestThree ? 'latest_three_published_visible' : 'currently_rendered_cards_only';
      if (result.worksCoverage !== coverage) return syncResult('work_coverage_unknown', attempt.attemptId, attempt.binding.accountIdentity);
      if (!Array.isArray(result.works)) throw new Error('works-invalid');
      const works = result.works.filter((work) => work?.visibility === 'published').map(sanitizeWork);
      if (latestThree) {
        const observedWorks = verifiedLatestThreeDouyinWorks(works);
        if (!observedWorks) return syncResult('publication_order_unconfirmed', attempt.attemptId, attempt.binding.accountIdentity);
        const quality = observedWorks.every(work => Object.keys(DOUYIN_PROJECT_METRICS).every(key => Object.hasOwn(work.metrics, key))) ? 'complete' : 'partial';
        const snapshot = { id: randomUUID(), accountIdentity: attempt.binding.accountIdentity, observedAt, audiencePeriod: '',
          worksCoverage: coverage, audience: {}, works: observedWorks, quality };
        return syncResult('ok', attempt.attemptId, attempt.binding.accountIdentity, { snapshotId: snapshot.id, snapshot, successAt: observedAt });
      }
      const period = exactSevenDayRange(result.audience?.period);
      if (!period) return syncResult('audience_period_unconfirmed', attempt.attemptId, attempt.binding.accountIdentity);
      const audience = sanitizeMetrics(result.audience?.metrics, AUDIENCE_KEYS);
      if (!Object.keys(audience).length) return syncResult('audience_metrics_missing', attempt.attemptId, attempt.binding.accountIdentity);
      const snapshotId = randomUUID();
      const quality = AUDIENCE_KEYS.every((key) => Object.hasOwn(audience, key)) ? 'complete' : 'partial';
      const snapshot = { id: snapshotId, accountIdentity: attempt.binding.accountIdentity, observedAt, audiencePeriod: period.label, worksCoverage: result.worksCoverage, audience, works, quality };
      return syncResult('ok', attempt.attemptId, attempt.binding.accountIdentity, { snapshotId, snapshot, successAt: observedAt });
    } catch {
      return syncResult('invalid_observation', attempt.attemptId, attempt.binding.accountIdentity);
    }
  }

  function activeProjectCard(cardId) {
    const card = typeof cardId === 'string' && store.getCard(cardId);
    if (!card?.projectName || card.archivedAt) throw new Error('douyin-project-card-unavailable');
    return card;
  }

  function getProjectDouyin(cardId) {
    activeProjectCard(cardId);
    const binding = getBinding(null, cardId);
    const disabled = store.db.prepare('SELECT enabled FROM workbench_project_douyin_settings WHERE card_id=?').get(cardId)?.enabled === 0;
    const identities = new Set(store.db.prepare('SELECT account_identity AS id FROM workbench_project_douyin_accounts WHERE card_id=?').all(cardId).map(row => row.id));
    if (binding) identities.add(binding.accountIdentity);
    const history = [...identities].flatMap(id => store.db.prepare(`SELECT * FROM workbench_preview_douyin_snapshots
      WHERE account_identity=? AND (works_coverage='latest_three_published_visible' OR source_json IS NOT NULL)
      ORDER BY observed_at DESC,created_at DESC LIMIT 10`).all(id).map(toSnapshot)).sort((left, right) => right.observedAt.localeCompare(left.observedAt));
    const observedRow = binding && store.db.prepare(`SELECT * FROM workbench_preview_douyin_snapshots
      WHERE account_identity=? AND works_coverage='latest_three_published_visible'
      ORDER BY observed_at DESC,created_at DESC,rowid DESC LIMIT 1`).get(binding.accountIdentity);
    return { binding, disabled, observedSnapshot: observedRow ? projectObservationSnapshot(toSnapshot(observedRow)) : null,
      history: history.map(projectObservationSnapshot) };
  }

  function setProjectDouyinEnabled({ cardId, enabled }) {
    activeProjectCard(cardId);
    if (typeof enabled !== 'boolean') throw new Error('douyin-project-setting-invalid');
    return store.transaction(() => {
      store.db.prepare(`INSERT INTO workbench_project_douyin_settings VALUES(?,?,?)
        ON CONFLICT(card_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at WHERE enabled<>excluded.enabled`)
        .run(cardId, Number(enabled), now().toISOString());
      return getProjectDouyin(cardId);
    });
  }

  async function refreshProjectDouyin(cardId) {
    activeProjectCard(cardId);
    const binding = getBinding(null, cardId);
    if (!binding) return { status: 'account_unbound' };
    return syncKind('manual', binding.accountIdentity, true);
  }

  async function sync(accountIdentity = null) {
    return syncKind('manual', accountIdentity);
  }

  async function syncIfDue(accountIdentity = null) {
    const binding = getBinding(accountIdentity);
    if (!binding) return { status: 'account_unbound', state: getState(accountIdentity) };
    if (!binding.trackingEnabled) return { status: 'tracking_disabled', state: getState(binding.accountIdentity) };
    return syncKind('auto', binding.accountIdentity);
  }

  function createVideoHandoffDraft({ snapshotId, work, accountIdentity = null } = {}) {
    const binding = getBinding(accountIdentity);
    if (!binding) throw new Error('douyin-account-binding-required');
    const snapshot = snapshotId ? getSnapshot(snapshotId) : listSnapshots(1, binding.accountIdentity)[0];
    if (!snapshot || snapshot.accountIdentity !== binding.accountIdentity) throw new Error('douyin-snapshot-not-found');
    const matches = snapshot.works.filter((item) => matchesWork(item, work));
    if (matches.length !== 1) throw new Error(matches.length ? 'douyin-work-identity-ambiguous' : 'douyin-work-not-found');
    const selected = matches[0];
    const workKey = selected.workId || `${selected.title}\n${selected.releaseDate}`;
    const existing = store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE snapshot_id=? AND work_key=?').get(snapshot.id, workKey);
    if (existing) return toDraftRow(existing);
    const id = randomUUID();
    const createdAt = now().toISOString();
    const draft = buildVideoDraft({ id, snapshot, work: selected, createdAt });
    store.db.prepare(`INSERT INTO workbench_preview_douyin_handoff_drafts
      (draft_id,account_identity,snapshot_id,work_key,draft_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, binding.accountIdentity, snapshot.id, workKey, JSON.stringify(draft), createdAt, createdAt);
    return { ...draft, linkedHandoffId: null };
  }

  function createVideoTrialRecord(input = {}) {
    if (input.confirmedPublished !== true) throw new Error('douyin-trial-publication-confirmation-required');
    const binding = getBinding(input.accountIdentity ?? null);
    if (!binding) throw new Error('douyin-account-binding-required');
    if (binding.readerScope === LOCAL_SCOPES.sample) throw new Error('douyin-sample-trial-not-allowed');
    const trialSnapshot = getSnapshot(input.trialSnapshotId);
    if (!trialSnapshot || trialSnapshot.accountIdentity !== binding.accountIdentity) throw new Error('douyin-trial-snapshot-not-found');
    const trialWork = findSnapshotWork(trialSnapshot, input.trialWork);
    const trialPublishedAt = validIso(input.trialPublishedAt);
    if (!trialPublishedAt || Date.parse(trialSnapshot.observedAt) < Date.parse(trialPublishedAt) || !timestampMatchesShanghaiDate(trialPublishedAt, trialWork.releaseDate)) throw new Error('douyin-trial-publish-time-invalid');

    let baselineSnapshot = null;
    let baselineWork = null;
    let baselinePublishedAt = null;
    if (input.baselineSnapshotId) {
      baselineSnapshot = getSnapshot(input.baselineSnapshotId);
      if (!baselineSnapshot || baselineSnapshot.accountIdentity !== binding.accountIdentity) throw new Error('douyin-baseline-snapshot-not-found');
      if (baselineSnapshot.source?.kind !== trialSnapshot.source?.kind) throw new Error('douyin-trial-source-mismatch');
      if (input.baselineWork && input.baselinePublishedAt) {
        baselineWork = findSnapshotWork(baselineSnapshot, input.baselineWork);
        baselinePublishedAt = validIso(input.baselinePublishedAt);
        if (!baselinePublishedAt || Date.parse(baselineSnapshot.observedAt) < Date.parse(baselinePublishedAt) || !timestampMatchesShanghaiDate(baselinePublishedAt, baselineWork.releaseDate)) throw new Error('douyin-baseline-publish-time-invalid');
      }
    }
    if (baselineWork && sameObservedWork(baselineWork, trialWork)) throw new Error('douyin-trial-work-must-differ-from-baseline');
    if (baselineWork && (Date.parse(baselineSnapshot.observedAt) >= Date.parse(trialSnapshot.observedAt)
      || Date.parse(baselinePublishedAt) >= Date.parse(trialPublishedAt))) throw new Error('douyin-baseline-must-precede-trial');
    const baselineAgeHours = baselineWork ? ageHours(baselineSnapshot.observedAt, baselinePublishedAt) : null;
    const trialAgeHours = ageHours(trialSnapshot.observedAt, trialPublishedAt);
    const exactBaselineAgeMs = baselineWork ? Date.parse(baselineSnapshot.observedAt) - Date.parse(baselinePublishedAt) : null;
    const exactTrialAgeMs = Date.parse(trialSnapshot.observedAt) - Date.parse(trialPublishedAt);
    const noSharedMetric = Boolean(trialSnapshot.source && baselineWork
      && !Object.keys(trialWork.metrics).some((key) => Object.hasOwn(baselineWork.metrics, key)));
    const comparability = !baselineWork ? 'baseline_missing' : !noSharedMetric && Math.abs(exactBaselineAgeMs - exactTrialAgeMs) <= 60 * 60 * 1000 ? 'comparable' : 'not_aligned';
    const trialId = randomUUID();
    const draftId = randomUUID();
    const at = now().toISOString();
    const record = {
      accountIdentity: binding.accountIdentity,
      baseline: baselineWork ? { snapshotId: baselineSnapshot.id, work: baselineWork, publishedAt: baselinePublishedAt, observedAt: baselineSnapshot.observedAt, hoursSincePublish: baselineAgeHours, videoMetrics: baselineWork.metrics, accountMetrics: baselineSnapshot.audience, audiencePeriod: baselineSnapshot.audiencePeriod, ...(baselineSnapshot.source ? { source: baselineSnapshot.source } : {}) } : null,
      trial: { snapshotId: trialSnapshot.id, work: trialWork, publishedAt: trialPublishedAt, observedAt: trialSnapshot.observedAt, hoursSincePublish: trialAgeHours, videoMetrics: trialWork.metrics, accountMetrics: trialSnapshot.audience, audiencePeriod: trialSnapshot.audiencePeriod, ...(trialSnapshot.source ? { source: trialSnapshot.source } : {}) },
      comparability,
      ...(noSharedMetric ? { comparisonReason: 'missing_shared_metric' } : {}),
    };
    const draft = buildTrialReviewDraft({ id: draftId, trialId, record, createdAt: at });
    store.transaction(() => {
      store.db.prepare(`INSERT INTO workbench_preview_douyin_handoff_drafts
        (draft_id,account_identity,snapshot_id,work_key,draft_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(draftId, binding.accountIdentity, trialSnapshot.id, `trial:${trialId}`, JSON.stringify(draft), at, at);
      store.db.prepare(`INSERT INTO workbench_preview_douyin_trial_records
        (trial_id,account_identity,trial_snapshot_id,baseline_snapshot_id,draft_id,comparability,record_json,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(trialId, binding.accountIdentity, trialSnapshot.id, baselineSnapshot?.id ?? null, draftId, comparability, JSON.stringify(record), at);
    });
    return { record: { ...record, id: trialId, draftId, createdAt: at }, draft: { ...draft, linkedHandoffId: null, createdAt: at, updatedAt: at } };
  }

  function updateVideoHandoffDraft({ draftId, changes, accountIdentity = null, expectedEditVersion } = {}) {
    const row = store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE draft_id=?').get(draftId);
    if (!row) throw new Error('douyin-video-draft-not-found');
    if (row.account_identity !== getBinding(accountIdentity)?.accountIdentity) throw new Error('douyin-video-draft-account-mismatch');
    if (row.linked_handoff_id) throw new Error('douyin-video-draft-already-linked');
    requireDraftEditVersion(row, expectedEditVersion);
    const current = JSON.parse(row.draft_json);
    const next = normalizeDraftChanges(current, changes);
    const at = now().toISOString();
    const draftJson = JSON.stringify(next);
    const saved = store.db.prepare('UPDATE workbench_preview_douyin_handoff_drafts SET draft_json=?,updated_at=? WHERE draft_id=? AND draft_json=? AND linked_handoff_id IS NULL')
      .run(draftJson, at, draftId, row.draft_json);
    if (Number(saved.changes) !== 1) throw new Error('douyin-video-draft-version-changed');
    return toDraftRow({ ...row, draft_json: draftJson, updated_at: at });
  }

  function getVideoHandoffDraft(draftId, accountIdentity = null) {
    const row = store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE draft_id=?').get(draftId);
    if (!row) throw new Error('douyin-video-draft-not-found');
    if (row.account_identity !== getBinding(accountIdentity)?.accountIdentity) throw new Error('douyin-video-draft-account-mismatch');
    return toDraftRow(row);
  }

  function linkDraftToHandoff({ draftId, handoffId, accountIdentity = null, expectedEditVersion } = {}) {
    const id = clean(draftId);
    const linkedId = clean(handoffId);
    if (!id || !linkedId) throw new Error('douyin-draft-link-invalid');
    const row = store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE draft_id=?').get(id);
    if (!row) throw new Error('douyin-video-draft-not-found');
    const binding = getBinding(accountIdentity);
    if (row.account_identity !== binding?.accountIdentity) throw new Error('douyin-video-draft-account-mismatch');
    if (binding.readerScope === LOCAL_SCOPES.sample) throw new Error('douyin-sample-handoff-not-allowed');
    requireDraftEditVersion(row, expectedEditVersion);
    if (row.linked_handoff_id && row.linked_handoff_id !== linkedId) throw new Error('douyin-video-draft-already-linked');
    store.db.prepare('UPDATE workbench_preview_douyin_handoff_drafts SET linked_handoff_id=?,updated_at=? WHERE draft_id=?')
      .run(linkedId, now().toISOString(), id);
    return toDraftRow(store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE draft_id=?').get(id));
  }

  function getDraftHandoffLink(draftId, accountIdentity = null) {
    const id = clean(draftId);
    const row = store.db.prepare('SELECT linked_handoff_id,account_identity FROM workbench_preview_douyin_handoff_drafts WHERE draft_id=?').get(id);
    if (!row) throw new Error('douyin-video-draft-not-found');
    if (row.account_identity !== getBinding(accountIdentity)?.accountIdentity) throw new Error('douyin-video-draft-account-mismatch');
    return row.linked_handoff_id ?? null;
  }

  function getLinkedHandoffEvidence(handoffId, accountIdentity = null) {
    const id = clean(handoffId);
    if (!id || id.length > 80) throw new Error('douyin-evidence-handoff-id-invalid');
    const rows = accountIdentity
      ? store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE linked_handoff_id=? AND account_identity=? ORDER BY draft_id LIMIT 2').all(id, accountIdentity)
      : store.db.prepare('SELECT * FROM workbench_preview_douyin_handoff_drafts WHERE linked_handoff_id=? ORDER BY draft_id LIMIT 2').all(id);
    if (rows.length !== 1) return null;
    const draft = toDraftRow(rows[0]);
    return draft.linkedHandoffId === id ? { handoffId: id, draft } : null;
  }

  function ensureNoActiveAttempt(accountIdentity = null, cardId = null) {
    const active = accountIdentity
      ? store.db.prepare("SELECT 1 FROM workbench_preview_douyin_sync_attempts WHERE account_identity=? AND status='reading' LIMIT 1").get(accountIdentity)
      : null;
    if (active) throw new Error('douyin-observation-in-progress');
    if (cardId && store.db.prepare("SELECT 1 FROM workbench_preview_douyin_probes WHERE card_id=? AND status='reading'").get(cardId)) throw new Error('douyin-account-probe-in-progress');
  }

  return {
    getProjectDouyin, setProjectDouyinEnabled, refreshProjectDouyin: cardId => track(refreshProjectDouyin(cardId)),
    openLogin: (cardId = 'legacy') => track(openLogin(cardId)),
    probeAccount: (input) => track(probeAccount(input)),
    bindAccount,
    clearAccountBinding,
    enableTracking,
    disableTracking,
    setSelectedWork,
    sync: (accountIdentity = null) => track(sync(accountIdentity)),
    syncIfDue: (accountIdentity = null) => track(syncIfDue(accountIdentity)),
    getState,
    listAccounts,
    listSnapshots,
    importObservation,
    listVideoHandoffDrafts,
    listVideoTrialRecords,
    createVideoHandoffDraft,
    createVideoTrialRecord,
    updateVideoHandoffDraft,
    getVideoHandoffDraft,
    linkDraftToHandoff,
    getDraftHandoffLink,
    getLinkedHandoffEvidence,
    close: async () => {
      await Promise.allSettled([...inFlight]);
      if (typeof reader.closeAll === 'function') await reader.closeAll();
      else await reader.close?.();
    },
  };
}

function toBinding(row) {
  return {
    accountIdentity: row.account_identity,
    cardId: row.card_id,
    readerScope: row.reader_scope,
    selectedWork: parseJson(row.selected_work_json),
    trackingEnabled: Boolean(row.tracking_enabled),
    lastAttemptDay: row.last_attempt_day,
    lastStatus: row.last_status,
    lastSuccessAt: row.last_success_at,
    lastSnapshotId: row.last_snapshot_id,
    failureCount: Number(row.failure_count),
    nextAllowedAt: row.next_allowed_at,
    updatedAt: row.updated_at,
  };
}

function buildVideoDraft({ id, snapshot, work, createdAt }) {
  const facts = Object.entries(work.metrics).map(([metric, value]) => ({ scope: 'video', metric, value, sourceSnapshotId: snapshot.id, observedAt: snapshot.observedAt }));
  for (const [metric, value] of Object.entries(snapshot.audience)) facts.push({ scope: 'account_7_day', metric, value, sourceSnapshotId: snapshot.id, observedAt: snapshot.observedAt, period: snapshot.audiencePeriod });
  const evidence = {
    snapshotId: snapshot.id,
    accountIdentity: snapshot.accountIdentity,
    observedAt: snapshot.observedAt,
    audiencePeriod: snapshot.audiencePeriod,
    worksCoverage: snapshot.worksCoverage,
    quality: snapshot.quality,
    workId: work.workId ?? null,
    title: work.title,
    releaseDate: work.releaseDate,
    ...(snapshot.source ? { source: snapshot.source } : {}),
  };
  const createdDate = new Date(createdAt);
  return {
    id,
    kind: 'douyin_video_review',
    status: 'draft',
    title: snapshot.source ? `试做选题：${work.title}` : `复盘抖音作品：${work.title}`,
    goal: snapshot.source
      ? `沿用《${work.title}》的主题，拟一版先展示结果的开头。参考此次观察数据，列出仍需补齐的指标及下次核对时点。`
      : `基于快照复盘作品《${work.title}》（${work.releaseDate}），区分可见事实与待验证假设；不把累计数据当作增量或因果证据。`,
    evidenceQuality: 'insufficient_baseline',
    evidence,
    facts,
    hypotheses: [snapshot.source
      ? (work.metrics.completionRate || work.metrics.twoSecondBounceRate
        ? '可先试做一个更早给出结果的开头，保留同一主题和类似长度。待获取同一发布后时长的完播或跳出数据再比较。'
        : '可先试做一个只改变开头表达的方案。记录同一观察时点的作品指标，再判断是否值得继续。')
      : '单次快照尚不能判断播放或互动变化原因；待下一次同作品可比读数验证。'],
    deliverable: snapshot.source ? '一版可朗读的试做脚本与镜头单，写明只改变的一项内容、所需素材及下次核对的指标。' : '形成一份引用来源快照的事实、假设和下一步建议清单。',
    ...(snapshot.source ? { script: '选题与受众：[正在解决的一个具体问题]\n开头：[先展示结果或说清本条能解决什么]\n正文：[写出演示步骤及所需画面]\n结尾：[给观众一个能尝试的动作]' } : {}),
    roleGuidance: {
      projectLead: '仅在现有项目范围和已批预算内，拟定可撤回的内部试验；分别列出事实、假设和数据缺口，不自动发布。',
      escalateToCeoWhen: '需要新增预算、处理版权或授权、公开发布内容，或改变项目方向时，先提请 CEO 决策。',
    },
    acceptance: [
      snapshot.source ? '事实引用工作台交接证据中的已保存快照。缺失指标标为未提供。' : `事实仅引用快照 ${snapshot.id} 中可见的作品指标和统计周期 ${snapshot.audiencePeriod}；缺失指标保持未提供，不填 0。`,
      '假设与事实分开标注；单次读数不写成趋势或因果结论。',
      '如要复核试验效果，另记录用户已发布的新作品及准确发布时间；只对齐相同发布后时长的数据，未对齐时标记缺少可比基线。',
    ],
    followUpAt: null,
    source: '用户请求生成的预览草稿；不自动派发或发布。',
    createdAt,
  };
}

function buildTrialReviewDraft({ id, trialId, record, createdAt }) {
  const trial = record.trial;
  const baseline = record.baseline;
  const facts = [];
  for (const [metric, value] of Object.entries(baseline?.videoMetrics ?? {})) facts.push({ scope: 'video', side: 'baseline', metric, value, sourceSnapshotId: baseline.snapshotId, hoursSincePublish: baseline.hoursSincePublish });
  for (const [metric, value] of Object.entries(trial.videoMetrics)) facts.push({ scope: 'video', side: 'trial', metric, value, sourceSnapshotId: trial.snapshotId, hoursSincePublish: trial.hoursSincePublish });
  for (const [metric, value] of Object.entries(baseline?.accountMetrics ?? {})) facts.push({ scope: 'account_7_day', side: 'baseline', metric, value, sourceSnapshotId: baseline.snapshotId, period: baseline.audiencePeriod });
  for (const [metric, value] of Object.entries(trial.accountMetrics)) facts.push({ scope: 'account_7_day', side: 'trial', metric, value, sourceSnapshotId: trial.snapshotId, period: trial.audiencePeriod });
  return {
    id,
    trialId,
    kind: 'douyin_video_trial_review',
    status: 'draft',
    title: `复核试验作品：${trial.work.title}`,
    goal: baseline
      ? `对照基线作品《${baseline.work.title}》与试验作品《${trial.work.title}》的可见数据；仅在发布后观察时长对齐时比较，不推断因果。`
      : `整理试验作品《${trial.work.title}》的可见数据，并标明当前缺少可比基线；不推断因果。`,
    evidenceQuality: record.comparability,
    evidence: {
      accountIdentity: record.accountIdentity, trialSnapshotId: trial.snapshotId, trialWorkId: trial.work.workId ?? null, trialTitle: trial.work.title, trialReleaseDate: trial.work.releaseDate,
      trialPublishedAt: trial.publishedAt, trialObservedAt: trial.observedAt, trialHoursSincePublish: trial.hoursSincePublish, trialAudiencePeriod: trial.audiencePeriod,
      baselineSnapshotId: baseline?.snapshotId ?? null, baselineWorkId: baseline?.work.workId ?? null, baselinePublishedAt: baseline?.publishedAt ?? null,
      baselineObservedAt: baseline?.observedAt ?? null, baselineHoursSincePublish: baseline?.hoursSincePublish ?? null, baselineAudiencePeriod: baseline?.audiencePeriod ?? null,
      comparability: record.comparability,
      ...(trial.source ? { trialSource: trial.source, baselineSource: baseline?.source ?? null } : {}),
      ...(record.comparisonReason ? { comparisonReason: record.comparisonReason } : {}),
    },
    facts,
    hypotheses: [baseline && record.comparability === 'comparable'
      ? '同发布后时长的作品数据是否存在稳定差异，需结合内容、发布时间和流量来源等因素进一步验证；当前对照不能单独证明因果。'
      : record.comparisonReason ? '两份快照尚无共同的作品指标，需要补采同一指标后再比较。' : '当前缺少已对齐的基线读数；需要补充同类型作品在相同发布后时长的数据后再比较。'],
    deliverable: '形成基线作品与试验作品的同类指标对照，分开展示作品级累计数据、账号近 7 天数据、数据缺口和非因果解释边界。',
    roleGuidance: {
      projectLead: '仅在现有项目范围和已批预算内，拟定可撤回的内部试验；分别列出事实、假设和数据缺口，不自动发布。',
      escalateToCeoWhen: '需要新增预算、处理版权或授权、公开发布内容，或改变项目方向时，先提请 CEO 决策。',
    },
    acceptance: [
      trial.source ? '从工作台核对本轮试验作品、用户确认的发布时间和来源快照。' : `引用试验快照 ${trial.snapshotId} 和作品标识 ${trial.work.workId || `${trial.work.title} / ${trial.work.releaseDate}`}；发布时刻为用户确认值 ${trial.publishedAt}。`,
      baseline && record.comparability === 'comparable'
        ? `${baseline.source ? '基线来源见工作台交接证据' : `基线来源快照 ${baseline.snapshotId}`}；基线与试验作品发布后观察时长分别为 ${baseline.hoursSincePublish} 与 ${trial.hoursSincePublish} 小时（误差不超过 1 小时），只对照同名视频级指标。`
        : '缺少可比基线、时长未对齐或没有共同指标时，标记当前不可比较。',
      '账号级近 7 天指标单独列示，不与作品级指标混算；缺失统计项保持未提供，不填 0。',
      '假设与事实分开；不宣称因果，不自动发布或推广内容。',
    ],
    followUpAt: null,
    source: '用户确认公开作品及发布时间后生成的预览草稿；不自动派发或发布。',
    createdAt,
  };
}

function findSnapshotWork(snapshot, identity) {
  const matches = snapshot.works.filter((work) => matchesWork(work, identity));
  if (matches.length !== 1) throw new Error(matches.length ? 'douyin-work-identity-ambiguous' : 'douyin-work-not-found');
  return matches[0];
}

function ageHours(observedAt, publishedAt) {
  const hours = (Date.parse(observedAt) - Date.parse(publishedAt)) / 3600000;
  if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 365) throw new Error('douyin-publication-age-invalid');
  return Math.round(hours * 100) / 100;
}

function timestampMatchesShanghaiDate(timestamp, releaseDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(releaseDate ?? ''))) return false;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}` === releaseDate;
}

function normalizeDraftChanges(current, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('douyin-video-draft-changes-invalid');
  const allowed = new Set(['title', 'goal', 'hypotheses', 'deliverable', 'acceptance']);
  if (typeof current.script === 'string') allowed.add('script');
  if (Object.keys(changes).some((key) => !allowed.has(key))) throw new Error('douyin-video-draft-field-readonly');
  const next = { ...current };
  if ('title' in changes) next.title = requiredText(changes.title, 1, 200, 'title');
  if ('goal' in changes) next.goal = requiredText(changes.goal, 1, 500, 'goal');
  if ('deliverable' in changes) next.deliverable = requiredText(changes.deliverable, 1, 2000, 'deliverable');
  if ('script' in changes) next.script = requiredText(changes.script, 1, 6000, 'script');
  if ('hypotheses' in changes) next.hypotheses = boundedTextList(changes.hypotheses, 1, 8, 500, 'hypotheses');
  if ('acceptance' in changes) next.acceptance = boundedTextList(changes.acceptance, 1, 8, 500, 'acceptance');
  return next;
}

function normalizeSelection(value) {
  if (value == null) return null;
  const workId = clean(value.workId);
  const title = clean(value.title);
  const releaseDate = normalizeDate(value.releaseDate);
  if (workId) return { workId, ...(title && releaseDate ? { title, releaseDate } : {}) };
  if (title && releaseDate) return { title, releaseDate };
  throw new Error('douyin-selected-work-identity-invalid');
}

function matchesWork(work, selection) {
  if (!selection || !work) return false;
  if (selection.workId && work.workId) return selection.workId === work.workId;
  return Boolean(selection.title && selection.releaseDate && work.title === selection.title && work.releaseDate === selection.releaseDate);
}

function exactSevenDayRange(value) {
  const match = String(value ?? '').match(/^(\d{4}-\d{2}-\d{2})\s*至\s*(\d{4}-\d{2}-\d{2})$/);
  if (!match) return null;
  const start = Date.parse(`${match[1]}T12:00:00Z`);
  const end = Date.parse(`${match[2]}T12:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start !== 6 * 86400000) return null;
  return { label: `${match[1]} 至 ${match[2]}`, start: match[1], end: match[2] };
}

function sanitizeWork(work) {
  const workId = clean(work.workId);
  const title = requiredText(work.title, 1, 300, 'work-title');
  const releaseDate = normalizeDate(work.releaseDate);
  if (!releaseDate) throw new Error('douyin-work-date-invalid');
  const releaseTime = work.releaseTime;
  return { ...(workId ? { workId } : {}), title, releaseDate, ...(isDouyinReleaseTime(releaseTime) && { releaseTime }),
    visibility: 'published', metrics: sanitizeMetrics(work.metrics, WORK_KEYS) };
}

function isLocalScope(scope) {
  return scope === LOCAL_SCOPES.manual || scope === LOCAL_SCOPES.sample;
}

function hasOnlyKeys(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every((key) => allowed.includes(key));
}

function normalizeImportedObservation(data, at) {
  if (!hasOnlyKeys(data, ['sourceLabel', 'observedAt', 'audiencePeriod', 'audience', 'works'])) throw new Error('douyin-import-input-invalid');
  const label = clean(data.sourceLabel);
  if (!label || label.length > 120 || /[\r\n]/.test(label)) throw new Error('douyin-import-source-invalid');
  const observedDate = typeof data.observedAt === 'string' ? normalizeDate(data.observedAt.slice(0, 10)) : null;
  const observedAt = observedDate && /T(?:[01]\d|2[0-3]):[0-5]\d:00\+08:00$/.test(data.observedAt)
    && data.observedAt.length === 25 && validIso(data.observedAt);
  if (!observedAt || observedAt > at) throw new Error('douyin-import-time-invalid');
  const period = exactSevenDayRange(data.audiencePeriod);
  if (!period || !normalizeDate(period.start) || !normalizeDate(period.end) || period.end > observedDate) throw new Error('douyin-import-period-invalid');
  if (!Array.isArray(data.works) || data.works.length > 20) throw new Error('douyin-import-works-invalid');
  const audience = importedMetrics(data.audience, AUDIENCE_KEYS);
  const workIds = new Set();
  const works = data.works.map((work) => {
    if (!hasOnlyKeys(work, ['workId', 'title', 'releaseDate', 'metrics'])) throw new Error('douyin-import-works-invalid');
    const workId = clean(work.workId);
    const title = clean(work.title);
    const releaseDate = normalizeDate(work.releaseDate);
    if ((work.workId != null && typeof work.workId !== 'string') || workId.length > 120 || /\s/.test(workId) || !title || title.length > 300
      || !releaseDate || releaseDate > observedDate) throw new Error('douyin-import-works-invalid');
    if (workId && workIds.has(workId)) throw new Error('douyin-import-works-duplicate');
    if (workId) workIds.add(workId);
    return { ...(workId ? { workId } : {}), title, releaseDate, visibility: 'published', metrics: importedMetrics(work.metrics, WORK_KEYS) };
  });
  if (works.some((work, index) => !work.workId && works.some((other, otherIndex) => index !== otherIndex
    && work.title === other.title && work.releaseDate === other.releaseDate))) throw new Error('douyin-import-works-duplicate');
  if (!Object.keys(audience).length && !works.some((work) => Object.keys(work.metrics).length)) throw new Error('douyin-import-metric-required');
  return { label, observedAt, audiencePeriod: period.label, audience, works };
}

function importedMetrics(metrics, keys) {
  if (!hasOnlyKeys(metrics, keys)) throw new Error('douyin-import-metric-invalid');
  const result = {};
  for (const key of keys) {
    const value = metrics[key];
    if (value == null || (typeof value === 'string' && !value.trim())) continue;
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim()))) throw new Error('douyin-import-metric-invalid');
    const number = Number(value);
    const percent = key === 'completionRate' || key === 'twoSecondBounceRate';
    if (!(percent ? number >= 0 && number <= 100 : Number.isSafeInteger(number) && (key === 'netFollowerChange' || number >= 0))) throw new Error('douyin-import-metric-invalid');
    result[key] = percent ? `${number}%` : String(number);
  }
  return result;
}

function sanitizeMetrics(source, allowedKeys) {
  const result = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return result;
  for (const key of allowedKeys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() && value.length <= 80) result[key] = value.trim();
  }
  return result;
}

function normalizeDate(value) {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : value;
}

function validIso(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function safeStatus(status) {
  const allowed = new Set(['login_required', 'verification_required', 'unknown_page', 'layout_changed', 'account_changed', 'account_identity_unknown', 'selected_work_not_found', 'selected_work_ambiguous', 'audience_period_unconfirmed', 'read_error', 'login_window_open', 'audience_metrics_missing', 'publication_order_unconfirmed']);
  return allowed.has(status) ? status : 'read_error';
}

function projectObservationSnapshot(snapshot) {
  return snapshot.worksCoverage === 'latest_three_published_visible'
    ? { ...snapshot, works: latestThreeDouyinWorks(snapshot.works) } : snapshot;
}

function toSnapshot(row) {
  const source = parseJson(row.source_json);
  return { id: row.snapshot_id, accountIdentity: row.account_identity, observedAt: row.observed_at, audiencePeriod: row.audience_period, worksCoverage: row.works_coverage, audience: parseJson(row.audience_json) ?? {}, works: parseJson(row.works_json) ?? [], quality: row.quality, ...(source ? { source } : {}) };
}

function toDraftRow(row) {
  return { ...JSON.parse(row.draft_json), editVersion: draftEditVersion(row), linkedHandoffId: row.linked_handoff_id ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

function draftEditVersion(row) {
  return createHash('sha256').update(row.draft_json).digest('hex');
}

function requireDraftEditVersion(row, expectedEditVersion) {
  if (expectedEditVersion !== undefined && expectedEditVersion !== draftEditVersion(row)) {
    throw new Error('douyin-video-draft-version-changed');
  }
}

function parseJson(value) {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function requiredText(value, minimum, maximum, field) {
  const text = clean(value);
  if (text.length < minimum || text.length > maximum) throw new Error(`douyin-draft-${field}-invalid`);
  return text;
}

function boundedTextList(value, minItems, maxItems, maxLength, field) {
  if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) throw new Error(`douyin-draft-${field}-invalid`);
  return value.map((item) => requiredText(item, 1, maxLength, field));
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}
