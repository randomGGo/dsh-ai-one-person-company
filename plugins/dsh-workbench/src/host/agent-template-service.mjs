import { createHash } from 'node:crypto';
import { validateAgentPreset } from '../shared/agent-preset.mjs';
import { BUILTIN_AGENT_PRESETS } from '../shared/agent-preset-catalog.mjs';
import { resolveAgentPresetSkills } from '../shared/agent-preset-skills.mjs';

const TABLE = `CREATE TABLE IF NOT EXISTS workbench_agent_templates (
  template_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
  digest TEXT NOT NULL, preset_json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(template_id, version)
)`;
const idPattern = /^(builtin|local):[a-z0-9]+(?:-[a-z0-9]+)*$/;

function fields(input, allowed, required = allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new Error('agent-template-invalid-input');
  const result = {};
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!allowed.includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('agent-template-invalid-input');
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) throw new Error('agent-template-invalid-input');
  return result;
}
function ref(input, extra = []) {
  const value = fields(input, ['templateId', 'version', ...extra]);
  if (typeof value.templateId !== 'string' || value.templateId.length > 80 || !idPattern.test(value.templateId)
    || !Number.isSafeInteger(value.version) || value.version < 1 || value.version > 1_000_000) throw new Error('agent-template-invalid-reference');
  return value;
}
function packageValue(preset) {
  const parsed = validateAgentPreset(preset);
  if (!parsed.valid) throw new Error('agent-template-invalid-v1-package');
  return parsed.preset;
}
function digest(preset) { return createHash('sha256').update(JSON.stringify(preset)).digest('hex'); }
function record(templateId, version, preset, createdAt = null) {
  return { contractVersion: 1, templateId, version, source: { kind: templateId.startsWith('builtin:') ? 'builtin' : 'local' },
    digest: digest(preset), preset, createdAt };
}
function summary({ preset, ...value }) { return structuredClone({ ...value, name: preset.profile.name, description: preset.profile.description }); }

