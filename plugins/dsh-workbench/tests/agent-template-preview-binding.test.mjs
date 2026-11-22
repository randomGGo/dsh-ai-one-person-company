import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createAgentTemplateService } from '../src/host/agent-template-service.mjs';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  let owner = true;
  let skills = [];
  const service = createAgentTemplateService({ db, isOwnerAction: () => owner, getSkills: () => skills });
  const register = (templateId, version, name = '合成模板') => {
    const preset = structuredClone(BUILTIN_AGENT_PRESETS[0].preset);
    preset.profile.name = name;
    preset.profile.skills = ['合成技能'];
    return service.registerAgentTemplate({ templateId, version, preset });
  };
  const snapshot = () => ({
    rows: db.prepare('SELECT * FROM workbench_agent_templates ORDER BY template_id, version').all(),
    totalChanges: db.prepare('SELECT total_changes() AS n').get().n,
  });
  return { db, service, register, snapshot, setOwner: value => { owner = value; }, setSkills: value => { skills = value; } };
}
const reference = value => ({ templateId: value.templateId, version: value.version, expectedDigest: value.digest });

// Synthetic in-memory fixtures only: no installed DSH, real members or model calls.
describe('template preview identity, version and content binding', () => {
  it('rejects a different template content digest even when its version matches', () => {
    const f = fixture();
    try {
      const first = f.register('local:binding-first', 1, '第一个');
      const second = f.register('local:binding-second', 1, '第二个');
      const before = f.snapshot();
      expect(() => f.service.previewAgentTemplate({ ...reference(first), expectedDigest: second.digest })).toThrow('preview-stale');
      expect(f.service.previewAgentTemplate(reference(first)).preset.profile.name).toBe('第一个');
      expect(f.snapshot()).toEqual(before);
    } finally { f.db.close(); }
  });

  it('keeps an old explicit preview valid after upgrade but rejects swapping old and new digests', () => {
    const f = fixture();
    try {
      const old = f.register('local:binding-version', 1, '旧内容');
      const next = f.register(old.templateId, 2, '新内容');
      const before = f.snapshot();
      expect(f.service.listAgentTemplates({ source: 'local' }).items).toHaveLength(1);
      expect(f.service.listAgentTemplates({ source: 'local' }).items[0].version).toBe(2);
      expect(f.service.previewAgentTemplate(reference(old)).preset.profile.name).toBe('旧内容');
      expect(f.service.previewAgentTemplate(reference(next)).preset.profile.name).toBe('新内容');
      for (const [value, other] of [[old, next], [next, old]]) {
        expect(() => f.service.previewAgentTemplate({ ...reference(value), expectedDigest: other.digest })).toThrow('preview-stale');
      }
      expect(f.snapshot()).toEqual(before);
    } finally { f.db.close(); }
  });

  it('treats a digest as content identity, not an owner authorization or template identifier', () => {
    const f = fixture();
    try {
      const first = f.register('local:binding-identical-a', 1);
      const second = f.register('local:binding-identical-b', 1);
      expect(first.digest).toBe(second.digest);
      expect(f.service.previewAgentTemplate(reference(second)).templateId).toBe(second.templateId);
      const before = f.snapshot();
      f.setOwner(false);
      expect(() => f.service.previewAgentTemplate(reference(first))).toThrow('owner-required');
      f.setOwner(true);
      expect(f.service.previewAgentTemplate(reference(first)).templateId).toBe(first.templateId);
      expect(f.snapshot()).toEqual(before);
    } finally { f.db.close(); }
  });

  it('re-resolves changed local skills without mutating the pinned package or persisting preview results', () => {
    const f = fixture();
    try {
      const saved = f.register('local:binding-skills', 1);
      const before = f.snapshot();
      f.setSkills([{ id: 'synthetic-one', name: '合成技能' }]);
      const preview = f.service.previewAgentTemplate(reference(saved));
      expect(preview.skillIds).toEqual(['synthetic-one']);
      preview.preset.profile.name = '外部修改';
      preview.skillIds.push('forged');
      f.setSkills([{ id: 'synthetic-one', name: '合成技能' }, { id: 'synthetic-two', name: '合成技能' }]);
      const ambiguous = f.service.previewAgentTemplate(reference(saved));
      expect(ambiguous).toMatchObject({ digest: saved.digest, skillIds: [], unresolvedSkills: ['合成技能'], createsAgent: false, grantsPermissions: false, startsTask: false });
      expect(ambiguous.preset.profile.name).toBe('合成模板');
      f.setSkills([]);
      expect(f.service.previewAgentTemplate(reference(saved)).unresolvedSkills).toEqual(['合成技能']);
      expect(f.snapshot()).toEqual(before);
    } finally { f.db.close(); }
  });

  it('fails closed for malformed digests and missing explicit references without changing the registry', () => {
    const f = fixture();
    try {
      const saved = f.register('local:binding-invalid', 1);
      const before = f.snapshot();
      for (const expectedDigest of ['', 'a'.repeat(63), 'a'.repeat(65), 'G'.repeat(64), null, 1]) {
        expect(() => f.service.previewAgentTemplate({ ...reference(saved), expectedDigest })).toThrow('preview-digest-required');
      }
      for (const key of ['templateId', 'version', 'expectedDigest']) {
        const invalid = reference(saved); delete invalid[key];
        expect(() => f.service.previewAgentTemplate(invalid)).toThrow('invalid-input');
      }
      expect(f.snapshot()).toEqual(before);
    } finally { f.db.close(); }
  });
});
