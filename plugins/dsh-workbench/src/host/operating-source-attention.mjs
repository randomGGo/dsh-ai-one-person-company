import { randomUUID } from 'node:crypto';

const DOUYIN_OWNER = new Set(['login_required', 'verification_required', 'account_changed', 'account_identity_unknown', 'login_window_open']);
const GITHUB_OWNER = new Set(['github-project-source-not-found', 'github-project-traffic-credential-required',
  'github-project-traffic-permission-required', 'github-project-traffic-access-denied']);
const DOUYIN_RETRY = new Set(['read_error', 'layout_changed', 'unknown_page', 'interrupted', 'work_coverage_unknown', 'publication_order_unconfirmed']);

export function createOperatingSourceAttention(store) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS workbench_operating_source_attention (
    issue_id TEXT PRIMARY KEY,
    source_key TEXT NOT NULL,
    source TEXT NOT NULL,
    card_id TEXT NOT NULL REFERENCES workbench_cards(id),
    phase TEXT NOT NULL CHECK(phase IN('red','yellow','green')),
    reason TEXT NOT NULL,
    started_at TEXT NOT NULL,
    changed_at TEXT NOT NULL,
    resolved_at TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS operations_source_active ON workbench_operating_source_attention(source_key) WHERE resolved_at IS NULL;`);

  const tableExists = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name));

  function collect() {
    const items = [];
    if (tableExists('workbench_github_project_bindings')) {
      for (const item of db.prepare('SELECT * FROM workbench_github_project_bindings').all()) {
        const { project_card_id: cardId, last_error: reason, updated_at: at, last_success_at: success, status } = item;
        if (status === 'disabled') continue;
        const phase = GITHUB_OWNER.has(reason) ? 'red'
          : status === 'disconnected' || (reason && reason !== 'github-project-module-rolled-back') ? 'yellow' : null;
        items.push({ cardId, at, success, phase, reason: reason ?? 'github-project-disconnected', source: 'github',
          key: JSON.stringify(['github', item.binding_id, item.repository_owner, item.repository_name]) });
      }
    }
    if (tableExists('workbench_project_douyin_settings') && tableExists('workbench_preview_douyin_accounts')) {
      for (const item of db.prepare(`SELECT a.* FROM workbench_preview_douyin_accounts a
        JOIN workbench_operating_capabilities c ON c.card_id=a.card_id AND c.capability='douyin'
        LEFT JOIN workbench_project_douyin_settings s ON s.card_id=a.card_id WHERE COALESCE(s.enabled,1)=1`).all()) {
        const { card_id: cardId, last_status: reason, updated_at: at, last_success_at: success } = item;
        const phase = DOUYIN_OWNER.has(reason) ? 'red' : DOUYIN_RETRY.has(reason) ? 'yellow' : null;
        items.push({ cardId, at, success, phase, reason, source: 'douyin', key: JSON.stringify(['douyin', cardId, item.account_identity]) });
      }
    }
    return items.filter(item => {
      const card = store.getCard(item.cardId);
      return Boolean(card?.projectName && !card.archivedAt);
    });
  }

  function read() {
    const observed = collect();
    const sources = new Set(observed.map(item => item.key));
    return store.transaction(() => {
      const find = db.prepare('SELECT * FROM workbench_operating_source_attention WHERE source_key=? AND resolved_at IS NULL');
      for (const item of observed) {
        const prior = find.get(item.key);
        if (item.phase && !prior) {
          db.prepare('INSERT INTO workbench_operating_source_attention VALUES(?,?,?,?,?,?,?,?,NULL)')
            .run(`source:${randomUUID()}`, item.key, item.source, item.cardId, item.phase, item.reason, item.at, item.at);
        } else if (item.phase && (prior.phase !== item.phase || prior.reason !== item.reason)) {
          db.prepare('UPDATE workbench_operating_source_attention SET phase=?,reason=?,changed_at=? WHERE issue_id=?')
            .run(item.phase, item.reason, item.at, prior.issue_id);
        } else if (!item.phase && prior && item.success && item.success >= prior.started_at) {
          db.prepare("UPDATE workbench_operating_source_attention SET phase='green',changed_at=?,resolved_at=? WHERE issue_id=?")
            .run(item.success, item.success, prior.issue_id);
        }
      }
      return db.prepare(`SELECT a.issue_id AS id,a.source,a.source_key AS sourceKey,a.card_id AS cardId,a.phase AS severity,
        a.reason,a.started_at AS startedAt,a.changed_at AS changedAt,a.resolved_at AS resolvedAt,
        v.action AS visibility,c.project_name AS projectName FROM workbench_operating_source_attention a
        JOIN workbench_cards c ON c.id=a.card_id AND c.archived_at IS NULL AND c.deleted_at IS NULL
        LEFT JOIN workbench_attention_visibility v ON v.issue_id=a.issue_id
        ORDER BY a.started_at,a.issue_id`).all().filter(item => item.resolvedAt || sources.has(item.sourceKey));
    });
  }

  return { read };
}
