import { randomUUID } from 'node:crypto';
import { normalizeTopicCandidateKey, validatePublicTopicSourceUrl } from '../shared/topic-exploration.mjs';
import { REFERENCE_SUGGESTION_PAGE_SIZE as PAGE_SIZE, REFERENCE_SUGGESTION_STATUSES as STATUSES } from '../shared/reference-suggestions.mjs';

const TABLES = `
  CREATE TABLE IF NOT EXISTS workbench_reference_suggestions (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES workbench_cards(id),
    original_card_title TEXT NOT NULL,
    original_project_name TEXT,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    source_json TEXT NOT NULL,
    source_key TEXT NOT NULL,
    rationale TEXT NOT NULL,
    evidence TEXT NOT NULL,
    verification_cost TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','adopted','deferred','declined')),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (card_id, title_key, source_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workbench_reference_suggestions_updated ON workbench_reference_suggestions(updated_at DESC,id DESC);
  CREATE TABLE IF NOT EXISTS workbench_reference_suggestion_feedback (
    suggestion_id TEXT NOT NULL REFERENCES workbench_reference_suggestions(id),
    revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','adopted','deferred','declined')),
    note TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (suggestion_id, revision)
  ) STRICT;
`;

const SELECT = `SELECT s.*, c.title AS live_card_title, c.project_name AS live_project_name,
  c.id IS NOT NULL AND c.deleted_at IS NULL AS card_available,
  c.archived_at IS NOT NULL AND c.deleted_at IS NULL AS card_archived, f.note AS latest_note
  FROM workbench_reference_suggestions AS s
  LEFT JOIN workbench_cards AS c ON c.id=s.card_id
  LEFT JOIN workbench_reference_suggestion_feedback AS f ON f.suggestion_id=s.id AND f.revision=s.revision`;

