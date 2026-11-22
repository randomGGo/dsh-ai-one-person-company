import { describe, expect, it } from 'vitest';
import { agentDraftPreviewFromPresetFile } from '../src/client/agent-preset-file.mjs';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';

const preset = () => structuredClone(BUILTIN_AGENT_PRESETS[0].preset);
const importValue = value => agentDraftPreviewFromPresetFile(JSON.stringify(value), [], []);

describe('preset import recovery messages without relaxing validation', () => {
  it('distinguishes malformed JSON, oversized files and unsupported versions', () => {
    expect(() => agentDraftPreviewFromPresetFile('{broken', [])).toThrow('不是有效的 JSON');
    expect(() => agentDraftPreviewFromPresetFile('x'.repeat(65537), [])).toThrow('不超过 64 KiB');
    expect(() => importValue({ ...preset(), schemaVersion: 2 })).toThrow('仅支持 v1');
  });

  it('names the missing or oversized editable field without leaking its content', () => {
    for (const [field, hint, max] of [
      ['name', '成员名称', 80], ['description', '职责说明', 600],
      ['instructions', '工作指令', 20000], ['deliverables', '交付要求', 2000],
    ]) {
      const missing = preset(); delete missing.profile[field];
      expect(() => importValue(missing)).toThrow(hint);
      const large = preset(); large.profile[field] = 'x'.repeat(max + 1);
      expect(() => importValue(large)).toThrow(hint);
    }
    const duplicate = preset(); duplicate.profile.skills = ['synthetic', 'synthetic'];
    expect(() => importValue(duplicate)).toThrow('技能名称重复');
  });

  it('retains the package boundary for unsupported fields and mixed errors, with no embedded file values', () => {
    for (const bad of [
      { ...preset(), credential: 'synthetic-secret-never-echo' },
      { ...preset(), schemaVersion: 2, profile: { ...preset().profile, name: '' } },
      null,
    ]) {
      let error;
      try { importValue(bad); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('不接受身份、模型或权限字段');
      expect(error.message).not.toContain('synthetic-secret-never-echo');
    }
  });

  it('allows a valid retry after each rejected file and leaves the source package unchanged', () => {
    const value = preset(); const before = structuredClone(value);
    for (const invalid of ['{bad', JSON.stringify({ ...value, schemaVersion: 2 })]) {
      expect(() => agentDraftPreviewFromPresetFile(invalid, [])).toThrow('配置包格式无效');
      expect(importValue(value).profile).toEqual(value.profile);
    }
    expect(value).toEqual(before);
  });
});
