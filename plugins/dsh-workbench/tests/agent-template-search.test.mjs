import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createAgentTemplateService } from '../src/host/agent-template-service.mjs';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  const service = createAgentTemplateService({ db, isOwnerAction: () => true });
  const add = (key, version, name, description = '') => service.registerAgentTemplate({
    templateId: `local:${key}`, version,
    preset: { ...BUILTIN_AGENT_PRESETS[0].preset, profile: { ...BUILTIN_AGENT_PRESETS[0].preset.profile, name, description } },
  });
  return { db, service, add };
}

describe('latest Agent template search', () => {
  it('searches current names and descriptions, trims queries and treats English case and wildcard characters predictably', () => {
    const { db, service, add } = fixture();
    try {
      add('review', 1, 'Release REVIEW', '归档整理与100%验证');
      add('literal', 1, '普通模板', 'literal_underscore');
      const ids = (query) => service.listAgentTemplates({ query, source: 'local' }).items.map((item) => item.templateId);
      expect(ids(' review ')).toEqual(['local:review']);
      expect(ids('归档整理')).toEqual(['local:review']);
      expect(ids('%')).toEqual(['local:review']);
      expect(ids('_')).toEqual(['local:literal']);
      expect(ids("' OR 1=1 --")).toEqual([]);
      expect(ids('   ')).toEqual(['local:literal', 'local:review']);
    } finally { db.close(); }
  });

  it('never promotes a matching older version into a latest-only search result', () => {
    const { db, service, add } = fixture();
    try {
      add('renamed', 1, '旧归档名称', '旧用途');
      add('renamed', 2, '新评审名称', '新用途');
      expect(service.listAgentTemplates({ query: '旧', source: 'local' }).items).toEqual([]);
      const result = service.listAgentTemplates({ query: '新', source: 'local' });
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({ templateId: 'local:renamed', version: 2 });
      expect(service.getAgentTemplate({ templateId: 'local:renamed', version: 1 }).preset.profile.name).toBe('旧归档名称');
    } finally { db.close(); }
  });

  it('paginates the matching latest set without omissions and preserves the no-filter contract', () => {
    const { db, service, add } = fixture();
    try {
      for (let index = 0; index < 11; index++) {
        add(`batch-${index}`, 1, `匹配模板${index}`, '中文用途');
        if (index % 2 === 0) add(`batch-${index}`, 2, `匹配模板${index}新版`, '中文用途');
      }
      add('unrelated', 1, '其他', '其他');
      const before = db.prepare('SELECT total_changes() AS count').get().count;
      const items = []; let afterId = '';
      do {
        const page = service.listAgentTemplates({ query: '中文用途', source: 'local', limit: 3, afterId });
        items.push(...page.items); afterId = page.nextAfterId;
      } while (afterId);
      expect(items).toHaveLength(11);
      expect(new Set(items.map((item) => item.templateId)).size).toBe(11);
      expect(service.listAgentTemplates({ source: 'builtin' }).items).toHaveLength(BUILTIN_AGENT_PRESETS.length);
      expect(service.listAgentTemplates().items).toHaveLength(BUILTIN_AGENT_PRESETS.length + 12);
      expect(service.listAgentTemplates({ query: '不存在' })).toMatchObject({ items: [], nextAfterId: null });
      expect(db.prepare('SELECT total_changes() AS count').get().count).toBe(before);
    } finally { db.close(); }
  });

  it('rejects invalid filters without changing the registry', () => {
    const { db, service } = fixture();
    try {
      for (const input of [{ query: 'x'.repeat(121) }, { query: null }, { query: {} }, { source: 'marketplace' }, { source: null }]) {
        expect(() => service.listAgentTemplates(input)).toThrow('invalid-query');
      }
      const input = {}; Object.defineProperty(input, 'query', { enumerable: true, get() { throw new Error('must-not-invoke'); } });
      expect(() => service.listAgentTemplates(input)).toThrow('invalid-input');
      expect(service.listAgentTemplates().items).toHaveLength(BUILTIN_AGENT_PRESETS.length);
    } finally { db.close(); }
  });
});
