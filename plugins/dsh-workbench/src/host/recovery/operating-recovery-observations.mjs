import { isDouyinReleaseTime } from '../../shared/douyin-observation.mjs';

const TYPES = new Set(['project:github-observation', 'project:douyin-binding', 'project:douyin-snapshot']);
const METRICS = new Set(['releases', 'stars', 'feedback', 'traffic']);
const HEX = /^[a-f0-9]{64}$/;
const TEXT_CONTROL = /[\u0000-\u001f\u007f]/;
const CREDENTIAL = /\bBearer\s+\S+|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{12,})\b|(token|password|passwd|secret|credential|authorization|cookie|api[_ -]?key)\s*[:=]\s*[^\s,;]+/i;
const json = value => JSON.stringify(value);

function validText(value, max = 500) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !TEXT_CONTROL.test(value)
    && !CREDENTIAL.test(value) && !/(^|[\\/])(?:[A-Za-z]:|Users|home|workspace)([\\/]|$)/i.test(value);
}

function validDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function safeGitHubUrl(value, owner, repository) {
  try {
    if (typeof value !== 'string' || value.length > 2048 || TEXT_CONTROL.test(value) || CREDENTIAL.test(value)) return false;
    const url = new URL(value);
    const parts = url.pathname.split('/').filter(Boolean);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === 'github.com'
      && !url.username && !url.password && !url.search && !url.hash
      && parts.length >= 2 && parts[0].toLowerCase() === owner && parts[1].toLowerCase() === repository;
  } catch { return false; }
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
}

function safeMetricPayload(metric, value, owner, repository) {
  if (metric === 'releases') {
    const allowed = ['id', 'tag', 'title', 'url', 'publishedAt', 'prerelease', 'draft', 'assets'];
    const assetKeys = ['id', 'name', 'size', 'downloadUrl', 'downloadCount'];
    if (!Array.isArray(value) || value.length > 20) return false;
    for (const release of value) {
      if (!release || typeof release !== 'object' || Array.isArray(release) || Object.keys(release).some(key => !allowed.includes(key))
        || !Number.isSafeInteger(release.id) || !validText(release.tag, 200)
        || !(release.title == null || typeof release.title === 'string' && release.title.length <= 500)
        || !safeGitHubUrl(release.url, owner, repository)
        || !(release.publishedAt == null || validDate(release.publishedAt))) return false;
      const assets = release.assets ?? [];
      if (!Array.isArray(assets) || assets.length > 100 || !assets.every(asset => asset && typeof asset === 'object' && !Array.isArray(asset)
        && !Object.keys(asset).some(key => !assetKeys.includes(key)) && Number.isSafeInteger(asset.id)
        && validText(asset.name, 255) && (asset.size == null || Number.isSafeInteger(asset.size) && asset.size >= 0)
        && safeGitHubUrl(asset.downloadUrl, owner, repository)
        && (asset.downloadCount == null || Number.isSafeInteger(asset.downloadCount) && asset.downloadCount >= 0))) return false;
      if (release.prerelease != null && typeof release.prerelease !== 'boolean') return false;
      if (release.draft != null && typeof release.draft !== 'boolean') return false;
    }
    return true;
  }
  if (metric === 'stars') return exactKeys(value, ['count', 'url'])
    && (value.count === null || Number.isSafeInteger(value.count) && value.count >= 0)
    && (value.url === null || safeGitHubUrl(value.url, owner, repository));
  if (metric === 'feedback') {
    return Array.isArray(value) && value.length <= 20 && value.every(item => exactKeys(item,
      ['id', 'number', 'title', 'state', 'url', 'updatedAt', 'comments'])
      && Number.isSafeInteger(item.id) && Number.isSafeInteger(item.number) && validText(item.title, 500)
      && ['open', 'closed'].includes(item.state) && safeGitHubUrl(item.url, owner, repository)
      && (item.updatedAt === null || validDate(item.updatedAt)) && Number.isSafeInteger(item.comments) && item.comments >= 0);
  }
  if (metric === 'traffic') {
    const entries = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    const list = input => Array.isArray(input) && input.length <= 20 && input.every(item => exactKeys(item, ['timestamp', 'count', 'uniques'])
      && validDate(item.timestamp) && Number.isSafeInteger(item.count) && item.count >= 0
      && Number.isSafeInteger(item.uniques) && item.uniques >= 0);
    return exactKeys(entries, ['views', 'clones', 'viewCount', 'uniqueVisitors', 'cloneCount', 'uniqueCloners', 'window'])
      && list(entries.views) && list(entries.clones)
      && ['viewCount', 'uniqueVisitors', 'cloneCount', 'uniqueCloners'].every(key => Number.isSafeInteger(entries[key]) && entries[key] >= 0)
      && entries.window === 'last-14-days';
  }
  return false;
}

