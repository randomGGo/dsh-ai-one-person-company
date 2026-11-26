import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { createTaskDeliverablesService } from '../src/host/task-deliverables.mjs';
import { readGitWorktreeIdentity } from '../src/host/git-worktree-identity.mjs';
import { TaskDeliverablesPanel } from '../src/client/TaskDeliverablesPanel.jsx';
import { WorkflowLocalTestEvidence } from '../src/client/WorkflowRunReproduction.jsx';
import { readLocalTestEvidenceSummary } from '../src/host/local-test-evidence.mjs';

const temporaryRoots = new Set();
const task = { id: 'task-synthetic-1', execution: { status: 'completed', sessionId: 'session-synthetic', result: { summary: '合成结果摘要' } } };

function runGit(root, args) {
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
}

function createRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-deliverables-'));
  temporaryRoots.add(root);
  execFileSync('git', ['init', '-b', 'synthetic-review', root], { windowsHide: true, stdio: 'ignore' });
  runGit(root, ['config', 'user.name', 'Synthetic Test']);
  runGit(root, ['config', 'user.email', 'synthetic@example.invalid']);
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs', 'changed.txt'), 'before\n');
  fs.writeFileSync(path.join(root, 'docs', 'removed.txt'), 'remove me\n');
  fs.writeFileSync(path.join(root, 'private.txt'), 'outside declared scope\n');
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-m', 'synthetic base']);
  return { root, baseCommit: runGit(root, ['rev-parse', 'HEAD']) };
}

function resolver(root, baseCommit, overrides = {}) {
  return (handoffId) => ({
    status: 'verified',
    conflicts: [],
    workspaceState: { clean: false, digest: 'synthetic-dirty-hint' },
    binding: {
      id: 'binding-synthetic-1', handoffId, revision: 1, workspaceRoot: root,
      repositoryId: runGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      branch: 'synthetic-review', baseCommit, currentCommit: runGit(root, ['rev-parse', 'HEAD']),
      declaredScope: ['docs'], ...overrides,
    },
  });
}

afterEach(() => {
  for (const root of temporaryRoots) fs.rmSync(root, { recursive: true, force: true });
  temporaryRoots.clear();
});

