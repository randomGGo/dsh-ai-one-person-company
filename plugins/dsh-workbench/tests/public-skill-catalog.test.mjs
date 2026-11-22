import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicSkillCatalog } from '../src/host/public-skill-catalog.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { agentDraftPreviewFromPublicSkillSource } from '../src/client/agent-skill-file.mjs';

const sourceUrl = 'https://github.com/anthropics/skills/blob/1780c5e5a552fd4d1c9d6a7b0cab26b0c2bef064/skills/docx/SKILL.md';
const skillText = '---\nname: sample-skill\ndescription: Synthetic fixture\nlicense: Complete terms in LICENSE.txt\n---\n\n# Fixture';

describe('public skill source preview', () => {
  it('reads only the normalized raw GitHub text and returns a stable content fingerprint', async () => {
    const request = vi.fn(async (url) => ({ statusCode: 200, body: skillText }));
    const catalog = createPublicSkillCatalog({ lookup: async () => ({ address: '185.199.108.133', family: 4 }), request });
    const preview = await catalog.preview({ url: sourceUrl });
    expect(request).toHaveBeenCalledWith(new URL('https://raw.githubusercontent.com/anthropics/skills/1780c5e5a552fd4d1c9d6a7b0cab26b0c2bef064/skills/docx/SKILL.md'),
      { address: '185.199.108.133', family: 4 });
    expect(preview.text).toBe(skillText);
    expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.sourceUrl).toBe(sourceUrl);
  });

  it('rejects unknown hosts and private DNS results before any text request', async () => {
    const request = vi.fn();
    const catalog = createPublicSkillCatalog({ lookup: async () => ({ address: '127.0.0.1', family: 4 }), request });
    await expect(catalog.preview({ url: 'https://example.com/x/SKILL.md' })).rejects.toThrow('unsupported-public-skill-host');
    const rawCatalog = createPublicSkillCatalog({ lookup: async () => ({ address: '10.0.0.2', family: 4 }), request });
    await expect(rawCatalog.preview({ url: 'https://raw.githubusercontent.com/a/b/main/SKILL.md' })).rejects.toThrow('public-skill-host-not-public');
    const ipv6Catalog = createPublicSkillCatalog({ lookup: async () => ({ address: '2001:db8::1', family: 6 }), request });
    await expect(ipv6Catalog.preview({ url: 'https://raw.githubusercontent.com/a/b/main/SKILL.md' })).rejects.toThrow('public-skill-host-not-public');
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects non-blob GitHub paths, query strings, redirects, and oversized bodies', async () => {
    const catalog = createPublicSkillCatalog({ lookup: async () => ({ address: '185.199.108.133', family: 4 }),
      request: async (_url, _address) => ({ statusCode: 302, body: '' }) });
    await expect(catalog.preview({ url: 'https://github.com/a/b/tree/main/SKILL.md' })).rejects.toThrow('unsupported-public-skill-url');
    await expect(catalog.preview({ url: `${sourceUrl}?download=1` })).rejects.toThrow('invalid-public-skill-url');
    await expect(catalog.preview({ url: sourceUrl })).rejects.toThrow('public-skill-redirect-rejected');
    const large = createPublicSkillCatalog({ lookup: async () => ({ address: '185.199.108.133', family: 4 }),
      request: async () => ({ statusCode: 200, body: 'x'.repeat(100_001) }) });
    await expect(large.preview({ url: sourceUrl })).rejects.toThrow('public-skill-invalid-text');
  });

  it('requires an Owner through the Host remote before the fetch action runs', async () => {
    const preview = vi.fn(async () => ({ text: skillText }));
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: class { constructor(ctx) { this.ctx = ctx; } } });
    const store = {};
    const product = { invokeOwnerAction: (method, args) => method === 'previewPublicSkillSource' ? preview(...args) : null };
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const agent = new Service({ invocation: { peer: { principal: { kind: 'agent' } } } }, store, {}, product);
    await expect(agent.invokeProductAction({ method: 'previewPublicSkillSource', args: [{ url: sourceUrl }] })).rejects.toThrow('owner-required');
    expect(preview).not.toHaveBeenCalled();
    await expect(owner.invokeProductAction({ method: 'previewPublicSkillSource', args: [{ url: sourceUrl }] })).resolves.toEqual({ value: { text: skillText } });
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('saves a reviewed import as a SQLite Agent draft with its source fingerprint and reads it back', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-public-skill-preview-'));
    const store = new WorkbenchStore(stateDir);
    try {
      const catalog = createPublicSkillCatalog({ lookup: async () => ({ address: '185.199.108.133', family: 4 }),
        request: async () => ({ statusCode: 200, body: skillText }) });
      const preview = await catalog.preview({ url: sourceUrl });
      const reviewed = agentDraftPreviewFromPublicSkillSource(preview);
      const licenseUrl = 'https://github.com/anthropics/skills/blob/1780c5e5a552fd4d1c9d6a7b0cab26b0c2bef064/skills/docx/LICENSE.txt';
      expect(reviewed.draft.license).toBe('Complete terms in LICENSE.txt');
      expect(reviewed.licenseSourceUrl).toBe(licenseUrl);
      expect(reviewed.draft.instructions).toContain(`许可证元数据：${reviewed.draft.license}\n许可证文件来源 URL：${licenseUrl}`);
      const saved = await store.createAgent({ ...reviewed.draft, managerId: null });
      expect(store.listAgents().find(({ id }) => id === saved.id)).toMatchObject({
        name: 'sample-skill', description: 'Synthetic fixture', instructions: reviewed.draft.instructions,
      });
      expect(saved.instructions).toContain(preview.fingerprint);
      expect(saved.instructions).toContain(`许可证元数据：${reviewed.draft.license}\n许可证文件来源 URL：${licenseUrl}`);
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