export function createReferenceSuggestions({ store, archiveWorkspace, isOwnerAction }) {
  store.db.exec(TABLES);

  function requireOwner() {
    if (isOwnerAction?.() !== true) throw new Error('reference-suggestions-owner-required');
  }

  function get(id) {
    const row = store.db.prepare(`${SELECT} WHERE s.id=?`).get(id);
    if (!row) throw new Error('reference-suggestion-not-found');
    return toSuggestion(row);
  }

  async function create(input) {
    requireOwner();
    checkKeys(input, ['cardId', 'title', 'source', 'rationale', 'evidence', 'verificationCost']);
    const cardId = text(input.cardId, 80);
    const title = text(input.title, 160);
    const titleKey = normalizeTopicCandidateKey(title.normalize('NFKC'));
    const rationale = text(input.rationale, 1000);
    const evidence = text(input.evidence, 1600);
    const verificationCost = text(input.verificationCost, 300);
    const { source, key } = await resolveSource(input.source, archiveWorkspace);
    return store.transaction(() => {
      const prior = store.db.prepare('SELECT id FROM workbench_reference_suggestions WHERE card_id=? AND title_key=? AND source_key=?').get(cardId, titleKey, key);
      if (prior) return { suggestion: get(prior.id), duplicate: true };
      const card = store.getCard(cardId);
      if (!card) throw new Error('reference-suggestion-card-unavailable');
      if (card.archivedAt) throw new Error('reference-suggestion-card-archived');
      const id = randomUUID();
      const at = new Date().toISOString();
      store.db.prepare(`INSERT INTO workbench_reference_suggestions
        (id, card_id, original_card_title, original_project_name, title, title_key, source_json, source_key, rationale, evidence, verification_cost, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, card.id, card.title, card.projectName ?? null, title, titleKey, JSON.stringify(source), key, rationale, evidence, verificationCost, at, at);
      return { suggestion: get(id), duplicate: false };
    });
  }

  function list(input) {
    requireOwner();
    checkKeys(input, ['id', 'cardId', 'status', 'offset']);
    const id = input.id == null ? null : text(input.id, 80);
    const cardId = input.cardId == null ? null : text(input.cardId, 80);
    const status = input.status == null ? null : checkStatus(input.status);
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('reference-suggestion-invalid');
    const rows = store.db.prepare(`${SELECT} WHERE (? IS NULL OR s.id=?) AND (? IS NULL OR s.card_id=?) AND (? IS NULL OR s.status=?)
      ORDER BY s.updated_at DESC,s.id DESC LIMIT ? OFFSET ?`).all(id, id, cardId, cardId, status, status, PAGE_SIZE + 1, offset);
    return { items: rows.slice(0, PAGE_SIZE).map(toSuggestion), hasMore: rows.length > PAGE_SIZE };
  }

  function decide(input) {
    requireOwner();
    checkKeys(input, ['id', 'expectedRevision', 'status', 'note']);
    const id = text(input.id, 80);
    const status = checkStatus(input.status);
    const note = text(input.note, 800);
    const { expectedRevision } = input;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('reference-suggestion-invalid');
    return store.transaction(() => {
      const current = get(id);
      if (current.revision !== expectedRevision) {
        const prior = store.db.prepare('SELECT status,note FROM workbench_reference_suggestion_feedback WHERE suggestion_id=? AND revision=?').get(id, expectedRevision + 1);
        if (prior?.status === status && prior.note === note) return current;
        throw new Error('reference-suggestion-version-changed');
      }
      if (!current.cardAvailable) throw new Error('reference-suggestion-card-unavailable');
      if (current.status === status && current.latestFeedback === note) return current;
      const revision = current.revision + 1;
      const at = new Date().toISOString();
      store.db.prepare('INSERT INTO workbench_reference_suggestion_feedback (suggestion_id,revision,status,note,recorded_at) VALUES (?,?,?,?,?)')
        .run(id, revision, status, note, at);
      store.db.prepare('UPDATE workbench_reference_suggestions SET status=?,revision=?,updated_at=? WHERE id=?')
        .run(status, revision, at, id);
      return get(id);
    });
  }

  function history(input) {
    requireOwner();
    checkKeys(input, ['id', 'beforeRevision']);
    const id = text(input.id, 80);
    const beforeRevision = input.beforeRevision ?? null;
    if (beforeRevision !== null && (!Number.isSafeInteger(beforeRevision) || beforeRevision <= 0)) throw new Error('reference-suggestion-invalid');
    const items = store.db.prepare(`SELECT revision,status,note,recorded_at AS recordedAt
      FROM workbench_reference_suggestion_feedback WHERE suggestion_id=? AND (? IS NULL OR revision<?)
      ORDER BY revision DESC LIMIT ?`).all(id, beforeRevision, beforeRevision, PAGE_SIZE + 1);
    return { items: items.slice(0, PAGE_SIZE), nextBeforeRevision: items.length > PAGE_SIZE ? items[PAGE_SIZE - 1].revision : null };
  }

  return { create, list, decide, history };
}

function toSuggestion(row) {
  return {
    id: row.id, cardId: row.card_id, cardTitle: row.card_available ? row.live_card_title : row.original_card_title,
    projectName: row.card_available ? row.live_project_name : row.original_project_name, cardAvailable: Boolean(row.card_available),
    cardArchived: Boolean(row.card_archived),
    title: row.title, source: JSON.parse(row.source_json), rationale: row.rationale, evidence: row.evidence,
    verificationCost: row.verification_cost, status: row.status, revision: row.revision, latestFeedback: row.latest_note,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function resolveSource(input, archiveWorkspace) {
  checkKeys(input, ['kind', 'location', 'bindingId']);
  const location = text(input.location, 1000);
  if (input.kind === 'public') {
    if (Object.hasOwn(input, 'bindingId')) throw new Error('reference-suggestion-source-invalid');
    try {
      const [address, fragment, extra] = location.split('#');
      if (extra !== undefined || (fragment !== undefined && !/^[\p{L}\p{N}_\-.:%~]+$/u.test(fragment))) throw new Error('invalid-fragment');
      const { canonicalUrl } = validatePublicTopicSourceUrl(address);
      const url = new URL(canonicalUrl);
      const [, owner, repo] = url.pathname.split('/');
      const repository = url.hostname === 'github.com' && /^[\w-]+$/.test(owner ?? '') && /^[\w.-]+$/.test(repo ?? '')
        ? `https://github.com/${owner.toLowerCase()}/${repo.replace(/\.git$/i, '').toLowerCase()}` : null;
      return {
        source: { kind: 'public', location: fragment ? `${canonicalUrl}#${fragment}` : canonicalUrl },
        key: repository ?? canonicalUrl.replace(/\/$/u, ''),
      };
    } catch { throw new Error('reference-suggestion-source-invalid'); }
  }
  if (input.kind !== 'archive') throw new Error('reference-suggestion-source-invalid');
  if (!archiveWorkspace || typeof input.bindingId !== 'string' || !input.bindingId) throw new Error('reference-suggestion-archive-changed');
  let citation;
  try { citation = await archiveWorkspace.verifyArchiveMarkdownReference(location, input.bindingId); }
  catch (reason) {
    if (['archive-reference-binding-changed', 'archive-workspace-not-bound', 'archive-root-identity-changed'].includes(reason?.message)) {
      throw new Error('reference-suggestion-archive-changed');
    }
    throw new Error('reference-suggestion-source-invalid');
  }
  const { relativePath, bindingId } = citation;
  const normalizedPath = process.platform === 'win32' ? relativePath.toLowerCase() : relativePath;
  return { source: { kind: 'archive', location: relativePath, bindingId }, key: `archive:${bindingId}:${normalizedPath}` };
}

function checkKeys(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !keys.includes(key))) throw new Error('reference-suggestion-invalid');
}

function text(value, maximum) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maximum || value.includes('\0')) throw new Error('reference-suggestion-invalid');
  return value.trim();
}

function checkStatus(value) {
  if (typeof value !== 'string' || !Object.hasOwn(STATUSES, value)) throw new Error('reference-suggestion-invalid');
  return value;
}
