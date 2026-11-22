import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { createWorkspaceBindingService } from '../plugins/dsh-workbench/src/host/workspace-binding.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=NUL', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 5000,
  }).trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-binding-synthetic-'));
  const repository = path.join(root, 'repo');
  fs.mkdirSync(repository);
  git(repository, 'init', '-b', 'main');
  git(repository, 'config', 'user.name', 'Synthetic Test');
  git(repository, 'config', 'user.email', 'synthetic@example.invalid');
  fs.mkdirSync(path.join(repository, 'src'));
  fs.writeFileSync(path.join(repository, 'src', 'app.js'), 'export const version = 1;\n');
  git(repository, 'add', 'src/app.js');
  git(repository, 'commit', '-m', 'synthetic base');
  const baseCommit = git(repository, 'rev-parse', 'HEAD');
  git(repository, 'switch', '-c', 'task/one');
  const handoffs = new Map(['handoff-one', 'handoff-two', 'handoff-three'].map((id) => [id, { id, execution: { status: 'pending' } }]));
  const reviewRequests = [];
  const db = new DatabaseSync(':memory:');
  const store = { db, getHandoff: (id) => handoffs.get(id) ?? null, listReviewRequests: () => reviewRequests };
  let owner = true;
  const service = createWorkspaceBindingService({ store, isOwnerAction: () => owner });
  return { root, repository, baseCommit, db, service, handoffs, reviewRequests,
    setOwner: (value) => { owner = value; }, setStatus: (id, status) => { handoffs.get(id).execution.status = status; } };
}

function close(f) {
  f.db.close();
  fs.rmSync(f.root, { recursive: true, force: true });
}

test('preview, bind and inspect distinguish stable binding identity from dirty working files', () => {
  const f = fixture();
  try {
    const head = git(f.repository, 'rev-parse', 'HEAD');
    const preview = f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src/app.js'] });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.input.baseCommit, head);
    assert.equal(preview.input.currentCommit, head);
    assert.equal(preview.workspaceState.clean, true);

    const bound = f.service.bind(preview.input);
    assert.equal(bound.status, 'verified');
    assert.equal(bound.binding.revision, 1);
    assert.equal(bound.binding.repositoryId, fs.realpathSync(path.join(f.repository, '.git')));
    assert.equal(f.service.revision('handoff-one'), 1);
    assert.equal(f.service.get('handoff-one').declaredScope[0], 'src/app.js');

    fs.writeFileSync(path.join(f.repository, 'src', 'app.js'), 'export const version = 2;\n');
    const dirty = f.service.inspect('handoff-one');
    assert.equal(dirty.status, 'verified');
    assert.equal(dirty.workspaceState.clean, false);

    git(f.repository, 'add', 'src/app.js');
    git(f.repository, 'commit', '-m', 'synthetic implementation');
    assert.equal(f.service.inspect('handoff-one').status, 'changed');
    const refreshed = f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src/app.js'] });
    assert.equal(refreshed.input.baseCommit, head, 'same workspace keeps its original comparison base');
    assert.equal(refreshed.input.expectedRevision, 1);
    const rebound = f.service.bind(refreshed.input);
    assert.equal(rebound.status, 'verified');
    assert.equal(rebound.binding.revision, 2);
    assert.equal(rebound.binding.baseCommit, head);
  } finally { close(f); }
});

test('synthetic linked worktrees with overlapping scopes report a conflict', () => {
  const f = fixture();
  try {
    const otherRoot = path.join(f.root, 'other-worktree');
    git(f.repository, 'worktree', 'add', '-b', 'task/two', otherRoot, f.baseCommit);
    const first = f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src'] });
    f.service.bind(first.input);
    const second = f.service.preview({ handoffId: 'handoff-two', workspaceRoot: otherRoot, declaredScope: ['src/app.js'] });
    assert.equal(second.input.baseCommit, f.baseCommit);
    const result = f.service.bind(second.input);
    assert.deepEqual(result.conflicts, [{ handoffId: 'handoff-one', status: 'overlap', overlappingPaths: ['src ↔ src/app.js'],
      scopePairs: [{ own: 'src/app.js', peer: 'src' }], sameRoot: false, truncated: false,
      observedPaths: [], observedPathsTruncated: false }]);

    f.setStatus('handoff-one', 'completed');
    assert.equal(f.service.inspect('handoff-two').conflicts.length, 1, 'completed without review remains unaccepted');
    f.reviewRequests.push({ handoffId: 'handoff-one', status: 'accepted', resultBinding: 'stale' });
    assert.equal(f.service.inspect('handoff-two').conflicts.length, 1, 'stale review does not clear coordination');
    f.reviewRequests[0] = { handoffId: 'handoff-one', status: 'pending_review', resultBinding: 'current' };
    assert.equal(f.service.inspect('handoff-two').conflicts.length, 1, 'pending review keeps coordination active');
    f.reviewRequests[0] = { handoffId: 'handoff-one', status: 'accepted', resultBinding: 'current' };
    assert.equal(f.service.inspect('handoff-two').conflicts.length, 0, 'accepted non-stale review closes coordination');
    f.setStatus('handoff-one', 'failed');
    assert.equal(f.service.inspect('handoff-two').conflicts.length, 0, 'failed handoff does not retain a live conflict');
    f.setStatus('handoff-one', 'cancelled');
    assert.equal(f.service.inspect('handoff-two').conflicts.length, 0, 'cancelled handoff does not retain a live conflict');
    f.setStatus('handoff-one', 'running');
    assert.equal(f.service.inspect('handoff-two').conflicts.length, 1, 'active task keeps coordination open');
  } finally { close(f); }
});