// Registry is configuration storage only. Owner authority is supplied by the Host,
// never inferred from a template's text, role label, source or caller arguments.
export function createAgentTemplateService({ db, isOwnerAction, getSkills = () => [] }) {
  db.exec(TABLE); // Additive migration; existing agents and old packages are untouched.
  const builtins = BUILTIN_AGENT_PRESETS.map(({ key, version, preset }) => record(`builtin:${key}`, version, packageValue(preset)));
  // Seed each released built-in version once. Upgrade adds versions; it never
  // rewrites a previous package or any Agent created from it.
  db.exec('SAVEPOINT agent_template_seed');
  try {
    for (const value of builtins) {
      const existing = db.prepare('SELECT digest FROM workbench_agent_templates WHERE template_id=? AND version=?').get(value.templateId, value.version);
      if (existing && existing.digest !== value.digest) throw new Error('agent-template-builtin-version-conflict');
      if (!existing) db.prepare('INSERT INTO workbench_agent_templates VALUES(?,?,?,?,?)')
        .run(value.templateId, value.version, value.digest, JSON.stringify(value.preset), new Date().toISOString());
    }
    db.exec('RELEASE agent_template_seed');
  } catch (error) { db.exec('ROLLBACK TO agent_template_seed; RELEASE agent_template_seed'); throw error; }
  const owner = () => { if (isOwnerAction?.() !== true) throw new Error('agent-template-owner-required'); };
  const get = (input) => {
    const { templateId, version } = ref(input);
    const row = db.prepare('SELECT * FROM workbench_agent_templates WHERE template_id=? AND version=?').get(templateId, version);
    if (!row) throw new Error('agent-template-version-not-found');
    const value = record(templateId, version, packageValue(JSON.parse(row.preset_json)), row.created_at);
    if (value.digest !== row.digest) throw new Error('agent-template-integrity-mismatch');
    return value;
  };
  return Object.freeze({
    registerAgentTemplate(input) {
      owner();
      const { templateId, version, preset: raw } = ref(input, ['preset']);
      if (!templateId.startsWith('local:')) throw new Error('agent-template-builtin-read-only');
      const preset = packageValue(raw);
      const next = record(templateId, version, preset);
      db.exec('SAVEPOINT agent_template_register');
      try {
        const existing = db.prepare('SELECT digest FROM workbench_agent_templates WHERE template_id=? AND version=?').get(templateId, version);
        if (existing) {
          if (existing.digest !== next.digest) throw new Error('agent-template-version-conflict');
          return summary(get({ templateId, version }));
        }
        const latest = db.prepare('SELECT MAX(version) AS version FROM workbench_agent_templates WHERE template_id=?').get(templateId).version;
        if (latest !== null && version <= latest) throw new Error('agent-template-version-must-increase');
        // Bounded local catalogue, no URLs, provider credentials or executable payloads.
        if (db.prepare('SELECT COUNT(*) AS count FROM workbench_agent_templates').get().count >= 2000) throw new Error('agent-template-registry-full');
        db.prepare('INSERT INTO workbench_agent_templates VALUES(?,?,?,?,?)').run(templateId, version, next.digest, JSON.stringify(preset), new Date().toISOString());
        return summary(get({ templateId, version }));
      } catch (error) { db.exec('ROLLBACK TO agent_template_register'); throw error; }
      finally { db.exec('RELEASE agent_template_register'); }
    },
    listAgentTemplates(input = {}) {
      owner();
      const { afterId = '', limit = 50, query = '', source = 'all' } = fields(input, ['afterId', 'limit', 'query', 'source'], []);
      if (typeof afterId !== 'string' || (afterId !== '' && (afterId.length > 80 || !idPattern.test(afterId)))
        || !Number.isInteger(limit) || limit < 1 || limit > 100 || typeof query !== 'string' || query.length > 120
        || !['all', 'builtin', 'local'].includes(source)) throw new Error('agent-template-invalid-query');
      const text = query.trim();
      // Select the latest version before filtering: an obsolete matching name must
      // never resurface an old version as though it were the current template.
      const rows = db.prepare(`SELECT t.template_id, t.version FROM workbench_agent_templates t
        WHERE t.template_id > ?
          AND t.version = (SELECT MAX(v.version) FROM workbench_agent_templates v WHERE v.template_id=t.template_id)
          AND (? = 'all' OR substr(t.template_id, 1, instr(t.template_id, ':') - 1) = ?)
          AND (? = '' OR instr(lower(json_extract(t.preset_json, '$.profile.name')), lower(?)) > 0
            OR instr(lower(json_extract(t.preset_json, '$.profile.description')), lower(?)) > 0)
        ORDER BY t.template_id LIMIT ?`).all(afterId, source, source, text, text, text, limit + 1);
      const entries = rows.map((row) => get({ templateId: row.template_id, version: row.version }));
      const items = entries.slice(0, limit).map(summary);
      return { contractVersion: 1, items, nextAfterId: entries.length > limit ? items.at(-1).templateId : null };
    },
    listAgentTemplateVersions(input) {
      owner();
      const { templateId, beforeVersion = 1_000_001, limit = 20 } = fields(input, ['templateId', 'beforeVersion', 'limit'], ['templateId']);
      ref({ templateId, version: 1 });
      if (!Number.isInteger(beforeVersion) || beforeVersion < 1 || beforeVersion > 1_000_001
        || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('agent-template-invalid-version-query');
      const rows = db.prepare(`SELECT version FROM workbench_agent_templates WHERE template_id=? AND version<?
        ORDER BY version DESC LIMIT ?`).all(templateId, beforeVersion, limit + 1);
      const items = rows.slice(0, limit).map(({ version }) => summary(get({ templateId, version })));
      return { items, nextBeforeVersion: rows.length > limit ? items.at(-1).version : null };
    },
    getAgentTemplate(input) { owner(); return get(input); },
    previewAgentTemplate(input) {
      owner();
      const { templateId, version, expectedDigest } = ref(input, ['expectedDigest']);
      if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('agent-template-preview-digest-required');
      const value = get({ templateId, version });
      if (value.digest !== expectedDigest) throw new Error('agent-template-preview-stale');
      return { ...value, ...resolveAgentPresetSkills(value.preset.profile.skills, getSkills(), { allowManualSelection: true }),
        createsAgent: false, grantsPermissions: false, startsTask: false };
    },
  });
}

// Internal read projection for task-scoped staffing advice. No seeding, writes,
// Owner impersonation, or executable profile instructions are exposed here.
export function readAgentTemplateStaffingCatalog(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_agent_templates'").get()) return [];
  const rows = db.prepare(`SELECT t.* FROM workbench_agent_templates t WHERE t.version =
    (SELECT MAX(v.version) FROM workbench_agent_templates v WHERE v.template_id=t.template_id)
    ORDER BY t.template_id LIMIT 2001`).all();
  if (rows.length > 2000) throw new Error('agent-template-registry-full');
  return rows.map(row => {
    ref({ templateId: row.template_id, version: row.version });
    const value = record(row.template_id, row.version, packageValue(JSON.parse(row.preset_json)));
    if (value.digest !== row.digest) throw new Error('agent-template-integrity-mismatch');
    const { name, description, skills, deliverables } = value.preset.profile;
    return { templateId: value.templateId, version: value.version, digest: value.digest,
      source: value.source, name, description, skills, deliverables };
  });
}
