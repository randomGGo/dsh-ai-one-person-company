import { afterEach, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createArchiveInboxService } from '../src/host/archive-inbox.mjs';
import { createArchiveGovernanceTools } from '../src/host/archive-governance-tools.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const directories = [];
const stores = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('archive governance Agent tool', () => {
  it('computes a trusted inbox digest and durably reads back a delivery through the actual tool execute method', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-archive-tool-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const card = store.getCard('dsh-workbench-default-card-v1-workbench');
    const sourceTask = store.createHandoff({ goal: 'synthetic CEO sender task', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const archiveTask = store.createHandoff({ goal: 'synthetic archive receiver task', cardId: card.id, agentId: DEFAULT_ARCHIVE_AGENT_ID, requestId: randomUUID() });
    const sessionId = randomUUID();
    const requestId = randomUUID();
    store.recordAgentSession({ employeeId: DEFAULT_CEO_AGENT_ID, taskId: sourceTask.id, sessionId,
      scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default' } });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run(sessionId, requestId, sourceTask.id);

    const als = new AsyncLocalStorage();
    const inbox = createArchiveInboxService({ store, resolveEmployeeIdentity: () => als.getStore() ?? null });
    const agent = { id: sessionId, session: { id: sessionId }, ctx: null };
    const definitions = new Map();
    const tools = {
      register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, owner) { return owner === agent ? definitions.get(name) : undefined; },
      modeFor(owner) { return owner === agent ? 'native' : 'none'; },
    };
    agent.ctx = { tools };
    const registry = { get: (id) => id === sessionId ? agent : undefined, currentInitiator: () => agent,
      withInitiator: (_agent, operation) => operation() };
    const assessOutcome = vi.fn(async (input) => ({ ...input, status: 'assessed' }));
    const readAssignedSource = vi.fn(async (input) => ({ ...input, summary: 'synthetic assigned summary' }));
    const factory = createArchiveGovernanceTools({ store, agentRegistry: registry, defineTool: (definition) => definition,
      archiveMaintenance: { createProposal: vi.fn() }, archiveInbox: inbox,
      contextGovernance: { scanSessionGovernanceQueue: vi.fn(), assessMaintenanceOutcomeAsArchive: assessOutcome,
        readAssignedMaintenanceSource: readAssignedSource },
      authorizeToolOperation: async () => true,
      resolveCurrentAgentContext: () => ({ actorId: DEFAULT_CEO_AGENT_ID, taskId: sourceTask.id, handoffId: sourceTask.id, sessionId, requestId }),
      runWithIdentity: (identity, operation) => als.run(identity, operation),
    });
    const dispose = factory.install(agent, sourceTask.id, requestId);
    const definition = definitions.get('workbench_archive_governance');
    const exec = { agent, name: definition.name };
    const result = await definition.execute({ operation: 'inbox-receive', deliveryId: randomUUID(), dedupKey: randomUUID(),
      recipientAgentId: DEFAULT_ARCHIVE_AGENT_ID, recipientTaskId: archiveTask.id,
      payload: { kind: 'archive_handoff', targetTaskId: sourceTask.id, projectName: sourceTask.snapshot.card.projectName, summary: 'Synthetic evidence handoff', evidenceRefs: ['task:synthetic'] } }, exec);
    const receipt = JSON.parse(result.result);
    expect(receipt).toMatchObject({ status: 'pending', senderAgentId: DEFAULT_CEO_AGENT_ID, sourceTaskId: sourceTask.id, recipientTaskId: archiveTask.id });
    expect(receipt.payload.summaryDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(als.run({ employeeId: DEFAULT_CEO_AGENT_ID, taskId: sourceTask.id }, () => inbox.get(receipt.deliveryId))).toMatchObject({
      deliveryId: receipt.deliveryId, payloadDigest: receipt.payloadDigest, status: 'pending', payload: { taskId: sourceTask.id },
    });
    const outcome = JSON.parse((await definition.execute({ operation: 'assess-maintenance-outcome', outcomeSourceKind: 'handoff_runtime',
      sourceId: sourceTask.id, sourceDigest: 'b'.repeat(64), disposition: 'no-content-change', note: 'synthetic' }, exec)).result);
    expect(outcome).toMatchObject({ sourceKind: 'handoff_runtime', status: 'assessed' });
    expect(assessOutcome).toHaveBeenCalledWith({ sourceKind: 'handoff_runtime', sourceId: sourceTask.id,
      sourceDigest: 'b'.repeat(64), disposition: 'no-content-change', note: 'synthetic', evidenceRefs: [] });
    const sourcePacket = JSON.parse((await definition.execute({ operation: 'read-assigned-source', assignedSourceKind: 'checkpoint',
      sourceId: sourceTask.id, sourceDigest: 'c'.repeat(64), checkpointVersion: 3 }, exec)).result);
    expect(sourcePacket).toMatchObject({ sourceKind: 'checkpoint', summary: 'synthetic assigned summary' });
    expect(readAssignedSource).toHaveBeenCalledWith({ sourceKind: 'checkpoint', sourceId: sourceTask.id, sourceDigest: 'c'.repeat(64), checkpointVersion: 3 });
    expect(factory.allows(exec)).toBe(true);
    dispose();
    expect(factory.allows(exec)).toBe(false);
  });
});
