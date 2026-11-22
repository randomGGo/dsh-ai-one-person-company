import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';

const cleanup = [];
afterEach(() => { for (const f of cleanup.splice(0)) { f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }); } });
async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rework-reservation-gates-'));
  const f = { directory, store: new WorkbenchStore(directory) }; cleanup.push(f);
  f.store.saveCard({ title: 'Synthetic project seed', projectName: 'Synthetic' });
  f.store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT, rel_path TEXT, created_at TEXT)');
  const agent = await f.store.createAgent({ name: 'Synthetic reserved executor', projectName: 'Synthetic' });
  const card = f.store.saveCard({ title: 'Synthetic reservation', projectName: 'Synthetic', responsibleAgentId: agent.id });
  const make = () => f.store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic only', cardId: card.id, agentId: agent.id });
  const handoff = make(), ordinary = make();
  f.store.db.exec(`CREATE TABLE workbench_recovered_review_rework_approvals (receipt_id TEXT PRIMARY KEY, revoked_at TEXT);
    CREATE TABLE workbench_recovered_review_rework_scopes (
      receipt_id TEXT PRIMARY KEY REFERENCES workbench_recovered_review_rework_approvals(receipt_id),
      handoff_id TEXT UNIQUE NOT NULL REFERENCES workbench_handoffs(id), scope_json TEXT NOT NULL,
      scope_digest TEXT NOT NULL, created_at TEXT NOT NULL);`);
  f.store.db.prepare('INSERT INTO workbench_recovered_review_rework_approvals VALUES (?,NULL)').run('synthetic-receipt');
  f.store.db.prepare('INSERT INTO workbench_recovered_review_rework_scopes VALUES (?,?,?,?,?)')
    .run('synthetic-receipt', handoff.id, '{}', '0'.repeat(64), new Date().toISOString());
  return Object.assign(f, { handoff, ordinary, agent });
}
const blocked = 'recovered-review-rework-reservation-not-executable';
const calls = {
  queue: (s,id) => s.queueHandoffExecution(id),
  nativePreview: (s,id) => s.previewNativeTextAuthorization({ handoffId:id, provider:'synthetic', model:'synthetic' }),
  nativeIssue: (s,id) => s.issueNativeTextAuthorization({ handoffId:id }),
  sessionRecord: (s,id) => s.recordAgentSession({ handoffId:id }),
  chooseNew: (s,id) => s.chooseNewSessionForHandoff(id),
  chooseReuse: (s,id) => s.reserveManagedSessionReuse({ handoffId:id }),
  sessionBinding: (s,id) => s.compareAndSwapAgentSessionBinding({ taskId:id }),
  sessionSwitch: (s,id) => s.requestAgentSessionSwitch({ taskId:id }),
  continuationReserve: (s,id) => s.reserveOwnerTaskContinuation({ handoffId:id }),
  continuationStart: (s,id) => s.startOwnerTaskContinuation({ handoffId:id }),
  directClaim: (s,id) => s.claimHandoffExecution(id, 'synthetic-request'),
  sessionSet: (s,id) => s.setHandoffSession(id, 'synthetic-session'),
  modelSet: (s,id) => s.setHandoffExecutionModelSelection(id),
  sourceBind: (s,id) => s.bindExecutionSource(id),
  running: (s,id) => s.markHandoffRunning(id),
  prompt: (s,id) => s.markHandoffPromptIntent(id),
  osPreview: (s,id) => s.getExecutionPermissionApprovalPreview({ handoffId:id }),
  osApprove: (s,id) => s.approveExecutionPermissionRequest({ handoffId:id }),
  osPlan: (s,id) => s.getOsExecutionPreparedPlan(id),
  osPrompt: (s,id) => s.markOsExecutionPromptIntent({ handoffId:id }),
  osRequest: (s,id) => s.createExecutionPermissionRequest({ handoffId:id }),
  parkedReclaim: (s,id) => s.reclaimParkedExecutionSlot({ handoffId:id }),
  completion: (s,id) => s.completeHandoffExecution(id),
  osProposal: (s,id) => s.createOsActionProposal({ sourceHandoffId:id }),
  isolation: (s,id) => s.assertExecutionIsolation({ handoffId:id, phase:'claim' }),
};
describe('immutable rework reservations cannot execute through ordinary Store paths', () => {
  it.each(Object.entries(calls))('%s rejects live and revoked reservations without writes', async (_name, call) => {
    const f = await fixture();
    const before = f.store.getHandoff(f.handoff.id);
    for (const revoked of [false,true]) {
      if (revoked) f.store.db.prepare('UPDATE workbench_recovered_review_rework_approvals SET revoked_at=?').run(new Date().toISOString());
      const changes = f.store.db.prepare('SELECT total_changes() AS n').get().n;
      expect(() => call(f.store,f.handoff.id)).toThrow(blocked);
      expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(changes);
      expect(f.store.getHandoff(f.handoff.id)).toEqual(before);
    }
  });
  it('keeps unrelated Native previews unchanged and persists the denial across reopen', async () => {
    const f = await fixture();
    expect(f.store.previewNativeTextAuthorization({ handoffId:f.ordinary.id, provider:'synthetic', model:'synthetic' })).toBeTruthy();
    expect(f.store.getNativeTextAuthorizationPreflight(f.handoff.id)).toEqual({ current:false, status:'reserved-not-executable' });
    f.store.close(); f.store = new WorkbenchStore(f.directory);
    expect(() => f.store.queueHandoffExecution(f.handoff.id)).toThrow(blocked);
    expect(f.store.isReservedReviewReworkHandoff(f.ordinary.id)).toBe(false);
  });
  it('fails closed at scheduler and model gates even with injected queue/runtime state', async () => {
    const f = await fixture(), id = f.handoff.id;
    f.store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'queued',?)").run(id,new Date().toISOString());
    expect(f.store.claimNextQueuedExecution('synthetic-request','synthetic-session',id)).toBeNull();
    expect(f.store.getHandoff(id).execution.sessionId).toBeNull();
    f.store.db.prepare("UPDATE workbench_execution_queue SET state='claimed' WHERE handoff_id=?").run(id);
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id='synthetic-session',execution_request_id='synthetic-request' WHERE id=?").run(id);
    const input = { sessionId:'synthetic-session',requestId:'synthetic-request',provider:'synthetic',model:'synthetic' };
    expect(f.store.authorizeNativeModelRoute(input)).toEqual({ authorized:false,covered:true });
    expect(f.store.authorizeNativeModelRequest(input)).toEqual({ authorized:false,covered:true });
    expect(f.store.isGoalWorkflowContinuationTaskValid({ handoff_id:id },f.store.getHandoff(id))).toBe(false);
    expect(f.store.getNativeTextAuthorization(id)).toBeNull();
  });
});
