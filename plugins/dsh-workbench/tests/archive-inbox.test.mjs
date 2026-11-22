import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createArchiveInboxService } from '../src/host/archive-inbox.mjs';

const databases = [];
const digest = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const stable = (value) => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;

function fixture() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  const handoffs = new Map([
    ['task-a', { id: 'task-a', agentId: 'agent-a', snapshot: { card: { projectName: 'project-a' } }, execution: { status: 'running' } }],
    ['task-a2', { id: 'task-a2', agentId: 'agent-a', snapshot: { card: { projectName: 'project-c' } }, execution: { status: 'running' } }],
    ['task-b', { id: 'task-b', agentId: 'agent-b', snapshot: { card: { projectName: 'project-a' } }, execution: { status: 'running' } }],
    ['task-c', { id: 'task-c', agentId: 'agent-c', snapshot: { card: { projectName: 'project-c' } }, execution: { status: 'running' } }],
  ]);
  const store = {
    db,
    listAgents: () => [
      { id: 'agent-a', status: 'enabled', projectName: 'project-a' },
      { id: 'agent-b', status: 'enabled', projectName: 'project-a' },
      { id: 'agent-c', status: 'enabled', projectName: 'project-c' },
      { id: 'dsh-workbench-default-org-v1-ceo', status: 'enabled', projectName: null },
      { id: 'dsh-workbench-default-org-v1-archive', status: 'enabled', projectName: null },
    ],
    getHandoff: (id) => handoffs.get(id) ?? null,
  };
  let current = { employeeId: 'agent-a', taskId: 'task-a' };
  const service = () => createArchiveInboxService({ store, resolveEmployeeIdentity: () => current });
  return { store, service, setCurrent: (identity) => { current = identity; } };
}

function handoffPayload() {
  const core = { taskId: 'task-a', targetTaskId: 'task-a', projectName: 'project-a', summary: '已完成合成检查，等待审查。', evidenceRefs: ['fixture:review-1'] };
  return { kind: 'archive_handoff', ...core, summaryDigest: digest(stable(core)) };
}

afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe('durable archive inbox', () => {
  it('deduplicates stable deliveries and keeps interrupted claims unknown until the same recipient reconciles', () => {
    const f = fixture();
    const inbox = f.service();
    const input = { deliveryId: 'delivery-1', dedupKey: 'task-a:review-1', recipientAgentId: 'agent-b', recipientTaskId: 'task-b', payload: handoffPayload() };
    const first = inbox.receive(input);
    expect(first).toMatchObject({ status: 'pending', senderAgentId: 'agent-a', sourceTaskId: 'task-a', projectName: 'project-a' });
    expect(inbox.receive(input)).toMatchObject({ deliveryId: first.deliveryId, status: 'pending' });
    expect(() => inbox.receive({ ...input, payload: { ...input.payload, summary: 'different' } })).toThrow('archive-inbox-payload-digest-invalid');

    f.setCurrent({ employeeId: 'agent-b', taskId: 'task-b' });
    const claimed = inbox.claim(first.deliveryId);
    const restarted = f.service();
    expect(restarted.get(first.deliveryId)).toMatchObject({ status: 'outcome_unknown', claimId: claimed.claimId });
    expect(() => restarted.claim(first.deliveryId)).toThrow('archive-inbox-outcome-unknown');
    f.setCurrent({ employeeId: 'agent-c', taskId: 'task-c' });
    expect(() => restarted.reconcile({ deliveryId: first.deliveryId, claimId: claimed.claimId, receipt: { deliveryId: first.deliveryId, payloadDigest: first.payloadDigest } })).toThrow('archive-inbox-recipient-mismatch');
    f.setCurrent({ employeeId: 'agent-b', taskId: 'task-b' });
    expect(() => restarted.reconcile({ deliveryId: first.deliveryId, claimId: claimed.claimId, receipt: { deliveryId: first.deliveryId, payloadDigest: '0'.repeat(64) } })).toThrow('archive-inbox-reconcile-evidence-required');
    expect(() => restarted.reconcile({ deliveryId: first.deliveryId, claimId: claimed.claimId, receipt: { deliveryId: first.deliveryId, payloadDigest: first.payloadDigest, detail: 'x'.repeat(16 * 1024) } })).toThrow('archive-inbox-reconcile-evidence-required');
    expect(restarted.reconcile({ deliveryId: first.deliveryId, claimId: claimed.claimId, receipt: { deliveryId: first.deliveryId, payloadDigest: first.payloadDigest } })).toMatchObject({ status: 'acknowledged' });
    f.setCurrent({ employeeId: 'agent-a', taskId: 'task-a' });
    expect(restarted.get(first.deliveryId)).toMatchObject({ status: 'acknowledged' });
    f.setCurrent({ employeeId: 'agent-a', taskId: 'task-a2' });
    expect(() => restarted.get(first.deliveryId)).toThrow('archive-inbox-access-denied');
  });

  it('blocks cross-project recipients and unbound source tasks', () => {
    const f = fixture();
    const inbox = f.service();
    expect(() => inbox.receive({ deliveryId: 'delivery-2', dedupKey: 'task-a:other-project', recipientAgentId: 'agent-c', recipientTaskId: 'task-c', payload: handoffPayload() })).toThrow('archive-inbox-project-scope-denied');
    f.setCurrent({ employeeId: 'agent-a', taskId: 'missing-task' });
    expect(() => f.service().receive({ deliveryId: 'delivery-3', dedupKey: 'unbound', recipientAgentId: 'agent-b', recipientTaskId: 'task-b', payload: handoffPayload() })).toThrow('archive-inbox-employee-unavailable');
  });
});
