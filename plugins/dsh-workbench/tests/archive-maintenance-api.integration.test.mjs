import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createNativeArchiveMaintenanceWriter } from '../src/host/native-archive-writer.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../src/shared/default-organization.mjs';

const fixtures = [];
const apis = [];
const relativePath = '02-项目档案/合成项目/notes.md';
const baseline = '# Synthetic archive note\nOriginal fixture only.\n';
const proposal = '# Synthetic archive note\nReviewed fixture update.\n';

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const directory of fixtures.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe('archive maintenance preview API integration', () => {
  it('reads by persisted archive grant and blocks writes until owner and independent review evidence exist', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-maintenance-api-'));
    fixtures.push(base);
    const stateDir = path.join(base, 'state');
    const servedRoot = path.join(base, 'served');
    const archiveRoot = path.join(base, 'archive');
    await Promise.all([
      fs.mkdir(stateDir), fs.mkdir(servedRoot),
      fs.mkdir(path.dirname(path.join(archiveRoot, ...relativePath.split('/'))), { recursive: true }),
    ]);
    await fs.writeFile(path.join(archiveRoot, ...relativePath.split('/')), baseline, 'utf8');

    const createApi = () => createPreviewApi({
      WorkbenchStore,
      fixtureFactory: createFixtureAdapter,
      stateDir,
      localTextExecutionEnv: {},
      archiveWorkspaceFactory: ({ store, stateDir: currentState }) => createArchiveWorkspace({
        store, stateDir: currentState, servedRoot, documentsDir: path.join(base, 'Documents'),
      }),
      archiveWriterFactory: ({ store, archiveWorkspace }) => ({
        writeGuarded: createNativeArchiveMaintenanceWriter({ store, archiveWorkspace }),
      }),
    });
    let api = await createApi();
    apis.push(api);
    await api.call('bindArchiveLocation', [archiveRoot]);
    const { bindingId } = await api.call('getArchiveLocation', []);
    const { digest } = await api.call('previewArchiveConnection', [bindingId]);
    await api.call('syncArchiveCards', [bindingId, digest]);
    const workspace = await api.call('getWorkspace', []);
    const card = workspace.cards.find((item) => item.projectName === '合成项目');
    expect(card).toBeTruthy();
    await api.call('saveCardArchiveLink', [card.id, relativePath]);
    const location = await api.call('getArchiveLocation', []);
    const agent = workspace.agents.find((item) => item.id === card.responsibleAgentId);
    const archiveAgent = workspace.agents.find((item) => item.id === DEFAULT_ARCHIVE_AGENT_ID);
    await api.call('updateAgent', [{
      id: archiveAgent.id, name: archiveAgent.name, description: archiveAgent.description, managerId: archiveAgent.managerId,
      projectName: archiveAgent.projectName, deliverables: archiveAgent.deliverables, color: archiveAgent.color,
      cardIds: archiveAgent.cardIds, instructions: archiveAgent.instructions,
      archiveGrants: [{ path: relativePath, archiveBindingId: location.bindingId, operations: ['read'] }],
    }]);

    const source = await api.call('createHandoff', [{ requestId: randomUUID(), goal: 'Review synthetic archive summary', cardId: card.id, agentId: agent.id }]);
    const plan = await api.callFromSameOriginPreview('updateGoalWorkflow', [{
      handoffId: source.id, action: 'plan', steps: [{ title: 'Review summary', acceptance: 'The result is reviewable.' }],
    }]);
    const dispatched = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: source.id, action: 'dispatch', stepId: plan.steps[0].id }]);
    await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: source.id, action: 'submit', stepId: plan.steps[0].id, summary: 'Accepted synthetic result.' }]);
    const accepted = await api.callFromSameOriginPreview('updateGoalWorkflow', [{
      handoffId: source.id, action: 'review', stepId: plan.steps[0].id, decision: 'accept', note: 'Synthetic acceptance.',
    }]);
    expect(accepted.status).toBe('complete');

    const maintenance = await api.call('createHandoff', [{ requestId: randomUUID(), goal: 'Review the linked archive note', cardId: card.id, agentId: archiveAgent.id }]);
    const created = await api.callFromSameOriginPreview('createArchiveMaintenanceProposal', [{
      sourceId: source.id, maintenanceHandoffId: maintenance.id, relativePath, proposalText: proposal,
    }]);
    const ownerView = await api.callFromSameOriginPreview('getArchiveMaintenanceOwnerView', [{ id: created.id }]);
    expect(ownerView).toMatchObject({ baselineText: baseline, currentMatchesBaseline: true, proposalText: proposal });
    await expect(api.call('applyArchiveMaintenanceProposal', [{ id: created.id, proposalDigest: created.proposalDigest, confirmed: true }]))
      .rejects.toThrow('same-origin-preview-required');
    await expect(api.callFromSameOriginPreview('applyArchiveMaintenanceProposal', [{ id: created.id, proposalDigest: created.proposalDigest, confirmed: true }]))
      .rejects.toThrow('archive-maintenance-owner-review-required');
    expect(await fs.readFile(path.join(archiveRoot, ...relativePath.split('/')), 'utf8')).toBe(baseline);
    expect(await api.callFromSameOriginPreview('getArchiveMaintenanceSummary', [{ id: created.id }])).toMatchObject({ status: 'proposed' });
    expect(dispatched.status).toBe('active');
  }, 30_000);
});
