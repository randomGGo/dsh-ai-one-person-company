import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentEditMatchesConfiguration, agentManagementDraftFromProfile, applyAgentProfileVersionToDraft } from '../src/client/agent-management.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';

describe('Owner-only Agent template product integration', () => {
  it('records a source version, guards active tasks, and can restore the previous profile by the same Agent ID', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-template-application-'));
    const store = new WorkbenchStore(stateDir);
    ensureDefaultOrganization(store);
    let product;
    try {
      product = await createDesktopProduct({ store, stateDir });
      const preset = BUILTIN_AGENT_PRESETS[0].preset;
      const register = async (version, proposed) => {
        const { templateId, digest } = await product.invokeOwnerAction('registerAgentTemplate',
          [{ templateId: 'local:synthetic-application', version, preset: proposed }]);
        return { templateId, version, digest };
      };
      const v1 = await register(1, preset);
      const card = store.saveCard({ title: '合成项目', projectName: '合成模板项目' });
      const create = { requestId: randomUUID(), name: '合成成员', projectName: card.projectName, cardIds: [card.id],
        description: '个人职责', instructions: '# 原始', templateSource: v1 };
      const created = await store.createAgent(create);
      expect((await store.createAgent(create)).id).toBe(created.id);
      const v2 = await register(2, { ...preset, profile: { ...preset.profile, instructions: '# 已核对版本' } });
      const read = () => store.listAgents().find(item => item.id === created.id);
      const original = read();
      expect(original.templateSource).toEqual(v1);
      const change = { ...agentManagementDraftFromProfile(original), expectedEditRevision: original.editRevision,
        instructions: '# 已核对版本', templateSource: v2 };
      expect(() => store.updateAgent({ ...change, templateSource: { ...v2, digest: '0'.repeat(64) } }))
        .toThrow('agent-template-source-invalid');

      const task = store.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: created.id, goal: '原任务' });
      const noChange = { ...agentManagementDraftFromProfile(original), expectedEditRevision: original.editRevision, templateSource: v1 };
      expect((await store.updateAgent(noChange)).editRevision).toBe(original.editRevision);
      await expect(store.updateAgent(change)).rejects.toThrow('agent-template-active-tasks');
      expect(read().templateSource).toEqual(v1);
      expect(store.listAgentProfileVersions(created.id)).toHaveLength(1);
      store.db.prepare("UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?").run(task.id);

      const updated = await store.updateAgent(change);
      expect(updated).toMatchObject({ id: created.id, cardIds: [card.id], description: '个人职责', instructions: '# 已核对版本', templateSource: v2 });
      expect(() => store.updateAgent(change)).toThrow('agent-edit-conflict');
      expect(agentEditMatchesConfiguration(change, read())).toBe(true);
      const versions = store.listAgentProfileVersions(created.id);
      expect(versions.map(item => item.templateSource)).toEqual([v2, v1]);
      const previous = store.getAgentProfileVersion(created.id, versions[1].versionId);
      const revert = applyAgentProfileVersionToDraft(agentManagementDraftFromProfile(read()), previous, store.getOrganizationCatalog(), v2);
      expect(await store.updateAgent({ ...revert, expectedEditRevision: updated.editRevision })).toMatchObject({
        id: created.id, cardIds: [card.id], instructions: '# 原始', templateSource: v1,
      });
      expect(store.listAgentProfileVersions(created.id)).toHaveLength(3);
      expect(store.getHandoff(task.id)).toMatchObject({ id: task.id, agentId: created.id, execution: { status: 'failed' } });
    } finally {
      await product?.close(); store.close(); fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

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
