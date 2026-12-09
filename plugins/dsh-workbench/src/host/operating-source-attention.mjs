import { randomUUID } from 'node:crypto';
import { douyinObservationNeedsAccountCheck } from '../shared/douyin-observation.mjs';

const GITHUB_OWNER = new Set(['github-project-source-not-found', 'github-project-source-access-denied',
  'github-project-source-moved', 'github-project-traffic-credential-required',
  'github-project-traffic-permission-required', 'github-project-traffic-access-denied']);
const DOUYIN_RETRY = new Set(['read_error', 'layout_changed', 'unknown_page', 'interrupted', 'work_coverage_unknown', 'publication_order_unconfirmed']);

const isTrafficIssue = reason => reason?.startsWith('github-project-traffic-') === true;

export function createOperatingSourceAttention(store, githubVersion) {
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
          trafficEnabled: Boolean(item.traffic_permission) && githubVersion(cardId) >= 2,
          key: JSON.stringify(['github', item.binding_id, item.repository_owner, item.repository_name]) });
      }
    }
    if (tableExists('workbench_project_douyin_settings') && tableExists('workbench_preview_douyin_accounts')) {
      for (const item of db.prepare(`SELECT a.* FROM workbench_preview_douyin_accounts a
        JOIN workbench_operating_capabilities c ON c.card_id=a.card_id AND c.capability='douyin'
        LEFT JOIN workbench_project_douyin_settings s ON s.card_id=a.card_id WHERE COALESCE(s.enabled,1)=1`).all()) {
        const { card_id: cardId, last_status: reason, updated_at: at, last_success_at: success } = item;
        const phase = douyinObservationNeedsAccountCheck(reason) ? 'red' : DOUYIN_RETRY.has(reason) ? 'yellow' : null;
        items.push({ cardId, at, success, phase, reason, source: 'douyin', key: JSON.stringify(['douyin', cardId, item.account_identity]) });
      }
    }
    return items.filter(item => {
      const card = store.getCard(item.cardId);
      return Boolean(card?.projectName && !card.archivedAt);
    });
  }

  function evidenceFor({ source, sourceKey, cardId, reason }, since, at = null) {
    const [, id, owner, repository] = JSON.parse(sourceKey);
    if (source === 'github' && tableExists('workbench_github_project_observations')) {
      const metric = isTrafficIssue(reason) ? 'traffic' : 'releases';
      const observation = db.prepare(`SELECT observation_id AS id,captured_at AS capturedAt
        FROM workbench_github_project_observations WHERE project_id=? AND project_card_id=? AND binding_id=? AND repository_owner=? AND repository_name=?
        AND metric=? AND captured_at>? AND (? IS NULL OR captured_at=?)
        ORDER BY captured_at DESC,rowid DESC LIMIT 1`).get(cardId, cardId, id, owner, repository, metric, since, at, at);
      if (observation) return { ...observation, kind: 'github-' + metric };
    }
    if (source === 'douyin' && tableExists('workbench_preview_douyin_snapshots')) {
      const snapshot = db.prepare(`SELECT snapshot_id AS id,observed_at AS capturedAt FROM workbench_preview_douyin_snapshots
        WHERE account_identity=? AND works_coverage='latest_three_published_visible'
        AND observed_at>? AND (? IS NULL OR observed_at=?)
        ORDER BY observed_at DESC,created_at DESC,rowid DESC LIMIT 1`)
        .get(owner, since, at, at);
      if (snapshot) return { ...snapshot, kind: 'douyin-works' };
    }
    return null;
  }

  function read() {
    const observed = collect();
    const sources = new Map(observed.map(item => [item.key, item]));
    return store.transaction(() => {
      const find = db.prepare('SELECT * FROM workbench_operating_source_attention WHERE source_key=? AND resolved_at IS NULL');
      for (const item of observed) {
        const prior = find.get(item.key);
        if (isTrafficIssue(item.reason) && !item.trafficEnabled) continue;
        if (item.phase && !prior) {
          db.prepare('INSERT INTO workbench_operating_source_attention VALUES(?,?,?,?,?,?,?,?,NULL)')
            .run(`source:${randomUUID()}`, item.key, item.source, item.cardId, item.phase, item.reason, item.at, item.at);
        } else if (item.phase && (prior.phase !== item.phase || prior.reason !== item.reason)) {
          db.prepare('UPDATE workbench_operating_source_attention SET phase=?,reason=?,changed_at=? WHERE issue_id=?')
            .run(item.phase, item.reason, item.at, prior.issue_id);
        } else if (!item.phase && prior && item.success && (!isTrafficIssue(prior.reason) || item.trafficEnabled)) {
          const evidence = evidenceFor({ ...item, sourceKey: item.key, reason: prior.reason }, prior.changed_at);
          if (evidence) db.prepare("UPDATE workbench_operating_source_attention SET phase='green',changed_at=?,resolved_at=? WHERE issue_id=?")
            .run(evidence.capturedAt, evidence.capturedAt, prior.issue_id);
        }
      }
      return db.prepare(`SELECT a.issue_id AS id,a.source,a.source_key AS sourceKey,a.card_id AS cardId,a.phase AS severity,
        a.reason,a.started_at AS startedAt,a.changed_at AS changedAt,a.resolved_at AS resolvedAt,
        v.action AS visibility,c.project_name AS projectName FROM workbench_operating_source_attention a
        JOIN workbench_cards c ON c.id=a.card_id AND c.archived_at IS NULL AND c.deleted_at IS NULL
        LEFT JOIN workbench_attention_visibility v ON v.issue_id=a.issue_id
        ORDER BY a.started_at,a.issue_id`).all().filter(item => item.resolvedAt || (sources.has(item.sourceKey)
          && (!isTrafficIssue(item.reason) || sources.get(item.sourceKey).trafficEnabled)))
        .map(item => item.resolvedAt ? { ...item, evidence: evidenceFor(item, item.startedAt, item.resolvedAt) } : item);
    });
  }

  return { read };
}
