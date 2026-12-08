import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAgentTemplateService } from '../src/host/agent-template-service.mjs';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';

const preset = () => structuredClone(BUILTIN_AGENT_PRESETS[0].preset);
const input = (version = 1) => ({ templateId: 'local:synthetic-review', version, preset: preset() });
function fixture() {
  const db = new DatabaseSync(':memory:');
  let owner = true;
  let skills = [];
  const service = createAgentTemplateService({ db, isOwnerAction: () => owner, getSkills: () => skills });
  return { db, service, setOwner(value) { owner = value; }, setSkills(value) { skills = value; } };
}

describe('versioned Agent template registry', () => {
  it('uses the same v1 package for built-in and local sources and only exposes bounded summaries in lists', () => {
    const { db, service } = fixture();
    try {
      const saved = service.registerAgentTemplate(input());
      expect(saved).toMatchObject({ contractVersion: 1, templateId: 'local:synthetic-review', version: 1, source: { kind: 'local' } });
      const all = [];
      let afterId = '';
      do {
        const page = service.listAgentTemplates({ afterId, limit: 2 });
        expect(page.items.length).toBeLessThanOrEqual(2);
        all.push(...page.items); afterId = page.nextAfterId;
      } while (afterId);
      expect(all.map(item => item.templateId).sort())
        .toEqual([...new Set(BUILTIN_AGENT_PRESETS.map(item => 'builtin:' + item.key)), saved.templateId].sort());
      expect(all.every((item) => !Object.hasOwn(item, 'preset') && !Object.hasOwn(item, 'instructions'))).toBe(true);
      for (const item of all) {
        const value = service.getAgentTemplate({ templateId: item.templateId, version: item.version });
        expect(value.preset.type).toBe('agent-preset');
        expect(value.preset.schemaVersion).toBe(1);
      }
      const first = service.listAgentTemplates().items[0]; first.source.kind = 'forged';
      expect(service.listAgentTemplates().items[0].source.kind).toBe('builtin');
    } finally { db.close(); }
  });

  it('keeps immutable old versions and idempotent same-content registration, without touching existing members', () => {
    const { db, service } = fixture();
    try {
      db.exec("CREATE TABLE synthetic_members(name TEXT); INSERT INTO synthetic_members VALUES('user edited name')");
      const old = input(); const saved = service.registerAgentTemplate(old);
      expect(service.registerAgentTemplate(old)).toEqual(saved);
      old.preset.profile.name = 'Changed';
      expect(() => service.registerAgentTemplate(old)).toThrow('version-conflict');
      const next = { ...old, version: 3 }; service.registerAgentTemplate(next);
      expect(service.getAgentTemplate({ templateId: saved.templateId, version: 1 }).preset.profile.name).not.toBe('Changed');
      expect(service.listAgentTemplates().items.at(-1).version).toBe(3);
      const latest = service.listAgentTemplateVersions({ templateId: saved.templateId, limit: 1 });
      expect(latest).toMatchObject({ items: [{ version: 3 }], nextBeforeVersion: 3 });
      expect(service.listAgentTemplateVersions({ templateId: saved.templateId, beforeVersion: latest.nextBeforeVersion }))
        .toEqual({ items: [saved], nextBeforeVersion: null });
      expect(() => service.registerAgentTemplate({ ...next, version: 2 })).toThrow('must-increase');
      expect(db.prepare('SELECT * FROM synthetic_members').all()[0].name).toBe('user edited name');
      const returned = service.getAgentTemplate({ templateId: saved.templateId, version: 3 }); returned.preset.profile.name = 'local edits';
      expect(service.getAgentTemplate({ templateId: saved.templateId, version: 3 }).preset.profile.name).toBe('Changed');
    } finally { db.close(); }
  });

  it('pins preview to an explicit version and digest and resolves current local skills without creating anything', () => {
    const { db, service, setSkills } = fixture();
    try {
      const raw = input(); raw.preset.profile.skills = ['one', 'missing', 'duplicate'];
      const saved = service.registerAgentTemplate(raw);
      const reference = { templateId: saved.templateId, version: saved.version, expectedDigest: saved.digest };
      setSkills([{ id: 'only', name: 'one' }, { id: 'a', name: 'duplicate' }, { id: 'b', name: 'duplicate' }]);
      const preview = service.previewAgentTemplate(reference);
      expect(preview).toMatchObject({ skillIds: ['only'], unresolvedSkills: ['missing', 'duplicate'], createsAgent: false, grantsPermissions: false, startsTask: false });
      setSkills([]);
      expect(service.previewAgentTemplate(reference).unresolvedSkills).toEqual(raw.preset.profile.skills);
      expect(() => service.previewAgentTemplate({ ...reference, expectedDigest: '0'.repeat(64) })).toThrow('preview-stale');
      expect(() => service.previewAgentTemplate({ ...reference, version: 2 })).toThrow('version-not-found');
      expect(() => service.previewAgentTemplate({ templateId: saved.templateId, version: 1 })).toThrow('invalid-input');
    } finally { db.close(); }
  });

  it('previews a saved template with more matches than can be attached by offering manual selection', () => {
    const { db, service, setSkills } = fixture();
    try {
      const skills = Array.from({ length: 13 }, (_, index) => ({ id: `skill-${index}`, name: `Skill ${index}` }));
      const raw = input();
      raw.preset.profile.skills = skills.map(({ name }) => name);
      const saved = service.registerAgentTemplate(raw);
      const reference = { templateId: saved.templateId, version: saved.version, expectedDigest: saved.digest };
      setSkills(skills);
      expect(service.previewAgentTemplate(reference)).toMatchObject({
        preset: raw.preset, skillIds: [], unresolvedSkills: raw.preset.profile.skills, requiresSkillSelection: true,
        createsAgent: false, grantsPermissions: false, startsTask: false,
      });
      setSkills(skills.slice(0, 12));
      expect(service.previewAgentTemplate(reference)).toMatchObject({
        skillIds: skills.slice(0, 12).map(({ id }) => id), unresolvedSkills: [skills[12].name],
      });
    } finally { db.close(); }
  });

  it('rejects spoofed source, identity, unsupported versions and untrusted fields before storage', () => {
    const { db, service } = fixture();
    try {
      for (const value of [
        { ...input(), source: { kind: 'marketplace' } },
        { ...input(), templateId: 'builtin:software-requirements' },
        { ...input(), version: 0 }, { ...input(), version: 1.2 },
        { ...input(), preset: { ...preset(), schemaVersion: 2 } },
        { ...input(), preset: { ...preset(), profile: { ...preset().profile, permissions: ['all'] } } },
      ]) expect(() => service.registerAgentTemplate(value)).toThrow();
      const hidden = input(); Object.defineProperty(hidden, 'owner', { value: true });
      expect(() => service.registerAgentTemplate(hidden)).toThrow('invalid-input');
      expect(() => service.listAgentTemplates({ limit: 101 })).toThrow('invalid-query');
      expect(() => service.listAgentTemplates({ afterId: 'https://example.invalid' })).toThrow('invalid-query');
      expect(db.prepare("SELECT COUNT(*) AS n FROM workbench_agent_templates WHERE template_id LIKE 'local:%'").get().n).toBe(0);
    } finally { db.close(); }
  });

  it('denies direct employee/HR calls to every operation, including with forged owner fields', () => {
    const { db, service, setOwner } = fixture();
    try {
      setOwner(false);
      expect(() => service.registerAgentTemplate({ ...input(), owner: true })).toThrow('owner-required');
      expect(() => service.listAgentTemplates()).toThrow('owner-required');
      expect(() => service.getAgentTemplate({ templateId: 'builtin:software-requirements', version: 1 })).toThrow('owner-required');
      expect(() => service.previewAgentTemplate({})).toThrow('owner-required');
    } finally { db.close(); }
  });

  it('preserves stored versions across reopen, applies additive initialization twice and detects tampering', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-template-test-'));
    const filename = path.join(dir, 'synthetic.sqlite');
    let db = new DatabaseSync(filename);
    try {
      let service = createAgentTemplateService({ db, isOwnerAction: () => true });
      const saved = service.registerAgentTemplate(input());
      db.close(); db = new DatabaseSync(filename);
      service = createAgentTemplateService({ db, isOwnerAction: () => true });
      expect(service.getAgentTemplate({ templateId: saved.templateId, version: 1 }).digest).toBe(saved.digest);
      db.prepare('UPDATE workbench_agent_templates SET digest=? WHERE template_id=?').run('0'.repeat(64), saved.templateId);
      expect(() => service.getAgentTemplate({ templateId: saved.templateId, version: 1 })).toThrow('integrity-mismatch');
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