export function parseGitHubObservationPayload(row) {
  let payload;
  try { payload = JSON.parse(row.payload_json); } catch { throw new Error('recovery-github-observation-payload-invalid'); }
  if (!safeMetricPayload(row.metric, payload, row.repository_owner, row.repository_name)) throw new Error('recovery-github-observation-payload-invalid');
  if (row.metric === 'releases') payload = payload.map(release => ({
    id: release.id, tag: release.tag, title: typeof release.title === 'string' && release.title.trim() ? release.title : release.tag,
    url: release.url, publishedAt: release.publishedAt ?? null, prerelease: release.prerelease ?? false, draft: release.draft ?? false,
    assets: (release.assets ?? []).map(asset => ({ id: asset.id, name: asset.name, size: asset.size ?? 0,
      downloadUrl: asset.downloadUrl, downloadCount: asset.downloadCount ?? 0 })),
  }));
  return payload;
}

function snapshotParts(row) {
  let audience; let works; let source;
  try {
    audience = JSON.parse(row.audience_json);
    works = JSON.parse(row.works_json);
    source = row.source_json ? JSON.parse(row.source_json) : null;
  } catch { throw new Error('recovery-douyin-snapshot-invalid'); }
  const audienceKeys = new Set(['totalFollowers', 'netFollowerChange', 'followersGained', 'followersLost']);
  const workMetricKeys = new Set(['playCount', 'likeCount', 'commentCount', 'shareCount', 'favoriteCount',
    'completionRate', 'twoSecondBounceRate', 'followersGained']);
  const percentKeys = new Set(['completionRate', 'twoSecondBounceRate']);
  const safeNumberMap = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, metric]) => {
      if (!keys.has(key) || metric === null) return keys.has(key);
      let number = metric;
      let unit = '';
      if (typeof metric === 'string') {
        const match = metric.length <= 80 && !TEXT_CONTROL.test(metric)
          && metric.match(/^([+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)([%万亿]?)$/);
        if (!match) return false;
        number = Number(match[1].replaceAll(',', ''));
        unit = match[2];
      }
      if (!Number.isFinite(number)) return false;
      if (percentKeys.has(key)) return (unit === '' || unit === '%') && number >= 0 && number <= 100;
      if (number < 0 && key !== 'netFollowerChange') return false;
      if (unit === '万' || unit === '亿') {
        return Math.abs(number) <= Number.MAX_SAFE_INTEGER / (unit === '万' ? 10_000 : 100_000_000);
      }
      return unit === '' && Number.isSafeInteger(number);
    });
  const workKeys = new Set(['workId', 'title', 'releaseDate', 'releaseTime', 'visibility', 'metrics']);
  if (!safeNumberMap(audience, audienceKeys) || !Array.isArray(works) || works.length > 100
    || !works.every(work => work && Object.keys(work).every(key => workKeys.has(key))
      && (work.workId === undefined || validText(work.workId, 160))
      && validText(work.title, 500) && /^\d{4}-\d{2}-\d{2}$/.test(work.releaseDate)
      && (work.releaseTime === undefined || isDouyinReleaseTime(work.releaseTime))
      && work.visibility === 'published' && safeNumberMap(work.metrics, workMetricKeys))) {
    throw new Error('recovery-douyin-snapshot-invalid');
  }
  if (source !== null && (!exactKeys(source, ['kind', 'label', 'importedAt'])
    || !['manual', 'sample'].includes(source.kind) || !validText(source.label, 200)
    || !validDate(source.importedAt) || source.importedAt !== row.created_at)) throw new Error('recovery-douyin-snapshot-invalid');
  const worksOnly = row.works_coverage === 'latest_three_published_visible'
    && row.audience_period === '' && Object.keys(audience).length === 0 && source === null;
  if (!['complete', 'partial'].includes(row.quality) || (!worksOnly && !validText(row.audience_period, 120))
    || !validText(row.works_coverage, 120)) throw new Error('recovery-douyin-snapshot-invalid');
  return { audience_json: json(audience), works_json: json(works), source_json: source === null ? null : json(source) };
}

