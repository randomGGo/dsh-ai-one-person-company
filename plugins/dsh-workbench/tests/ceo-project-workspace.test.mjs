import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createCeoProjectWorkspace } from '../src/host/ceo-project-workspace.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const resources = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const { store, directory } of resources.splice(0)) {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-project-workspace-'));
  const store = new WorkbenchStore(directory);
  resources.push({ store, directory });
  ensureDefaultOrganization(store);
  const card = store.saveCard({ title: 'Synthetic project card', projectName: 'Synthetic project' });
  const handoff = store.createHandoff({ requestId: randomUUID(), cardId: card.id,
    agentId: DEFAULT_CEO_AGENT_ID, goal: 'Write a module in the synthetic project' });
  const workflow = createGoalWorkflowService(store);
  const selection = { workspaceId: 'synthetic-workspace', workspacePath: directory,
    workspaceCanonicalPath: directory, permissionPreset: 'workspace-write',
    presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
  const continuation = createGoalWorkflowContinuation({ store, workflow, resolveRoute: vi.fn(),
    issueNativeAuthorization: vi.fn(), startHandoff: vi.fn() });
  const grantId = randomUUID();
  const expiresAt = Date.now() + 60 * 60 * 1000;
  store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
    (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,created_at,updated_at)
    VALUES(?,?,?,?,?,1,0,1,0,'active',?,?)`).run(grantId, handoff.id, 'synthetic-digest',
    JSON.stringify({ fileTools: { version: 1, selection } }), expiresAt, new Date().toISOString(), new Date().toISOString());
  const nativeSessionSettings = { matches: vi.fn(() => true) };
  const service = createCeoProjectWorkspace({ store, nativeSessionSettings, isOwnerAction: () => true });
  return { store, card, handoff, grantId, expiresAt, selection, nativeSessionSettings, service };
}

it('requires an explicit bounded approval from an active file workspace grant and can revoke it', () => {
  const f = fixture();
  const expiresAt = Math.min(Date.now() + 6 * 60 * 60 * 1000, f.expiresAt);
  const approved = f.service.actions.approveCeoProjectWorkspace({ cardId: f.card.id,
    sourceHandoffId: f.handoff.id, sourceGrantId: f.grantId, expiresAt });
  expect(approved).toMatchObject({ cardId: f.card.id, projectName: f.card.projectName,
    selection: f.selection, expiresAt });
  expect(f.service.get(f.card.id)).toEqual(approved);
  expect(f.service.actions.revokeCeoProjectWorkspace({ cardId: f.card.id }))
    .toEqual({ status: 'revoked', cardId: f.card.id });
  expect(f.service.get(f.card.id)).toBeNull();
});

it('rejects stale, mismatched, read-only, expired and cross-card scopes', () => {
  const f = fixture();
  const approve = input => f.service.actions.approveCeoProjectWorkspace({ cardId: f.card.id,
    sourceHandoffId: f.handoff.id, sourceGrantId: f.grantId, expiresAt: f.expiresAt, ...input });
  expect(() => approve({ sourceGrantId: randomUUID() })).toThrow('ceo-project-workspace-source-grant-unavailable');
  expect(() => approve({ sourceHandoffId: randomUUID() })).toThrow('ceo-project-workspace-source-grant-unavailable');
  expect(() => approve({ cardId: randomUUID() })).toThrow('ceo-project-workspace-source-grant-unavailable');
  expect(() => approve({ expiresAt: Date.now() + 8 * 24 * 60 * 60 * 1000 })).toThrow('ceo-project-workspace-approval-invalid');

  f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET status=? WHERE grant_id=?').run('paused', f.grantId);
  expect(() => approve({})).toThrow('ceo-project-workspace-source-grant-unavailable');
  f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET status=? WHERE grant_id=?').run('active', f.grantId);
  f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET policy_json=? WHERE grant_id=?').run(
    JSON.stringify({ fileTools: { version: 1, selection: { ...f.selection,
      permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' } } } }), f.grantId);
  expect(() => approve({})).toThrow('ceo-project-workspace-source-scope-unavailable');
  f.nativeSessionSettings.matches.mockReturnValue(false);
  expect(() => approve({})).toThrow('ceo-project-workspace-source-scope-unavailable');
});