test('Windows scope overlap follows case-insensitive path semantics', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  try {
    const otherRoot = path.join(f.root, 'other-worktree');
    git(f.repository, 'worktree', 'add', '-b', 'task/two', otherRoot, f.baseCommit);
    const first = f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src/Engine'] });
    f.service.bind(first.input);
    const second = f.service.preview({ handoffId: 'handoff-two', workspaceRoot: otherRoot, declaredScope: ['src/engine/cache'] });
    const result = f.service.bind(second.input);
    assert.deepEqual(result.conflicts, [{ handoffId: 'handoff-one', status: 'overlap', overlappingPaths: ['src/Engine ↔ src/engine/cache'],
      scopePairs: [{ own: 'src/engine/cache', peer: 'src/Engine' }], sameRoot: false, truncated: false,
      observedPaths: [], observedPathsTruncated: false }]);
    assert.throws(() => f.service.preview({ handoffId: 'handoff-three', workspaceRoot: f.repository, declaredScope: ['src/Engine', 'src/engine'] }), /workspace-binding-scope-duplicate/);
  } finally { close(f); }
});

test('binding requires owner action, valid scope, an ancestor base and a matching CAS revision', () => {
  const f = fixture();
  try {
    const preview = f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src/app.js'] });
    f.setOwner(false);
    assert.throws(() => f.service.bind(preview.input), /workspace-binding-owner-required/);
    assert.throws(() => f.service.get('handoff-one'), /workspace-binding-owner-required/);
    assert.throws(() => f.service.inspect('handoff-one'), /workspace-binding-owner-required/);
    assert.throws(() => f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src/app.js'] }), /workspace-binding-owner-required/);
    f.setOwner(true);
    assert.throws(() => f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['../secrets'] }), /workspace-binding-scope-invalid/);
    assert.throws(() => f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: Array.from({ length: 101 }, (_, index) => `src/file-${index}.js`) }), /workspace-binding-scope-invalid/);
    assert.throws(() => f.service.bind({ ...preview.input, expectedRevision: 1 }), /workspace-binding-revision-conflict/);
    assert.throws(() => f.service.bind({ ...preview.input, baseCommit: 'f'.repeat(40) }), /workspace-binding-verification-failed/);
    assert.throws(() => f.service.bind({ ...preview.input, repositoryId: path.join(f.root, 'other-repository') }), /workspace-binding-verification-failed/);
    assert.equal(f.service.inspect('missing-handoff').status, 'unavailable');
    assert.throws(() => f.service.preview({ handoffId: 'handoff-one', workspaceRoot: path.join(f.root, 'missing'), declaredScope: ['src/app.js'] }), /workspace-binding-preview-unavailable/);
  } finally { close(f); }
});

test('gitlink contents are excluded without claiming a fully clean workspace', () => {
  const f = fixture();
  try {
    git(f.repository, 'update-index', '--add', '--cacheinfo', `160000,${f.baseCommit},vendor/submodule`);
    const preview = f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src'] });
    assert.equal(preview.workspaceState.submodulesExcluded, true);
    assert.notEqual(preview.workspaceState.clean, true);
  } finally { close(f); }
});

test('configured clean filters are rejected before status and inherited Git context variables are ignored', () => {
  const f = fixture();
  try {
    const marker = path.join(f.root, 'filter-command-ran').replaceAll('\\', '/');
    git(f.repository, 'config', 'filter.probe.clean', `printf invoked > '${marker}'`);
    fs.writeFileSync(path.join(f.repository, '.gitattributes'), '*.js filter=probe\n');
    fs.writeFileSync(path.join(f.repository, 'src', 'app.js'), 'export const version = 2;\n');

    const envKeys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    process.env.GIT_DIR = path.join(f.root, 'not-a-repository');
    process.env.GIT_WORK_TREE = path.join(f.root, 'elsewhere');
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.fsmonitor';
    process.env.GIT_CONFIG_VALUE_0 = 'true';
    try {
      assert.throws(() => f.service.preview({ handoffId: 'handoff-one', workspaceRoot: f.repository, declaredScope: ['src/app.js'] }), /workspace-binding-configured-filter-not-supported/);
    } finally {
      for (const key of envKeys) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
    }
    assert.equal(fs.existsSync(marker), false, 'configured clean command was not executed');
  } finally { close(f); }
});