function parseRecord(type, value) {
  if (!TYPES.has(type) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('recovery-observation-record-invalid');
  if (type === 'project:github-observation') {
    const keys = ['observation_id', 'binding_id', 'project_id', 'project_card_id', 'repository_owner', 'repository_name', 'metric', 'captured_at', 'payload_json'];
    if (!exactKeys(value, keys) || !validText(value.observation_id, 200) || !validText(value.binding_id, 80)
      || !validText(value.project_id, 200) || !validText(value.project_card_id, 200)
      || !validText(value.repository_owner, 100) || !validText(value.repository_name, 100)
      || value.repository_owner !== value.repository_owner.toLowerCase() || value.repository_name !== value.repository_name.toLowerCase()
      || !METRICS.has(value.metric) || !validDate(value.captured_at)) throw new Error('recovery-github-observation-invalid');
    return { ...value, payload_json: json(parseGitHubObservationPayload(value)) };
  }
  if (type === 'project:douyin-binding') {
    const keys = ['account_identity', 'card_id', 'reader_scope', 'last_success_at', 'updated_at'];
    const local = value.reader_scope === 'manual-import' || value.reader_scope === 'sample-import';
    if (!exactKeys(value, keys) || !validText(value.account_identity, 100) || !validText(value.card_id, 80)
      || !(local || value.reader_scope === 'legacy' || value.reader_scope === value.card_id)
      || (value.last_success_at !== null && !validDate(value.last_success_at)) || !validDate(value.updated_at)) {
      throw new Error('recovery-douyin-binding-invalid');
    }
    return value;
  }
  const keys = ['snapshot_id', 'account_identity', 'card_id', 'observed_at', 'audience_period', 'works_coverage',
    'audience_json', 'works_json', 'quality', 'created_at', 'source_json'];
  if (!exactKeys(value, keys) || !validText(value.snapshot_id, 200) || !validText(value.account_identity, 100)
    || !validText(value.card_id, 80) || !validDate(value.observed_at) || !validDate(value.created_at)
    || Date.parse(value.observed_at) > Date.parse(value.created_at)) {
    throw new Error('recovery-douyin-snapshot-invalid');
  }
  return { ...value, ...snapshotParts(value) };
}

export function operatingObservationRecordIdentity(type, value) {
  const valid = parseRecord(type, value);
  if (type === 'project:github-observation') return valid.observation_id;
  if (type === 'project:douyin-binding') return json([valid.card_id, valid.account_identity]);
  return json([valid.card_id, valid.account_identity, valid.snapshot_id]);
}

export function readOperatingObservationRecords(db) {
  const records = [];
  const tableExists = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const rows = name => tableExists(name) ? db.prepare(`SELECT * FROM ${name}`).all() : [];
  const bindings = new Map();

  for (const row of rows('workbench_github_project_observations')) {
    try {
      const value = parseRecord('project:github-observation', row);
      records.push({ type: 'project:github-observation', id: operatingObservationRecordIdentity('project:github-observation', value),
        updatedAt: value.captured_at, value });
    } catch { /* One malformed historical observation must not block other confirmed records. */ }
  }

  for (const row of rows('workbench_preview_douyin_accounts')) {
    if (!row.card_id) continue;
    const value = parseRecord('project:douyin-binding', { account_identity: row.account_identity, card_id: row.card_id,
      reader_scope: row.reader_scope, last_success_at: row.last_success_at, updated_at: row.updated_at });
    bindings.set(value.account_identity, value);
    records.push({ type: 'project:douyin-binding', id: operatingObservationRecordIdentity('project:douyin-binding', value),
      updatedAt: value.updated_at, value });
  }

  const associations = rows('workbench_project_douyin_accounts');
  for (const [identity, binding] of bindings) {
    if (!associations.some(item => item.card_id === binding.card_id && item.account_identity === identity)) {
      associations.push({ card_id: binding.card_id, account_identity: identity });
    }
  }
  if (tableExists('workbench_preview_douyin_snapshots')) {
    for (const association of associations) {
      for (const row of db.prepare('SELECT * FROM workbench_preview_douyin_snapshots WHERE account_identity=?').all(association.account_identity)) {
        const value = parseRecord('project:douyin-snapshot', { snapshot_id: row.snapshot_id, account_identity: row.account_identity,
          card_id: association.card_id, observed_at: row.observed_at, audience_period: row.audience_period, works_coverage: row.works_coverage,
          audience_json: row.audience_json, works_json: row.works_json, quality: row.quality,
          created_at: row.created_at, source_json: row.source_json ?? null });
        records.push({ type: 'project:douyin-snapshot', id: operatingObservationRecordIdentity('project:douyin-snapshot', value),
          updatedAt: value.observed_at, value });
      }
    }
  }
  return records;
}

function sameRow(row, columns, values) {
  return Boolean(row) && columns.every((column, index) => row[column] === values[index]);
}

export function applyOperatingObservationRecord(db, item) {
  const value = parseRecord(item?.type, item?.value);
  const id = operatingObservationRecordIdentity(item.type, value);
  const timestamp = item.type === 'project:github-observation' ? value.captured_at
    : item.type === 'project:douyin-binding' ? value.updated_at : value.observed_at;
  if (item.id !== id || item.updatedAt !== timestamp || !validDate(item.updatedAt)) throw new Error('recovery-observation-record-identity-invalid');
  if (item.type === 'project:github-observation') {
    const binding = db.prepare('SELECT project_id,project_card_id FROM workbench_github_project_bindings WHERE binding_id=?')
      .get(value.binding_id);
    if (!binding || binding.project_id !== value.project_id || binding.project_card_id !== value.project_card_id
    ) {
      throw new Error('recovery-github-observation-binding-mismatch');
    }
    const columns = ['observation_id', 'binding_id', 'project_id', 'project_card_id', 'repository_owner', 'repository_name', 'metric', 'captured_at', 'payload_json'];
    const values = columns.map(column => value[column]);
    db.prepare(`INSERT OR IGNORE INTO workbench_github_project_observations (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...values);
    if (!sameRow(db.prepare(`SELECT ${columns.join(',')} FROM workbench_github_project_observations WHERE observation_id=?`).get(value.observation_id), columns, values)) {
      throw new Error('recovery-github-observation-conflict');
    }
    return { imported: true, type: item.type, id };
  }
  if (item.type === 'project:douyin-binding') {
    const local = value.reader_scope === 'manual-import' || value.reader_scope === 'sample-import';
    const readerScope = local ? value.reader_scope : value.card_id;
    const lastStatus = local ? 'local_import' : 'disconnected';
    db.prepare(`INSERT OR IGNORE INTO workbench_preview_douyin_accounts
      (account_identity,card_id,reader_scope,selected_work_json,tracking_enabled,last_attempt_day,last_status,last_success_at,last_snapshot_id,failure_count,next_allowed_at,updated_at)
      VALUES(?,?,?,NULL,0,NULL,?,?,NULL,0,NULL,?)`)
      .run(value.account_identity, value.card_id, readerScope, lastStatus, value.last_success_at, value.updated_at);
    const saved = db.prepare('SELECT * FROM workbench_preview_douyin_accounts WHERE account_identity=?').get(value.account_identity);
    if (!saved || saved.card_id !== value.card_id || saved.reader_scope !== readerScope || saved.tracking_enabled !== 0
      || saved.last_attempt_day !== null || saved.last_snapshot_id !== null || saved.failure_count !== 0
      || saved.next_allowed_at !== null || saved.last_status !== lastStatus
      || saved.last_success_at !== value.last_success_at || saved.updated_at !== value.updated_at) {
      throw new Error('recovery-douyin-binding-conflict');
    }
    db.prepare('INSERT OR IGNORE INTO workbench_project_douyin_accounts(card_id,account_identity) VALUES(?,?)')
      .run(value.card_id, value.account_identity);
    return { imported: true, type: item.type, id };
  }

  const binding = db.prepare('SELECT card_id FROM workbench_preview_douyin_accounts WHERE account_identity=?').get(value.account_identity);
  const association = db.prepare('SELECT 1 FROM workbench_project_douyin_accounts WHERE card_id=? AND account_identity=?')
    .get(value.card_id, value.account_identity);
  if ((!binding || binding.card_id !== value.card_id) && !association) throw new Error('recovery-douyin-snapshot-binding-mismatch');
  const columns = ['snapshot_id', 'account_identity', 'observed_at', 'audience_period', 'works_coverage', 'audience_json', 'works_json', 'quality', 'created_at', 'source_json'];
  const values = columns.map(column => value[column]);
  db.prepare(`INSERT OR IGNORE INTO workbench_preview_douyin_snapshots (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...values);
  if (!sameRow(db.prepare(`SELECT ${columns.join(',')} FROM workbench_preview_douyin_snapshots WHERE snapshot_id=?`).get(value.snapshot_id), columns, values)) {
    throw new Error('recovery-douyin-snapshot-conflict');
  }
  return { imported: true, type: item.type, id };
}
