import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { startBrowserBridge } from '../src/host/browser-bridge.mjs';
import { SHARED_BRIDGE_METHODS } from '../src/preview/shared-bridge-methods.mjs';
import { createWorkspaceBindingService } from '../src/host/workspace-binding.mjs';
import { createTaskDeliverablesService } from '../src/host/task-deliverables.mjs';

it('round-trips a scoped workspace and explicit file review through Owner and authenticated bridge', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-phase2-product-'));
  const repo = path.join(temp, '合成交付 repository');
  const stateDir = path.join(temp, 'state');
  fs.mkdirSync(repo); fs.mkdirSync(stateDir);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd: repo, windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const store = new WorkbenchStore(stateDir);
  ensureDefaultOrganization(store);
  let product;
  let bridge;
  try {
    git('init', '-b', 'synthetic-code');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src/result.txt'), 'synthetic baseline\n');
    fs.writeFileSync(path.join(repo, 'src/unchanged.txt'), 'unchanged in scope\n');
    fs.writeFileSync(path.join(repo, 'outside-scope.txt'), 'must not return this text\n');
    git('add', '.');
    git('-c', 'user.name=synthetic', '-c', 'user.email=synthetic@invalid.local', 'commit', '-m', 'synthetic baseline');
    const agent = await store.createAgent({ name: '合成执行者', projectName: 'AI一人公司', instructions: '合成任务，不调用模型' });
    const card = store.saveCard({ title: '合成代码卡', projectName: 'AI一人公司', responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ agentId: agent.id, cardId: card.id, goal: '合成成果检查', requestId: randomUUID() });
    product = await createDesktopProduct({ store, stateDir, localTextExecutionEnv: {} });
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const nonOwner = new Service({ invocation: { peer: { principal: { kind: 'agent' } } } }, store, {}, product);
    const input = { handoffId: handoff.id, workspaceRoot: repo, declaredScope: ['src'] };
    expect(() => product.actions.previewTaskWorkspaceBinding(input)).toThrow('workspace-binding-owner-required');
    expect(() => product.actions.inspectTaskDeliverables(handoff.id)).toThrow();
    await expect(nonOwner.invokeProductAction({ method: 'previewTaskWorkspaceBinding', args: [input] })).rejects.toThrow('owner-required');
    await expect(nonOwner.invokeProductAction({ method: 'inspectTaskDeliverables', args: [handoff.id, 'src/result.txt'] })).rejects.toThrow('owner-required');
    await expect(nonOwner.invokeProductAction({ method: 'inspectTaskDeliverables', args: [handoff.id, { listOnly: true }] })).rejects.toThrow('owner-required');
    fs.writeFileSync(path.join(repo, 'src/result.txt'), 'initial uncommitted change\n');
    fs.writeFileSync(path.join(repo, 'outside-scope.txt'), 'not authorized preview\n');
    const candidate = (await owner.invokeProductAction({ method: 'previewTaskWorkspaceBinding', args: [input] })).value;
    expect(candidate.status).toBe('ready');
    await expect(owner.invokeProductAction({ method: 'previewTaskWorkspaceBinding', args: [{ ...input, workspaceRoot: path.join(repo, 'src') }] }))
      .rejects.toThrow('workspace-binding-preview-unavailable');
    await expect(owner.invokeProductAction({ method: 'bindTaskWorkspace', args: [{ ...candidate.input, baseCommit: '0'.repeat(40) }] }))
      .rejects.toThrow('workspace-binding-verification-failed');
    git('switch', '--detach', candidate.input.currentCommit);
    await expect(owner.invokeProductAction({ method: 'previewTaskWorkspaceBinding', args: [input] }))
      .rejects.toThrow('workspace-binding-preview-unavailable');
    git('switch', candidate.input.branch);
    const bound = (await owner.invokeProductAction({ method: 'bindTaskWorkspace', args: [candidate.input] })).value;
    expect(bound).toMatchObject({ status: 'verified', binding: { handoffId: handoff.id, revision: 1,
      initialChanges: { paths: ['src/result.txt'], truncated: false } } });
    const peer = store.createHandoff({ agentId: agent.id, cardId: card.id, goal: '另一合成任务', requestId: randomUUID() });
    const overlap = (await owner.invokeProductAction({ method: 'previewTaskWorkspaceBinding', args: [{
      ...input, handoffId: peer.id, declaredScope: ['src/result.txt'],
    }] })).value;
    expect(overlap.conflicts).toMatchObject([{ handoffId: handoff.id, status: 'overlap', sameRoot: true,
      scopePairs: [{ own: 'src/result.txt', peer: 'src' }] }]);
    expect((await owner.invokeProductAction({ method: 'bindTaskWorkspace', args: [overlap.input] })).value)
      .toMatchObject({ status: 'verified', binding: { handoffId: peer.id, baseCommit: bound.binding.baseCommit } });
    expect((await owner.getWorkspace()).taskWorkspaceBindingCapability).toBe(true);
    git('add', '--', 'src/result.txt');
    fs.writeFileSync(path.join(repo, 'src/result.txt'), 'synthetic changed\n');
    fs.writeFileSync(path.join(repo, 'outside-scope.txt'), 'not authorized preview\n');
    fs.writeFileSync(path.join(stateDir, 'browser-bridge.enabled'), '');
    bridge = await startBrowserBridge({ stateDir, dispatch: (method, args) => owner.invokeBrowserBridge(method, args) });
    const descriptorPath = path.join(stateDir, 'browser-bridge.json');
    const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
    console.info(JSON.stringify({ purpose: 'synthetic-owner-workspace-bridge', pid: process.pid, parentPid: process.ppid,
      startedAt: new Date().toISOString(), port: descriptor.port, loopbackOnly: true }));
    const endpoint = `http://127.0.0.1:${descriptor.port}/workbench`;
    const call = async (method, args) => {
      expect(SHARED_BRIDGE_METHODS).toContain(method);
      const response = await fetch(endpoint, { method: 'POST', headers: {
        authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json',
      }, body: JSON.stringify({ method, args }) });
      expect(response.status).toBe(200);
      return (await response.json()).value;
    };
    expect(await call('getTaskWorkspaceBinding', [handoff.id])).toMatchObject({ revision: 1 });
    expect(await call('inspectTaskWorkspaceBinding', [handoff.id])).toMatchObject({ status: 'verified', workspaceState: { clean: false } });
    const evidence = await call('inspectTaskDeliverables', [handoff.id]);
    expect(evidence.status).toBe('verified');
    expect(evidence.attribution).toBe('observed-in-bound-scope-may-include-pre-existing-wip');
    expect(evidence.artifacts).toHaveLength(1);
    expect(evidence.artifacts[0]).toMatchObject({ path: 'src/result.txt', preview: 'synthetic changed\n',
      impact: { kind: 'modified', committed: false, workingTree: true, bindingChange: 'present' } });
    expect(JSON.stringify(evidence)).not.toContain('not authorized preview');
    const list = await call('inspectTaskDeliverables', [handoff.id, { listOnly: true }]);
    expect(list).toEqual({ ...evidence, artifacts: [{ path: 'src/result.txt', status: 'candidate' }] });
    await expect(owner.invokeProductAction({ method: 'inspectTaskDeliverables', args: [handoff.id, { listOnly: true, file: 'outside-scope.txt' }] }))
      .rejects.toThrow('invalid-task-deliverables-file-request');
    const one = await call('inspectTaskDeliverables', [handoff.id, 'src\\result.txt']);
    expect(one.artifacts).toEqual(evidence.artifacts);
    expect(one.artifacts[0].impact).toMatchObject({ staged: true, unstaged: true });
    expect(await call('inspectTaskDeliverables', [handoff.id, 'src/unchanged.txt']))
      .toMatchObject({ status: 'unavailable', reason: 'file-not-in-observed-changes', artifacts: [] });
    expect(await call('inspectTaskDeliverables', [handoff.id, 'outside-scope.txt']))
      .toMatchObject({ status: 'unavailable', reason: 'file-outside-workspace-scope', artifacts: [] });
    expect(await call('inspectTaskDeliverables', [handoff.id, '../outside-scope.txt']))
      .toMatchObject({ status: 'unavailable', reason: 'file-outside-workspace-scope', artifacts: [] });
    git('-c', 'user.name=synthetic', '-c', 'user.email=synthetic@invalid.local', 'commit', '-m', 'advance shared branch');
    const refreshed = await call('previewTaskWorkspaceBinding', [input]);
    expect(refreshed.input.expectedRevision).toBe(1);
    expect(await call('bindTaskWorkspace', [refreshed.input])).toMatchObject({
      binding: { revision: 2, baseCommit: bound.binding.baseCommit },
      conflicts: [{ handoffId: peer.id, status: 'changed', sameRoot: true }],
    });
    expect(await call('inspectTaskWorkspaceBinding', [peer.id])).toMatchObject({ status: 'changed' });
    const result = store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed', execution_session_id='peer-session', execution_result_json=? WHERE id=?");
    result.run(JSON.stringify({ summary: 'Original peer result', metrics: [] }), peer.id);
    const review = store.createReviewRequest({ handoffId: peer.id, risk: 'important', rationale: 'Synthetic test' });
    store.decideReviewRequest({ id: review.id, decision: 'accept', reason: 'Accepted original peer result' });
    expect(await call('inspectTaskWorkspaceBinding', [handoff.id])).toMatchObject({ conflicts: [] });
    result.run(JSON.stringify({ summary: 'Revised peer result', metrics: [] }), peer.id);
    expect(await call('inspectTaskWorkspaceBinding', [handoff.id])).toMatchObject({
      conflicts: [{ handoffId: peer.id, status: 'changed', sameRoot: true }],
    });
    expect(store.getHandoff(handoff.id).execution.status).toBe('pending');
    await bridge.close(); bridge = null;
    expect(fs.existsSync(descriptorPath)).toBe(false);
    await expect(fetch(endpoint, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    console.info(JSON.stringify({ purpose: 'synthetic-owner-workspace-bridge', port: descriptor.port, closed: true, connectionRefused: true }));
  } finally {
    await bridge?.close(); await product?.close(); store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 20000);

it('finds actual cross-scope paths in separate linked worktrees without touching their files', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-coordination-'));
  const firstRoot = path.join(temp, 'first');
  const secondRoot = path.join(temp, '并行 second');
  const globalConfig = path.join(temp, 'global.gitconfig');
  const systemConfig = path.join(temp, 'system.gitconfig');
  fs.writeFileSync(globalConfig, '[include]\npath = line-endings.gitconfig\n');
  fs.writeFileSync(path.join(temp, 'line-endings.gitconfig'), '[core]\nautocrlf = yes\neol = crlf\n');
  fs.writeFileSync(systemConfig, '[core]\nautocrlf = false\neol = lf\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
  vi.stubEnv('GIT_CONFIG_SYSTEM', systemConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  fs.mkdirSync(firstRoot);
  const store = new WorkbenchStore(path.join(temp, 'state'));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'user.name=synthetic',
    '-c', 'user.email=synthetic@invalid.local', ...args], { cwd, windowsHide: true, timeout: 5000, encoding: 'utf8' }).trim();
  try {
    ensureDefaultOrganization(store);
    git(firstRoot, 'init', '-b', 'task-first');
    fs.mkdirSync(path.join(firstRoot, 'src'));
    fs.writeFileSync(path.join(firstRoot, 'src/shared.txt'), 'synthetic baseline\r\n');
    git(firstRoot, 'add', '.');
    git(firstRoot, 'commit', '-m', 'synthetic baseline');
    git(firstRoot, 'worktree', 'add', '-b', 'task-second', secondRoot);
    const checkoutText = fs.readFileSync(path.join(secondRoot, 'src/shared.txt'), 'utf8');
    expect(checkoutText).toBe('synthetic baseline\r\n');
    const older = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(firstRoot, 'src/shared.txt'), older, older);
    fs.utimesSync(path.join(secondRoot, 'src/shared.txt'), older, older);
    expect(git(firstRoot, '--no-optional-locks', 'status', '--porcelain')).toBe('');
    expect(git(secondRoot, '--no-optional-locks', 'status', '--porcelain')).toBe('');
    const agent = await store.createAgent({ name: '合成协调者', projectName: 'AI一人公司', instructions: '仅使用合成数据' });
    const card = store.saveCard({ title: '合成并行项目', projectName: 'AI一人公司', responsibleAgentId: agent.id });
    const first = store.createHandoff({ agentId: agent.id, cardId: card.id, goal: '修改代码', requestId: randomUUID() });
    const second = store.createHandoff({ agentId: agent.id, cardId: card.id, goal: '修改测试', requestId: randomUUID() });
    const bindings = createWorkspaceBindingService({ store, isOwnerAction: () => true });
    const deliverables = createTaskDeliverablesService({ store, resolveWorkspace: bindings.inspect });
    const firstBinding = { handoffId: first.id, workspaceRoot: firstRoot, declaredScope: ['src'] };
    const secondBinding = { handoffId: second.id, workspaceRoot: secondRoot, declaredScope: ['tests'] };
    const indexFile = path.join(firstRoot, '.git/index');
    const originalIndex = fs.readFileSync(indexFile);
    const firstPreview = bindings.preview(firstBinding);
    expect(firstPreview).toMatchObject({ workspaceState: { clean: true } });
    bindings.bind(firstPreview.input);
    expect(bindings.bind(bindings.preview(secondBinding).input).conflicts).toEqual([]);
    expect(await deliverables.inspectTaskDeliverables(first.id)).toMatchObject({ status: 'verified', artifacts: [] });
    expect(await deliverables.inspectTaskDeliverables(first.id, 'src/shared.txt')).toMatchObject({ status: 'verified',
      artifacts: [{ path: 'src/shared.txt', diff: '', diffStatus: 'no-diff', impact: { kind: 'unchanged', unstaged: false } }] });
    expect(fs.readFileSync(indexFile)).toEqual(originalIndex);

    const firstFile = path.join(firstRoot, 'src/shared.txt');
    fs.writeFileSync(firstFile, 'synthetic actual edit\r\n');
    const edited = await deliverables.inspectTaskDeliverables(first.id);
    expect(edited.artifacts).toMatchObject([{ path: 'src/shared.txt', impact: { kind: 'modified', unstaged: true } }]);
    expect(edited.artifacts[0].diff).toMatch(/^-synthetic baseline\n\+synthetic actual edit$/mu);
    fs.writeFileSync(firstFile, checkoutText);

    git(firstRoot, 'config', '--local', 'core.autocrlf', 'false');
    expect(git(firstRoot, 'status', '--porcelain')).toBe('M src/shared.txt');
    expect(bindings.inspect(first.id).workspaceState.clean).toBe(false);
    git(firstRoot, 'config', '--local', '--unset', 'core.autocrlf');
    expect(bindings.inspect(first.id).workspaceState.clean).toBe(true);

    fs.writeFileSync(path.join(secondRoot, 'src/shared.txt'), 'synthetic private fixture text\n');
    fs.writeFileSync(path.join(secondRoot, 'unrelated.txt'), 'unrelated fixture\n');
    const initialStatus = git(secondRoot, 'status', '--porcelain');
    expect(bindings.preview(secondBinding).conflicts).toMatchObject([{ handoffId: first.id,
      scopePairs: [], observedPaths: [{ workspace: 'own', path: 'src/shared.txt' }], status: 'overlap', sameRoot: false }]);
    const dirty = bindings.inspect(first.id);
    expect(dirty.conflicts).toMatchObject([{ handoffId: second.id,
      scopePairs: [], observedPaths: [{ workspace: 'peer', path: 'src/shared.txt' }], status: 'overlap' }]);
    expect(JSON.stringify(dirty)).not.toMatch(/private fixture text|unrelated\.txt/);
    expect(git(secondRoot, 'status', '--porcelain')).toBe(initialStatus);

    git(secondRoot, 'add', 'src/shared.txt');
    git(secondRoot, 'commit', '-m', 'synthetic cross-scope path');
    const head = git(secondRoot, 'rev-parse', 'HEAD');
    expect(bindings.inspect(first.id).conflicts).toMatchObject([{ handoffId: second.id, status: 'changed',
      observedPaths: [{ workspace: 'peer', path: 'src/shared.txt' }] }]);
    expect(git(secondRoot, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(secondRoot, 'status', '--porcelain')).toBe('?? unrelated.txt');

    git(secondRoot, 'switch', '-c', 'unregistered-branch');
    expect(bindings.inspect(first.id).conflicts).toMatchObject([{ handoffId: second.id, status: 'changed', scopePairs: [] }]);
    expect(bindings.inspect(second.id)).toMatchObject({ status: 'changed', coordinationIncomplete: true });

    fs.appendFileSync(globalConfig, '[filter "fixture"]\nrequired = true\nclean = exit 91\n');
    fs.writeFileSync(path.join(firstRoot, '.git/info/attributes'), 'src/shared.txt filter=fixture\n');
    expect(await deliverables.inspectTaskDeliverables(first.id)).toMatchObject({ status: 'verified', artifacts: [] });
    expect(bindings.inspect(first.id)).toMatchObject({ status: 'verified', workspaceState: { clean: true } });
  } finally {
    vi.unstubAllEnvs();
    store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 30000);

it('opens only the matching registered report for a prior round through the Owner RPC', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-historical-report-'));
  const repo = path.join(temp, 'repository');
  const stateDir = path.join(temp, 'state');
  const reportPath = 'logs/report.txt';
  const legacyPath = 'logs/undigested.txt';
  const retainedPath = 'logs/earlier-run.txt';
  const original = 'synthetic first round failed\n';
  const earlier = 'synthetic first check from an earlier run\n';
  const superseded = 'synthetic earlier version of the reused path\n';
  const hash = value => createHash('sha256').update(value).digest('hex');
  fs.mkdirSync(path.join(repo, 'logs'), { recursive: true });
  const store = new WorkbenchStore(stateDir);
  let product;
  try {
    ensureDefaultOrganization(store);
    const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
      cwd: repo, windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    git('init', '-b', 'synthetic-report');
    git('config', 'user.name', 'Synthetic');
    git('config', 'user.email', 'synthetic@invalid.local');
    git('commit', '--allow-empty', '-m', 'shared ancestor');
    const baseCommit = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, reportPath), original);
    fs.writeFileSync(path.join(repo, retainedPath), earlier);
    fs.writeFileSync(path.join(repo, legacyPath), 'synthetic undigested report\n');
    git('add', '.');
    git('commit', '-m', 'synthetic report');
    const card = store.saveCard({ title: 'Synthetic report task', projectName: 'Synthetic project' });
    const agent = await store.createAgent({ name: 'Synthetic implementer', projectName: card.projectName });
    store.saveCard({ ...card, responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ agentId: agent.id, cardId: card.id, goal: 'Exercise historical reports', requestId: randomUUID() });
    product = await createDesktopProduct({ store, stateDir, localTextExecutionEnv: {} });
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const makePeer = kind => new Service({ invocation: { peer: { principal: { kind } } } }, store, {}, product);
    const owner = makePeer('owner');
    const call = async (method, input) => (await owner.invokeProductAction({ method, args: [input] })).value;
    const update = input => call('updateGoalWorkflow', { handoffId: handoff.id, ...input });
    const [planned] = (await update({ action: 'plan', acceptanceMode: 'itemized', steps: [{ title: 'Check reports',
      acceptance: 'First check\nSecond check', assigneeId: agent.id }] })).steps;
    const stepId = planned.id;
    const [dispatched] = (await update({ action: 'dispatch', stepId })).steps;
    const binding = await call('previewTaskWorkspaceBinding', { handoffId: dispatched.childHandoffId, workspaceRoot: repo, declaredScope: ['logs'] });
    expect(binding.status).toBe('ready');
    await call('bindTaskWorkspace', { ...binding.input, baseCommit });
    const [first] = (await update({ action: 'submit', stepId, summary: 'Synthetic initial result' })).steps;
    const resultDigest = first.attempts[0].resultDigest;
    const digest = hash(original);
    const makeCheck = (item, reference, logDigest, status = 'pending_verification') => ({
      itemId: item.id, status, evidence: 'Synthetic check', method: 'run', fileVersion: 'b'.repeat(40),
      runEvidence: { status: 'failed', environment: 'isolated fixture', reference, ...(logDigest ? { logDigest } : {}) },
    });
    fs.writeFileSync(path.join(repo, reportPath), superseded);
    await update({ action: 'review', stepId, decision: 'pending_verification', note: 'Synthetic earlier recorded run', attempt: 1, resultDigest,
      checks: [makeCheck(first.acceptanceItems[0], retainedPath, hash(earlier)), makeCheck(first.acceptanceItems[1], reportPath, hash(superseded))] });
    fs.writeFileSync(path.join(repo, reportPath), original);
    await update({ action: 'review', stepId, decision: 'rework', note: 'Correct the synthetic report', attempt: 1, resultDigest,
      checks: [makeCheck(first.acceptanceItems[0], reportPath, digest, 'rework'), makeCheck(first.acceptanceItems[1], legacyPath, null, 'rework')] });
    const input = { handoffId: handoff.id, stepId, attempt: 1, resultDigest, file: reportPath };
    const read = changes => call('inspectGoalWorkflowDeliveryFile', { ...input, ...changes });
    const mismatchedReport = { path: reportPath, status: 'unverified', reason: 'registered-test-evidence-digest-mismatch' };
    expect((await read({ logDigest: hash(superseded) })).file).toEqual(mismatchedReport);
    const [retry] = (await update({ action: 'dispatch', stepId })).steps;
    expect(retry.attempt).toBe(2);
    expect(retry.childHandoffId).not.toBe(dispatched.childHandoffId);
    const preview = await read();
    expect(preview.file).toMatchObject({ path: reportPath, status: 'verified', preview: original, digest });
    expect(preview.file).not.toHaveProperty('diff');
    expect((await read({ file: retainedPath, logDigest: hash(earlier) })).file)
      .toMatchObject({ path: retainedPath, status: 'verified', preview: earlier });
    expect((await read({ logDigest: hash(superseded) })).file).toEqual(mismatchedReport);
    expect((await read({ logDigest: digest })).file).toMatchObject({ status: 'verified', preview: original });
    await expect(read({ logDigest: hash(earlier) })).resolves.toMatchObject({ status: 'changed', file: null });
    for (const changes of [{ file: legacyPath }, { resultDigest: 'a'.repeat(64) }, { attempt: 2 }]) {
      await expect(read(changes)).resolves.toMatchObject({ reason: 'workflow-delivery-file-binding-changed', file: null });
    }
    await expect(makePeer('agent').invokeProductAction({ method: 'inspectGoalWorkflowDeliveryFile', args: [input] })).rejects.toThrow('owner-required');
    git('commit', '--allow-empty', '-m', 'later rework commit');
    const advanced = await read();
    expect(advanced.file).toMatchObject({ path: reportPath, status: 'verified', preview: original, digest });
    expect(advanced.version).toEqual(preview.version);
    await expect(call('inspectTaskDeliverables', dispatched.childHandoffId)).resolves.toMatchObject({ status: 'changed', artifacts: [] });
    git('switch', '-c', 'different-branch');
    await expect(read()).resolves.toMatchObject({ reason: 'workspace-binding-changed', file: null });
    git('switch', 'synthetic-report');
    const advancedCommit = git('rev-parse', 'HEAD');
    const rewritten = git('commit-tree', 'HEAD^{tree}', '-p', baseCommit, '-m', 'replacement history with identical files');
    git('update-ref', 'refs/heads/synthetic-report', rewritten, advancedCommit);
    await expect(read()).resolves.toMatchObject({ reason: 'workspace-binding-changed', file: null });
    git('update-ref', 'refs/heads/synthetic-report', advancedCommit, rewritten);
    fs.writeFileSync(path.join(repo, reportPath), 'replacement with the same path\n');
    const changed = await read();
    expect(changed.file).toEqual(mismatchedReport);
    fs.unlinkSync(path.join(repo, reportPath));
    const missing = await read();
    expect(missing.file).toMatchObject({ path: reportPath, status: 'deleted' });
    expect(missing.file).not.toHaveProperty('diff');
  } finally {
    await product?.close();
    store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 45000);