describe('task deliverables workspace inspection', () => {
  it('previews only a digest-matched required file from its registered historical commit', () => {
    const { root, baseCommit } = createRepo();
    const file = 'docs/changed.txt';
    const fileBytes = fs.readFileSync(path.join(root, file));
    const fileDigest = createHash('sha256').update(fileBytes).digest('hex');
    const fileVersion = baseCommit;
    const reportReference = '.work/dsh-workbench-test-evidence/run-abc123/run.json';
    const reportPath = path.join(root, reportReference);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    const payload = JSON.stringify({ schemaVersion: 1, origin: 'dsh-workbench-test-launcher', verificationType: 'offline',
      source: { commit: fileVersion, dirty: false, finishedCommit: fileVersion, finishedDirty: false },
      groups: [{ files: { [file]: fileDigest } }] });
    fs.writeFileSync(reportPath, payload);
    const logDigest = createHash('sha256').update(payload).digest('hex');
    const resolve = resolver(root, baseCommit, { declaredScope: ['docs', reportReference] });
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task },
      resolveWorkspace: resolve, resolveEvidenceWorkspace: resolve });
    const inspect = (changes = {}) => service.inspectHistoricalRequiredFile(task.id, file,
      { reportReference, logDigest, fileVersion, ...changes }).artifacts[0];
    expect(inspect()).toMatchObject({ status: 'verified', digest: fileDigest, preview: 'before\n', change: 'historical' });
    expect(inspect({ fileVersion: 'f'.repeat(40) }).reason).toBe('historical-required-file-unverified');
    expect(inspect({ reportReference: 'docs/changed.txt' }).reason).toBe('historical-required-file-unverified');
    expect(inspect({ logDigest: '0'.repeat(64) }).reason).toBe('historical-required-file-unverified');
    fs.writeFileSync(reportPath, payload.replace(fileDigest, '0'.repeat(64)));
    expect(inspect().reason).toBe('historical-required-file-unverified');
    expect(service.inspectHistoricalRequiredFile(task.id, 'private.txt', { reportReference, logDigest, fileVersion }).status).toBe('unavailable');
  });

  it('reads paths separately when a Git path has a newline', () => {
    const { root, baseCommit } = createRepo();
    const reportedRoot = root + '\ncontinuation';
    const commonDir = path.join(root, '.git');
    const runGit = vi.fn()
      .mockReturnValueOnce([reportedRoot, commonDir, baseCommit, baseCommit, 'synthetic-review'].join('\n'))
      .mockReturnValueOnce(reportedRoot)
      .mockReturnValueOnce(commonDir);
    expect(readGitWorktreeIdentity(runGit, baseCommit, { includeBranch: true }))
      .toEqual({ root: reportedRoot, commonDir, head: baseCommit, base: baseCommit, branch: 'synthetic-review' });
    expect(runGit).toHaveBeenNthCalledWith(2, ['rev-parse', '--path-format=absolute', '--show-toplevel']);
    expect(runGit).toHaveBeenNthCalledWith(3, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  });

  it('reads the same Git branch and commit in one command for attached and detached worktrees', () => {
    const { root, baseCommit } = createRepo();
    const execGit = vi.fn((args) => runGit(root, args));
    expect(readGitWorktreeIdentity(execGit, baseCommit, { includeBranch: true }))
      .toMatchObject({ head: baseCommit, base: baseCommit, branch: 'synthetic-review' });
    expect(execGit).toHaveBeenCalledTimes(1);
    runGit(root, ['switch', '--detach', baseCommit]);
    expect(readGitWorktreeIdentity(execGit, baseCommit, { includeBranch: true }))
      .toMatchObject({ head: baseCommit, base: baseCommit, branch: 'HEAD' });
    expect(execGit).toHaveBeenCalledTimes(2);
  });

  it('checks every previewed attachment again, including same-length edits', async () => {
    const { root, baseCommit } = createRepo();
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task }, resolveWorkspace: resolver(root, baseCommit) });
    const files = [];
    for (const file of ['docs/changed.txt', 'docs/removed.txt']) {
      const preview = await service.inspectTaskDeliverables(task.id, file);
      files.push({ path: file, digest: preview.artifacts[0].digest });
    }
    const evidence = { revision: 1, files };
    expect(service.verifyAcceptanceFiles(task.id, evidence)).toBe(true);
    expect(service.verifyAcceptanceFiles(task.id, { ...evidence, revision: 2 })).toBe(false);
    fs.writeFileSync(path.join(root, files[0].path), 'edited\n');
    expect(service.verifyAcceptanceFiles(task.id, evidence)).toBe(false);
    const outside = [{ path: 'private.txt', digest: createHash('sha256').update('outside declared scope\n').digest('hex') }];
    expect(service.verifyAcceptanceFiles(task.id, { revision: 1, files: outside })).toBe(false);
  });

  it('reads the same relative path from the task-bound workspace when another workspace has different contents', async () => {
    const first = createRepo();
    const second = createRepo();
    fs.writeFileSync(path.join(first.root, 'docs', 'changed.txt'), 'original-task workspace\n');
    fs.writeFileSync(path.join(second.root, 'docs', 'changed.txt'), 'other-task workspace\n');
    const bindings = new Map([
      ['original-task', resolver(first.root, first.baseCommit)],
      ['other-task', resolver(second.root, second.baseCommit)],
    ]);
    const service = createTaskDeliverablesService({
      store: { getHandoff: (id) => ({ ...task, id }) },
      resolveWorkspace: (id) => bindings.get(id)?.(id),
    });

    const original = await service.inspectTaskDeliverables('original-task', 'docs/changed.txt');
    const other = await service.inspectTaskDeliverables('other-task', 'docs/changed.txt');
    expect(original.artifacts[0]).toMatchObject({ status: 'verified', preview: 'original-task workspace\n' });
    expect(other.artifacts[0]).toMatchObject({ status: 'verified', preview: 'other-task workspace\n' });
  });

  it('rejects a workspace branch change during the final attachment read even when its bytes are unchanged', async () => {
    const { root, baseCommit } = createRepo();
    const file = 'docs/changed.txt';
    const absolute = path.resolve(fs.realpathSync.native(root), file);
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task }, resolveWorkspace: resolver(root, baseCommit) });
    const preview = await service.inspectTaskDeliverables(task.id, file);
    const evidence = { revision: 1, files: [{ path: file, digest: preview.artifacts[0].digest }] };
    const openSync = fs.openSync;
    const readSync = fs.readSync;
    let watchedFd, switched = false;
    const opened = vi.spyOn(fs, 'openSync').mockImplementation((filename, ...args) => {
      const fd = openSync(filename, ...args);
      if (filename === absolute) watchedFd = fd;
      return fd;
    });
    const read = vi.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
      const size = readSync(fd, ...args);
      if (fd === watchedFd && !switched) {
        switched = true;
        runGit(root, ['switch', '-c', 'same-files-other-branch']);
      }
      return size;
    });
    try {
      expect(service.verifyAcceptanceFiles(task.id, evidence)).toBe(false);
      expect(switched).toBe(true);
    } finally {
      read.mockRestore();
      opened.mockRestore();
    }
    expect(runGit(root, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    expect(fs.readFileSync(absolute, 'utf8')).toBe('before\n');
  });

  it('reads an exact registered launcher report only inside the bound scope and only with its matching digest', async () => {
    const { root, baseCommit } = createRepo();
    const file = '.work/dsh-workbench-test-evidence/run-Abc123/run.json';
    fs.writeFileSync(path.join(root, '.gitignore'), '.work/\n');
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    const selected = 'plugins/dsh-workbench/tests/selected.test.mjs';
    const missing = 'plugins/dsh-workbench/tests/missing.test.mjs';
    const extra = 'plugins/dsh-workbench/tests/extra.test.mjs';
    const configDigest = 'a'.repeat(64);
    const original = JSON.stringify({
      schemaVersion: 1, origin: 'dsh-workbench-test-launcher', verificationType: 'offline', exitCode: 1,
      source: { commit: baseCommit, dirty: false, finishedCommit: 'e'.repeat(40), finishedDirty: true },
      selection: { mode: 'targeted', recordedFileFilters: [selected, missing], recordedOptions: { maxWorkers: 2 }, otherArgumentCount: 0 },
      groups: [{ label: 'Vitest', status: 'failed', runner: 'Vitest', runnerVersion: '3.2.0', scopeStatus: 'reported',
        configuration: 'plugins/dsh-workbench/vitest.config.mjs', configurationDigest: configDigest, zodFixtureVersion: '4.4.3',
        scope: { selectedFiles: [selected, missing], discoveredFiles: [extra, selected], unnamedSelectedCount: 0,
          unnamedDiscoveredCount: 1, unhandledErrorCount: 1, modules: [
            { file: selected, counts: { passed: 1, failed: 2, skipped: 3, pending: 0, unknown: 0 } },
          ] } }],
      extraData: 'x'.repeat(70 * 1024),
    }) + '\n';
    fs.writeFileSync(path.join(root, file), original);
    const registeredTestEvidenceDigest = createHash('sha256').update(original).digest('hex');
    const makeService = (declaredScope) => createTaskDeliverablesService({
      store: { getHandoff: () => task }, resolveWorkspace: resolver(root, baseCommit, { declaredScope }),
    });
    const outside = await makeService(['docs']).inspectTaskDeliverables(task.id, file, { registeredTestEvidenceDigest });
    expect(outside).toMatchObject({ status: 'unavailable', reason: 'file-outside-workspace-scope' });
    const service = makeService(['.work/dsh-workbench-test-evidence']);
    expect(await service.inspectTaskDeliverables(task.id, file)).toMatchObject({ reason: 'file-not-in-workspace-evidence' });
    const readback = await service.inspectTaskDeliverables(task.id, file, { registeredTestEvidenceDigest });
    expect(readback)
      .toMatchObject({ artifacts: [{ status: 'verified', previewTruncated: true, digest: registeredTestEvidenceDigest,
        localTestEvidence: { exitCode: 1, source: { commit: baseCommit, finishedCommit: 'e'.repeat(40), finishedDirty: true },
          groups: [{ configurationDigest: configDigest, scope: { missing: [missing], extra: [extra],
            unnamedDiscoveredCount: 1, unhandledErrorCount: 1, resultFileCount: 1, results: { passed: 1, failed: 2, skipped: 3 },
            issueFiles: [{ file: selected, counts: { failed: 2, skipped: 3 } }] } }] } }] });
    const html = renderToStaticMarkup(React.createElement(WorkflowLocalTestEvidence, { report: readback.artifacts[0].localTestEvidence }));
    expect(html).toContain(`node plugins/dsh-workbench/scripts/test.mjs ${selected} ${missing} --maxWorkers=2`);
    expect(html).toContain('查看失败、跳过及待核对文件');
    expect(html).toContain('RC5 测试用 Zod 4.4.3');

    const redacted = JSON.parse(original);
    redacted.selection.otherArgumentCount = 2;
    expect(readLocalTestEvidenceSummary(JSON.stringify(redacted)).replay).toMatchObject({ command: null, otherArgumentCount: 2 });
    redacted.selection.otherArgumentCount = 0;
    redacted.groups[0].configuration = 'custom.vitest.mjs';
    expect(readLocalTestEvidenceSummary(JSON.stringify(redacted))).toMatchObject({ replay: { command: null },
      groups: [{ configuration: 'custom.vitest.mjs' }] });
    const evidence = { revision: 1, files: [{ path: file, digest: registeredTestEvidenceDigest }] };
    const registeredDigests = new Map([[file, registeredTestEvidenceDigest]]);
    expect(service.verifyAcceptanceFiles(task.id, evidence)).toBe(false);
    expect(service.verifyAcceptanceFiles(task.id, evidence, registeredDigests)).toBe(true);
    expect(makeService(['docs']).verifyAcceptanceFiles(task.id, evidence, registeredDigests)).toBe(false);
    const unsupported = JSON.stringify({ origin: 'dsh-workbench-test-launcher', verificationType: 'windows_dsh' });
    fs.writeFileSync(path.join(root, file), unsupported);
    expect(await service.inspectTaskDeliverables(task.id, file,
      { registeredTestEvidenceDigest: createHash('sha256').update(unsupported).digest('hex') }))
      .toMatchObject({ artifacts: [{ status: 'verified', localTestEvidence: null }] });
    fs.writeFileSync(path.join(root, file), 'changed contents must not be displayed');
    const changed = await service.inspectTaskDeliverables(task.id, file, { registeredTestEvidenceDigest });
    expect(changed.artifacts).toEqual([{ path: file, status: 'unverified', reason: 'registered-test-evidence-digest-mismatch' }]);
    expect(service.verifyAcceptanceFiles(task.id, evidence, registeredDigests)).toBe(false);
    const changedDigest = createHash('sha256').update('changed contents must not be displayed').digest('hex');
    expect(service.verifyAcceptanceFiles(task.id, { revision: 1, files: [{ path: file, digest: changedDigest }] }, registeredDigests)).toBe(false);
  });

  it('withholds a historical report when the descendant HEAD changes during its read', async () => {
    const { root, baseCommit } = createRepo();
    const file = 'docs/changed.txt';
    const registeredTestEvidenceDigest = createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
    const bound = resolver(root, baseCommit, { currentCommit: baseCommit });
    runGit(root, ['commit', '--allow-empty', '-m', 'first descendant']);
    let reads = 0;
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task }, resolveWorkspace: handoffId => {
      if (++reads === 2) runGit(root, ['commit', '--allow-empty', '-m', 'second descendant']);
      return { ...bound(handoffId), status: 'changed' };
    } });
    expect(await service.inspectTaskDeliverables(task.id, file, { registeredTestEvidenceDigest, historical: true }))
      .toEqual({ status: 'changed', reason: 'workspace-binding-changed-during-read', artifacts: [] });
    expect(reads).toBe(2);
  });

  it('offers file-based replay only when normalized paths match the reported Vitest selection', () => {
    const file = 'plugins/dsh-workbench/tests/task-deliverables.test.mjs';
    const report = {
      schemaVersion: 1, origin: 'dsh-workbench-test-launcher', verificationType: 'offline', exitCode: 1,
      selection: { mode: 'targeted', recordedFileFilters: [file], recordedOptions: { maxWorkers: 2 },
        otherArgumentCount: 0, fileFiltersSource: 'vitest-selected-files' },
      groups: [{ label: 'Vitest', status: 'failed', runner: 'Vitest', scopeStatus: 'reported',
        configuration: 'plugins/dsh-workbench/vitest.config.mjs', configurationDigest: 'b'.repeat(64),
        scope: { selectedFiles: [file], discoveredFiles: [], unnamedSelectedCount: 0, unnamedDiscoveredCount: 0,
          unhandledErrorCount: 1 } }],
    };
    const read = () => readLocalTestEvidenceSummary(JSON.stringify(report));
    const valid = read();
    expect(valid.replay).toMatchObject({ command: `node plugins/dsh-workbench/scripts/test.mjs ${file} --maxWorkers=2`, fileFiltersFromVitest: true });
    expect(valid.groups[0]).not.toHaveProperty('counts');
    const html = renderToStaticMarkup(React.createElement(WorkflowLocalTestEvidence, { report: valid }));
    expect(html).toContain('按 Vitest 选中的文件复跑');
    report.groups[0].scope.unnamedSelectedCount = 1;
    expect(read().replay).toMatchObject({ command: null });
    report.groups[0].scope.unnamedSelectedCount = 0;
    report.selection.recordedFileFilters = ['plugins/dsh-workbench/tests/unrelated.test.mjs'];
    expect(read().replay).toMatchObject({ command: null });
    report.selection.recordedFileFilters = [file];
    report.selection.otherArgumentCount = 1;
    expect(read().replay).toMatchObject({ command: null });
    const scope = report.groups[0].scope;
    const counts = { passed: 2, failed: 0, skipped: 1, pending: 0, unknown: 0 };
    scope.discoveredFiles = [file];
    scope.modules = [{ file, state: 'passed', counts }];
    expect(read().groups[0].counts).toEqual(counts);
    scope.unnamedDiscoveredCount = 1;
    expect(read().groups[0]).not.toHaveProperty('counts');
  });

  it('reads only declared synthetic WIP, includes deletions, and labels attribution as observed', async () => {
    const { root, baseCommit } = createRepo();
    fs.writeFileSync(path.join(root, 'docs', 'changed.txt'), 'after\n');
    fs.unlinkSync(path.join(root, 'docs', 'removed.txt'));
    fs.writeFileSync(path.join(root, 'docs', 'new.txt'), 'untracked artifact\n');
    runGit(root, ['add', '-u']);
    fs.writeFileSync(path.join(root, 'private.txt'), 'secret outside scope\n');
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task }, resolveWorkspace: resolver(root, baseCommit) });

    const result = await service.inspectTaskDeliverables(task.id);
    expect(result.status).toBe('verified');
    expect(result.attribution).toBe('observed-in-bound-scope-may-include-pre-existing-wip');
    expect(result.artifacts.map((item) => item.path).sort()).toEqual(['docs/changed.txt', 'docs/new.txt', 'docs/removed.txt']);
    expect(result.artifacts.find((item) => item.path === 'docs/changed.txt')).toMatchObject({ status: 'verified', change: 'observed',
      diffStatus: 'available', impact: { staged: true, unstaged: false } });
    expect(result.artifacts.find((item) => item.path === 'docs/new.txt')).toMatchObject({ status: 'verified', diffStatus: 'untracked' });
    expect(result.artifacts.find((item) => item.path === 'docs/removed.txt')).toMatchObject({ status: 'deleted',
      diffStatus: 'available', impact: { staged: true, unstaged: false } });
    expect(JSON.stringify(result)).not.toContain('secret outside scope');
    const list = await service.inspectTaskDeliverables(task.id, undefined, { listOnly: true });
    expect(list).toEqual({ ...result, artifacts: result.artifacts.map(({ path }) => ({ path, status: 'candidate' })) });
    const removed = await service.inspectTaskDeliverables(task.id, 'docs/removed.txt', { changedOnly: true });
    expect(removed.artifacts).toEqual([result.artifacts.find(item => item.path === 'docs/removed.txt')]);
  });

  it('lists staged changes even when the worktree cancels them and reports each Git layer separately', async () => {
    const { root, baseCommit } = createRepo();
    const file = 'docs/changed.txt';
    const absolute = path.join(root, file);
    fs.writeFileSync(absolute, 'submitted\n');
    runGit(root, ['add', '--', file]);
    runGit(root, ['commit', '-m', 'synthetic registered commit']);
    fs.writeFileSync(absolute, 'staged\n');
    runGit(root, ['add', '--', file]);
    fs.writeFileSync(absolute, 'submitted\n');

    const stagedOnlyAtBase = 'docs/removed.txt';
    fs.writeFileSync(path.join(root, stagedOnlyAtBase), 'staged candidate\n');
    runGit(root, ['add', '--', stagedOnlyAtBase]);
    fs.writeFileSync(path.join(root, stagedOnlyAtBase), 'remove me\n');
    const status = runGit(root, ['status', '--porcelain']);
    const staged = runGit(root, ['diff', '--cached', '--']);
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task }, resolveWorkspace: resolver(root, baseCommit, {
      initialChanges: { paths: [stagedOnlyAtBase], truncated: false },
    }) });

    const result = await service.inspectTaskDeliverables(task.id);
    expect(result.status).toBe('verified');
    expect(result.artifacts.map(artifact => artifact.path).sort()).toEqual([file, stagedOnlyAtBase]);
    const artifact = result.artifacts.find(item => item.path === file);
    expect(artifact).toMatchObject({ status: 'verified', preview: 'submitted\n', impact: { committed: true, staged: true, unstaged: true } });
    const { committedTextLength, stagedTextLength } = artifact.impact;
    expect(artifact.diff.slice(0, committedTextLength)).toContain('-before\n+submitted');
    expect(artifact.diff.slice(committedTextLength, committedTextLength + stagedTextLength)).toContain('-submitted\n+staged');
    expect(artifact.diff.slice(committedTextLength + stagedTextLength)).toContain('-staged\n+submitted');
    expect(result.artifacts.find(item => item.path === stagedOnlyAtBase)).toMatchObject({
      status: 'verified', preview: 'remove me\n', impact: { committed: false, staged: true, unstaged: true, bindingChange: 'present' },
    });
    expect(runGit(root, ['status', '--porcelain'])).toBe(status);
    expect(runGit(root, ['diff', '--cached', '--'])).toBe(staged);
  });

  it('fails closed for unsafe scopes and returns no files if the binding changes during inspection', async () => {
    const { root, baseCommit } = createRepo();
    fs.writeFileSync(path.join(root, 'docs', 'changed.txt'), 'change\n');
    const unsafe = createTaskDeliverablesService({
      store: { getHandoff: () => task }, resolveWorkspace: resolver(root, baseCommit, { declaredScope: ['../private.txt'] }),
    });
    expect(await unsafe.inspectTaskDeliverables(task.id)).toMatchObject({ status: 'unavailable', reason: 'workspace-binding-not-verified', artifacts: [] });

    const nested = createTaskDeliverablesService({
      store: { getHandoff: () => task },
      resolveWorkspace: resolver(root, baseCommit, { workspaceRoot: path.join(root, 'docs'), declaredScope: ['changed.txt'] }),
    });
    expect(await nested.inspectTaskDeliverables(task.id, 'changed.txt'))
      .toMatchObject({ status: 'unavailable', reason: 'workspace-binding-not-verified', artifacts: [] });

    const stale = createTaskDeliverablesService({
      store: { getHandoff: () => task }, resolveWorkspace: () => ({ status: 'changed', conflicts: [] }),
    });
    expect(await stale.inspectTaskDeliverables(task.id)).toMatchObject({ status: 'changed', reason: 'workspace-binding-changed', artifacts: [] });

    let calls = 0;
    const changing = createTaskDeliverablesService({
      store: { getHandoff: () => task },
      resolveWorkspace: (handoffId) => {
        calls += 1;
        const value = resolver(root, baseCommit)(handoffId);
        if (calls > 1) value.binding.revision += 1;
        return value;
      },
    });
    expect(await changing.inspectTaskDeliverables(task.id, undefined, { listOnly: true }))
      .toMatchObject({ status: 'changed', reason: 'workspace-binding-changed-during-read', artifacts: [] });
    expect(calls).toBe(2);
  });

  it('rejects configured content filters before any worktree diff and ignores inherited Git directory overrides', async () => {
    const { root, baseCommit } = createRepo();
    fs.writeFileSync(path.join(root, 'docs', 'changed.txt'), 'after\n');
    const original = Object.fromEntries(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'].map((key) => [key, process.env[key]]));
    const bound = resolver(root, baseCommit)('task-synthetic-1');
    try {
      process.env.GIT_DIR = path.join(os.tmpdir(), 'nonexistent-decoy-git-dir');
      process.env.GIT_WORK_TREE = os.tmpdir();
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'core.fsmonitor';
      process.env.GIT_CONFIG_VALUE_0 = 'echo must-not-run';
      const service = createTaskDeliverablesService({
        store: { getHandoff: () => task }, resolveWorkspace: () => bound,
      });
      const clean = await service.inspectTaskDeliverables(task.id);
      expect(clean.status).toBe('verified');

      runGit(root, ['config', 'filter.marker.clean', 'echo must-not-run']);
      const filtered = await service.inspectTaskDeliverables(task.id, undefined, { listOnly: true });
      expect(filtered).toMatchObject({ status: 'unavailable', reason: 'configured-filter-not-supported', artifacts: [] });
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it('marks binary and over-limit files unverified without returning their contents', async () => {
    const { root, baseCommit } = createRepo();
    fs.writeFileSync(path.join(root, 'docs', 'binary.bin'), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(root, 'docs', 'large.txt'), Buffer.alloc(70 * 1024, 65));
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task }, resolveWorkspace: resolver(root, baseCommit) });
    const result = await service.inspectTaskDeliverables(task.id);
    expect(result.status).toBe('verified');
    expect(result.artifacts.find((item) => item.path === 'docs/binary.bin')).toMatchObject({ status: 'unverified', reason: 'binary-file' });
    expect(result.artifacts.find((item) => item.path === 'docs/large.txt')).toMatchObject({ status: 'unverified', reason: 'file-too-large' });
    expect(JSON.stringify(result)).not.toContain('large.txt\n');
  });

  it('does not expose ADS-like paths and matches workspace scope using Windows case rules', async () => {
    const { root, baseCommit } = createRepo();
    fs.writeFileSync(path.join(root, 'docs', 'case.txt'), 'case-scoped file\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-m', 'synthetic scoped change']);
    const blob = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], {
      input: 'must never be read', encoding: 'utf8', windowsHide: true,
    }).trim();
    execFileSync('git', ['-C', root, '-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},docs/stream.txt:payload`], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    runGit(root, ['commit', '-m', 'synthetic unsafe path']);
    const service = createTaskDeliverablesService({
      store: { getHandoff: () => task },
      resolveWorkspace: resolver(root, baseCommit, { declaredScope: ['DOCS'] }),
    });
    const result = await service.inspectTaskDeliverables(task.id);
    if (process.platform === 'win32') {
      expect(result.status).toBe('verified');
      expect(result.artifacts.map((item) => item.path)).toContain('docs/case.txt');
      expect(result.artifacts).toContainEqual({ path: '"docs/stream.txt:payload"', status: 'unverified', reason: 'unsafe-path' });
    } else {
      expect(result.status).toBe('verified');
    }
    expect(JSON.stringify(result)).not.toContain('must never be read');
  });

  it('keeps read-only evidence available for coordinating overlapping modification scopes', async () => {
    const { root, baseCommit } = createRepo();
    fs.writeFileSync(path.join(root, 'docs', 'overlap.txt'), 'synthetic overlap evidence\n');
    const resolve = resolver(root, baseCommit);
    const conflict = { handoffId: 'other-synthetic-task', status: 'overlap', overlappingPaths: ['docs'] };
    const service = createTaskDeliverablesService({ store: { getHandoff: () => task },
      resolveWorkspace: (handoffId) => ({ ...resolve(handoffId), conflicts: [conflict] }) });
    const result = await service.inspectTaskDeliverables(task.id);
    expect(result.status).toBe('verified');
    expect(result.conflicts).toEqual([conflict]);
    expect(result.artifacts.find((item) => item.path === 'docs/overlap.txt')?.preview).toBe('synthetic overlap evidence\n');
  });

  it('keeps the panel collapsed and renders existing review state without implying task output is acceptance', () => {
    let inspected = 0;
    const markup = renderToStaticMarkup(React.createElement(TaskDeliverablesPanel, {
      handoff: task,
      reviewRequests: [{ id: 'review-1', handoffId: task.id, status: 'accepted', risk: 'ordinary', reviewerId: 'trusted-reviewer', reviewEvidence: '合成验收凭证' }],
      onInspectArtifacts() { inspected += 1; },
    }));
    expect(markup).toMatch(/<details class="task-deliverables" id="task-diagnostic-deliverables-task-synthetic-1">/);
    expect(markup).toContain('已接受');
    expect(markup).toContain('trusted-reviewer');
    expect(markup).toContain('合成验收凭证');
    expect(markup).toContain('列表可能包含原有改动');
    expect(markup).toContain('任务结果或模型自述不代表已验收');
    expect(inspected).toBe(0);
  });
});
