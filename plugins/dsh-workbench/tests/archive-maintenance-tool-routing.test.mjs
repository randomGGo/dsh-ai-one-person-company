import { afterEach, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createArchiveGovernanceTools } from '../src/host/archive-governance-tools.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const directories = [];
const stores = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('archive maintenance task-bound tool routing', () => {
  it('requires an acknowledged dispatch assignment for dispatched proposals and routine apply', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-maintenance-tools-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const card = store.getCard('dsh-workbench-default-card-v1-workbench');
    const sourceTask = store.createHandoff({ goal: 'synthetic maintenance source', cardId: card.id,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const archiveTask = store.createHandoff({ goal: 'synthetic dispatched archive maintenance', cardId: card.id,
      agentId: DEFAULT_ARCHIVE_AGENT_ID, requestId: randomUUID() });
    const sessionId = randomUUID();
    const requestId = randomUUID();
    store.recordAgentSession({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id, sessionId,
      scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default' } });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run(sessionId, requestId, archiveTask.id);

    const assignment = { assignmentId: 'assignment-1', sourceKind: 'handoff', sourceId: sourceTask.id,
      sourceDigest: 'b'.repeat(64), projectName: card.projectName, cardId: card.id,
      archiveHandoffId: archiveTask.id, status: 'pending' };
    const dispatch = {
      listForCurrentArchiveTask: vi.fn(() => ({ ready: true, items: assignment.archiveHandoffId === archiveTask.id ? [assignment] : [] })),
      acknowledgeForCurrentArchiveTask: vi.fn(({ assignmentId }) => {
        if (assignmentId !== assignment.assignmentId) throw new Error('archive-maintenance-assignment-not-found');
        assignment.status = 'acknowledged';
        return assignment;
      }),
      resolveAssignment: vi.fn(({ archiveTaskId, targetHandoffId }) => assignment.status === 'acknowledged'
        && archiveTaskId === archiveTask.id && targetHandoffId === sourceTask.id
        ? { ...assignment, queueStatus: 'acknowledged' } : null),
    };
    const proposal = { id: 'proposal-1', sourceId: sourceTask.id, sourceKind: 'handoff', sourceDigest: assignment.sourceDigest,
      checkpointVersion: null, proposalDigest: 'c'.repeat(64), status: 'proposed' };
    const archiveMaintenance = {
      createProposal: vi.fn(async () => proposal),
      getSummary: vi.fn(() => proposal),
      listRoutineWriterPoliciesForProposal: vi.fn(async () => [{ policyId: 'policy-1', sectionId: 'status' }]),
      applyRoutineProposal: vi.fn(async (input) => ({ ...proposal, status: 'written', input })),
    };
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
    const als = new AsyncLocalStorage();
    const factory = createArchiveGovernanceTools({ store, agentRegistry: registry, defineTool: (definition) => definition,
      archiveMaintenance, archiveMaintenanceDispatch: dispatch, archiveInbox: { receive: vi.fn() },
      contextGovernance: { scanSessionGovernanceQueue: vi.fn(), scanRequiredMaintenanceQueue: vi.fn() },
      authorizeToolOperation: vi.fn(() => true),
      resolveCurrentAgentContext: () => ({ actorId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id,
        handoffId: archiveTask.id, sessionId, requestId }),
      runWithIdentity: (identity, operation) => als.run(identity, operation),
    });
    const dispose = factory.install(agent, archiveTask.id, requestId);
    try {
      const definition = definitions.get('workbench_archive_governance');
      const exec = { agent, name: definition.name };
      await expect(definition.execute({ operation: 'create-maintenance-proposal', sourceId: sourceTask.id,
        sourceKind: 'handoff', sourceDigest: assignment.sourceDigest, relativePath: 'project/status.md', proposalText: 'synthetic' }, exec))
        .rejects.toThrow('archive-maintenance-dispatch-acknowledgement-required');
      await definition.execute({ operation: 'acknowledge-maintenance-dispatch', assignmentId: assignment.assignmentId }, exec);
      await definition.execute({ operation: 'create-maintenance-proposal', sourceId: sourceTask.id,
        sourceKind: 'handoff', sourceDigest: assignment.sourceDigest, relativePath: 'project/status.md', proposalText: 'synthetic' }, exec);
      await definition.execute({ operation: 'list-routine-policies', proposalId: proposal.id }, exec);
      const applied = JSON.parse((await definition.execute({ operation: 'apply-routine-proposal', proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest, policyId: 'policy-1', attemptId: 'attempt-1' }, exec)).result);
      expect(applied.status).toBe('written');
      expect(archiveMaintenance.applyRoutineProposal).toHaveBeenCalledWith({ id: proposal.id,
        proposalDigest: proposal.proposalDigest, policyId: 'policy-1', attemptId: 'attempt-1' });
      expect(dispatch.resolveAssignment).toHaveBeenCalled();
    } finally { dispose(); }
  });

  it('keeps an existing non-dispatch proposal route available when no assignment exists', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-maintenance-legacy-tool-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const card = store.getCard('dsh-workbench-default-card-v1-workbench');
    const sourceTask = store.createHandoff({ goal: 'synthetic manual source', cardId: card.id,
      agentId: DEFAULT_CEO_AGENT_ID, requestId: randomUUID() });
    const archiveTask = store.createHandoff({ goal: 'synthetic manual archive task', cardId: card.id,
      agentId: DEFAULT_ARCHIVE_AGENT_ID, requestId: randomUUID() });
    const sessionId = randomUUID();
    const requestId = randomUUID();
    store.recordAgentSession({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id, sessionId,
      scopeDigest: 'd'.repeat(64), modelSelection: { source: 'dsh-default' } });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run(sessionId, requestId, archiveTask.id);
    const agent = { id: sessionId, session: { id: sessionId }, ctx: null };
    const definitions = new Map();
    const tools = { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, owner) { return owner === agent ? definitions.get(name) : undefined; }, modeFor(owner) { return owner === agent ? 'native' : 'none'; } };
    agent.ctx = { tools };
    const registry = { get: (id) => id === sessionId ? agent : undefined, currentInitiator: () => agent,
      withInitiator: (_agent, operation) => operation() };
    const createProposal = vi.fn(async () => ({ id: 'manual-proposal' }));
    const factory = createArchiveGovernanceTools({ store, agentRegistry: registry, defineTool: (definition) => definition,
      archiveMaintenance: { createProposal }, archiveMaintenanceDispatch: { listForCurrentArchiveTask: () => ({ ready: true, items: [] }) },
      archiveInbox: { receive: vi.fn() }, contextGovernance: { scanSessionGovernanceQueue: vi.fn(), scanRequiredMaintenanceQueue: vi.fn() },
      authorizeToolOperation: vi.fn(() => true),
      resolveCurrentAgentContext: () => ({ actorId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id,
        handoffId: archiveTask.id, sessionId, requestId }), runWithIdentity: (_identity, operation) => operation(),
    });
    const dispose = factory.install(agent, archiveTask.id, requestId);
    try {
      const definition = definitions.get('workbench_archive_governance');
      await definition.execute({ operation: 'create-maintenance-proposal', sourceId: sourceTask.id,
        relativePath: 'project/status.md', proposalText: 'synthetic' }, { agent, name: definition.name });
      expect(createProposal).toHaveBeenCalledWith(expect.objectContaining({ sourceId: sourceTask.id,
        maintenanceHandoffId: archiveTask.id, proposalText: 'synthetic' }));
    } finally { dispose(); }
  });

  it('denies archive tool execution when no trusted operation authorizer is configured', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-maintenance-tool-no-authorizer-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const card = store.getCard('dsh-workbench-default-card-v1-workbench');
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic archive task', cardId: card.id, agentId: DEFAULT_ARCHIVE_AGENT_ID });
    const sessionId = randomUUID();
    const requestId = randomUUID();
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run(sessionId, requestId, handoff.id);
    const agent = { id: sessionId, session: { id: sessionId }, ctx: null };
    const definitions = new Map();
    const tools = { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, owner) { return owner === agent ? definitions.get(name) : undefined; }, modeFor(owner) { return owner === agent ? 'native' : 'none'; } };
    agent.ctx = { tools };
    const registry = { get: (id) => id === sessionId ? agent : undefined, currentInitiator: () => agent, withInitiator: (_agent, operation) => operation() };
    const factory = createArchiveGovernanceTools({ store, agentRegistry: registry, defineTool: (definition) => definition,
      archiveMaintenance: { createProposal: vi.fn() }, archiveInbox: { receive: vi.fn() },
      contextGovernance: { scanSessionGovernanceQueue: vi.fn(), scanRequiredMaintenanceQueue: vi.fn() },
      resolveCurrentAgentContext: () => ({ actorId: DEFAULT_ARCHIVE_AGENT_ID, taskId: handoff.id, handoffId: handoff.id, sessionId, requestId }),
      runWithIdentity: (_identity, operation) => operation(),
    });
    const dispose = factory.install(agent, handoff.id, requestId);
    try {
      const definition = definitions.get('workbench_archive_governance');
      await expect(definition.execute({ operation: 'scan-maintenance-queue' }, { agent, name: definition.name }))
        .rejects.toThrow('archive-governance-tool-operation-not-authorized');
    } finally { dispose(); }
  });
});
