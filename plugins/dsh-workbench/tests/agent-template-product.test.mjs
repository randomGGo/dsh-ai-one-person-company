import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';

describe('Owner-only Agent template product integration', () => {
  it('routes query/register/preview through the existing Owner channel, never Agent creation or execution', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-template-product-'));
    const store = new WorkbenchStore(stateDir);
    ensureDefaultOrganization(store);
    let product;
    try {
      product = await createDesktopProduct({ store, stateDir });
      const before = store.org.listAgents();
      expect(() => product.actions.listAgentTemplates({})).toThrow('owner-required');
      expect(() => product.actions.registerAgentTemplate({})).toThrow('owner-required');
      const result = await product.invokeOwnerAction('listAgentTemplates', [{}]);
      expect(result.items.length).toBe(BUILTIN_AGENT_PRESETS.length);
      const saved = await product.invokeOwnerAction('registerAgentTemplate', [{ templateId: 'local:synthetic-owner', version: 1, preset: BUILTIN_AGENT_PRESETS[0].preset }]);
      const preview = await product.invokeOwnerAction('previewAgentTemplate', [{ templateId: saved.templateId, version: saved.version, expectedDigest: saved.digest }]);
      expect(preview.preset).toEqual(BUILTIN_AGENT_PRESETS[0].preset);
      expect(preview.createsAgent).toBe(false);
      expect(store.org.listAgents()).toEqual(before);
      expect(Object.hasOwn(product.actions, 'createAgentFromTemplate')).toBe(false);
    } finally {
      await product?.close(); store.close(); fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
