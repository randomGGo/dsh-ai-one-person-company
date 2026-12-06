import { createHash, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const MAX_SCOPE_MS = 7 * 24 * 60 * 60 * 1000;

export function createCeoProjectWorkspace({ store, nativeSessionSettings, isOwnerAction } = {}) {
  if (!store?.db || typeof nativeSessionSettings?.matches !== 'function' || typeof isOwnerAction !== 'function') {
    throw new Error('ceo-project-workspace-dependencies-invalid');
  }

  store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_ceo_project_workspaces (
    card_id TEXT PRIMARY KEY,
    project_name TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    source_handoff_id TEXT NOT NULL,
    source_grant_id TEXT NOT NULL,
    selection_json TEXT NOT NULL,
    selection_digest TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`);

  const requireOwner = () => {
    if (!isOwnerAction()) throw new Error('owner-required');
  };

  function get(cardId) {
    if (typeof cardId !== 'string' || !cardId.trim()) return null;
    const row = store.db.prepare('SELECT * FROM workbench_ceo_project_workspaces WHERE card_id=?').get(cardId);
    if (!row || row.revoked_at || row.expires_at <= Date.now()) return null;
    const card = store.getCard(row.card_id);
    let selection;
    try { selection = JSON.parse(row.selection_json); } catch { return null; }
    if (!card || card.archivedAt || card.projectName !== row.project_name
      || digest([row.card_id, row.project_name, selection]) !== row.selection_digest
      || selection.presetSpec?.sandbox !== 'workspace-write'
      || !nativeSessionSettings.matches(selection)) return null;
    return { cardId: row.card_id, projectName: row.project_name, selection,
      expiresAt: row.expires_at, scopeId: row.scope_id };
  }

  function approveCeoProjectWorkspace(input) {
    requireOwner();
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).sort().join(',') !== 'cardId,expiresAt,sourceGrantId,sourceHandoffId'
      || typeof input.cardId !== 'string' || typeof input.sourceHandoffId !== 'string'
      || typeof input.sourceGrantId !== 'string' || !Number.isSafeInteger(input.expiresAt)
      || input.expiresAt <= Date.now() || input.expiresAt > Date.now() + MAX_SCOPE_MS) {
      throw new Error('ceo-project-workspace-approval-invalid');
    }
    const card = store.getCard(input.cardId);
    const source = store.getHandoff(input.sourceHandoffId);
    const grant = store.db.prepare(`SELECT status,expires_at AS expiresAt,policy_json AS policyJson
      FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? AND grant_id=?`).get(input.sourceHandoffId, input.sourceGrantId);
    if (!card || card.archivedAt || !card.projectName || !source || source.cardId !== card.id
      || !grant || !['active', 'complete'].includes(grant.status) || grant.expiresAt <= Date.now()) {
      throw new Error('ceo-project-workspace-source-grant-unavailable');
    }
    let policy;
    try { policy = JSON.parse(grant.policyJson); } catch { throw new Error('ceo-project-workspace-source-grant-unavailable'); }
    const selection = policy.fileTools?.version === 1 ? policy.fileTools.selection : null;
    if (!selection || selection.presetSpec?.sandbox !== 'workspace-write'
      || !nativeSessionSettings.matches(selection)) throw new Error('ceo-project-workspace-source-scope-unavailable');

    const now = new Date().toISOString();
    const scopeId = randomUUID();
    const selectionDigest = digest([card.id, card.projectName, selection]);
    store.db.prepare(`INSERT INTO workbench_ceo_project_workspaces
      (card_id,project_name,scope_id,source_handoff_id,source_grant_id,selection_json,selection_digest,expires_at,revoked_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,NULL,?,?)
      ON CONFLICT(card_id) DO UPDATE SET project_name=excluded.project_name,scope_id=excluded.scope_id,
        source_handoff_id=excluded.source_handoff_id,source_grant_id=excluded.source_grant_id,
        selection_json=excluded.selection_json,selection_digest=excluded.selection_digest,
        expires_at=excluded.expires_at,revoked_at=NULL,updated_at=excluded.updated_at`)
      .run(card.id, card.projectName, scopeId, source.id, input.sourceGrantId,
        JSON.stringify(selection), selectionDigest, input.expiresAt, now, now);
    return get(card.id);
  }

  function revokeCeoProjectWorkspace(input) {
    requireOwner();
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).join(',') !== 'cardId' || typeof input.cardId !== 'string' || !input.cardId.trim()) {
      throw new Error('ceo-project-workspace-revocation-invalid');
    }
    const changed = store.db.prepare(`UPDATE workbench_ceo_project_workspaces SET revoked_at=?,updated_at=?
      WHERE card_id=? AND revoked_at IS NULL`).run(Date.now(), new Date().toISOString(), input.cardId);
    return { status: Number(changed.changes) === 1 ? 'revoked' : 'inactive', cardId: input.cardId };
  }

  function getCeoProjectWorkspace(input) {
    requireOwner();
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).sort().join(',') !== 'cardId' || typeof input.cardId !== 'string' || !input.cardId.trim()) {
      throw new Error('ceo-project-workspace-read-invalid');
    }
    return get(input.cardId);
  }

  return Object.freeze({ get, actions: Object.freeze({ approveCeoProjectWorkspace, revokeCeoProjectWorkspace, getCeoProjectWorkspace }) });
}
