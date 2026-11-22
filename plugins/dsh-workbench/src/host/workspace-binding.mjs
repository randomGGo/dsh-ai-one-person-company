import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readGitLineEndingArgs } from './git-line-endings.mjs';
import { readGitWorktreeIdentity } from './git-worktree-identity.mjs';

const DDL = `
  CREATE TABLE IF NOT EXISTS workbench_task_workspace_bindings (
    handoff_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    workspace_root TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    current_commit TEXT NOT NULL,
    declared_scope_json TEXT NOT NULL,
    initial_changes_json TEXT,
    fingerprint TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_task_workspace_repository
    ON workbench_task_workspace_bindings(repository_id);
`;

const hash = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const exactKeys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value)
  && Reflect.ownKeys(value).every((key) => typeof key === 'string' && allowed.includes(key));
const commitPattern = /^[a-f0-9]{40,64}$/i;

function runGit(cwd, args, lineEndingArgs = []) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    TEMP: process.env.TEMP, TMP: process.env.TMP, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  const output = execFileSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'diff.external=', '-c', 'submodule.recurse=false',
    ...lineEndingArgs, ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 5000,
  });
  return args.includes('-z') ? output : output.trim();
}

function ensureNoConfiguredCleanFilters(cwd) {
  try {
    const configured = runGit(cwd, ['config', '--includes', '--get-regexp', '^filter\\..*\\.(clean|process)$']);
    if (configured) throw new Error('workspace-binding-configured-filter-not-supported');
  } catch (error) {
    if (error?.message === 'workspace-binding-configured-filter-not-supported') throw error;
    if (error?.status === 1 && !String(error.stdout ?? '').trim()) return;
    throw error;
  }
}

function normalizeScope(scope) {
  if (!Array.isArray(scope) || scope.length < 1 || scope.length > 100) throw new Error('workspace-binding-scope-invalid');
  const seen = new Set();
  const normalized = scope.map((entry) => {
    if (typeof entry !== 'string' || !entry.trim() || entry.trim() !== entry || entry.length > 500 || path.isAbsolute(entry)
      || /[\\:\u0000-\u001f]/.test(entry) || entry.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('workspace-binding-scope-invalid');
    }
    const key = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (seen.has(key)) throw new Error('workspace-binding-scope-duplicate');
    seen.add(key);
    return entry;
  });
  return normalized.sort((left, right) => {
    const leftKey = process.platform === 'win32' ? left.toLowerCase() : left;
    const rightKey = process.platform === 'win32' ? right.toLowerCase() : right;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

function inspectRepository(workspaceRoot, expected) {
  try {
    if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) throw new Error('workspace-root-invalid');
    const canonicalInput = fs.realpathSync.native(workspaceRoot);
    if (!fs.statSync(canonicalInput).isDirectory()) throw new Error('workspace-root-invalid');
    ensureNoConfiguredCleanFilters(canonicalInput);
    const identity = readGitWorktreeIdentity(args => runGit(canonicalInput, args), expected?.baseCommit);
    const canonicalRoot = fs.realpathSync.native(identity.root);
    const samePath = process.platform === 'win32'
      ? path.resolve(canonicalInput).toLowerCase() === canonicalRoot.toLowerCase()
      : path.resolve(canonicalInput) === canonicalRoot;
    if (!samePath) throw new Error('workspace-root-not-repository-root');
    const repositoryId = fs.realpathSync.native(identity.commonDir);
    const branch = runGit(canonicalRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const { head: currentCommit, base: baseCommit } = identity;
    if (baseCommit && baseCommit !== currentCommit) runGit(canonicalRoot, ['merge-base', '--is-ancestor', baseCommit, currentCommit]);
    const status = runGit(canonicalRoot, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all'],
      readGitLineEndingArgs(canonicalRoot));
    const submodulesExcluded = /(?:^|\0)160000 /.test(runGit(canonicalRoot, ['ls-files', '--stage', '-z']));
    const actual = { workspaceRoot: canonicalRoot, repositoryId, branch, baseCommit,
      currentCommit, workspaceState: { clean: status === '' ? (submodulesExcluded ? null : true) : false,
        digest: hash(status), submodulesExcluded } };
    return { actual, fingerprint: hash({ workspaceRoot: canonicalRoot, repositoryId, branch, baseCommit, currentCommit }), status };
  } catch (error) {
    if (error?.message === 'workspace-binding-configured-filter-not-supported') throw error;
    return null;
  }
}

const scopeKey = (value) => process.platform === 'win32' ? value.toLowerCase() : value;

function overlaps(left, right) {
  const leftKey = scopeKey(left);
  const rightKey = scopeKey(right);
  return leftKey === rightKey || leftKey.startsWith(`${rightKey}/`) || rightKey.startsWith(`${leftKey}/`);
}

function observedPaths(checked, baseCommit) {
  const { workspaceRoot, currentCommit } = checked.actual;
  let committed = '';
  try {
    if (baseCommit !== currentCommit) committed = runGit(workspaceRoot, ['diff', '--name-only', '-z',
      '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all', baseCommit, currentCommit, '--']);
  } catch { return null; }
  const working = checked.status.split('\0').filter(Boolean).map((entry) => entry.slice(3));
  return [...new Map([...committed.split('\0').filter(Boolean), ...working].map((file) => [scopeKey(file), file])).values()];
}

function pathParents(file) {
  const parents = [];
  for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) parents.push(file.slice(0, end));
  return parents;
}

function sameWorkspace(binding, actual) {
  return scopeKey(binding.workspaceRoot) === scopeKey(actual.workspaceRoot)
    && scopeKey(binding.repositoryId) === scopeKey(actual.repositoryId) && binding.branch === actual.branch;
}

function isConflictCandidate(handoff, reviewRequest) {
  const status = handoff?.execution?.status;
  if (!['completed', 'failed', 'cancelled'].includes(status)) return true;
  if (status !== 'completed') return false;
  return reviewRequest?.resultBinding === 'stale' || !['accepted', 'rejected'].includes(reviewRequest?.status);
}

export function createWorkspaceBindingService({ store, isOwnerAction = () => false, now = Date.now } = {}) {
  if (!store?.db || typeof store.getHandoff !== 'function' || typeof isOwnerAction !== 'function' || typeof now !== 'function') {
    throw new Error('workspace-binding-dependencies-invalid');
  }
  store.db.exec(DDL);
  const columns = store.db.prepare('PRAGMA table_info(workbench_task_workspace_bindings)').all();
  if (!columns.some(column => column.name === 'initial_changes_json')) {
    store.db.exec('ALTER TABLE workbench_task_workspace_bindings ADD COLUMN initial_changes_json TEXT');
  }
  const select = store.db.prepare(`SELECT handoff_id AS handoffId,revision,workspace_root AS workspaceRoot,
    repository_id AS repositoryId,branch,base_commit AS baseCommit,current_commit AS currentCommit,
    declared_scope_json AS declaredScopeJson,initial_changes_json AS initialChangesJson,fingerprint FROM workbench_task_workspace_bindings WHERE handoff_id=?`);
  const list = store.db.prepare(`SELECT handoff_id AS handoffId,revision,workspace_root AS workspaceRoot,
    repository_id AS repositoryId,branch,base_commit AS baseCommit,current_commit AS currentCommit,
    declared_scope_json AS declaredScopeJson,fingerprint FROM workbench_task_workspace_bindings WHERE handoff_id<>?`);

  const parse = (row) => row && ({ id: row.handoffId, handoffId: row.handoffId, revision: row.revision,
    workspaceRoot: row.workspaceRoot, repositoryId: row.repositoryId, branch: row.branch,
    baseCommit: row.baseCommit, currentCommit: row.currentCommit, declaredScope: JSON.parse(row.declaredScopeJson),
    initialChanges: row.initialChangesJson ? JSON.parse(row.initialChangesJson) : null, fingerprint: row.fingerprint });
  const owner = () => { if (isOwnerAction() !== true) throw new Error('workspace-binding-owner-required'); };

  function get(handoffId) {
    owner();
    if (typeof handoffId !== 'string' || !store.getHandoff(handoffId)) return null;
    const binding = parse(select.get(handoffId));
    if (binding) delete binding.fingerprint;
    return binding;
  }

  function revision(handoffId) { return get(handoffId)?.revision ?? null; }

  function findConflicts(binding, current) {
    const conflicts = [];
    const ownFiles = sameWorkspace(binding, current.actual) ? observedPaths(current, binding.baseCommit) : null;
    const ownFileKeys = new Set((ownFiles ?? []).map(scopeKey));
    const ownParentKeys = new Set([...ownFileKeys].flatMap(pathParents));
    let coordinationIncomplete = ownFiles === null || current.actual.workspaceState.submodulesExcluded;
    const repositoryKey = scopeKey(binding.repositoryId);
    const peerRows = list.all(binding.handoffId).filter((row) => scopeKey(row.repositoryId) === repositoryKey);
    const reviewRequests = store.listReviewRequests?.({ handoffIds: peerRows.map((row) => row.handoffId) }) ?? [];
    const reviewsByHandoff = new Map(reviewRequests.map((request) => [request.handoffId, request]));
    for (const otherRow of peerRows) {
      const other = parse(otherRow);
      const otherLive = store.getHandoff(other.handoffId);
      if (!otherLive || !isConflictCandidate(otherLive, reviewsByHandoff.get(other.handoffId))) continue;
      const matchingScopes = binding.declaredScope.flatMap(own => other.declaredScope.filter(peer => overlaps(own, peer))
        .map(peer => ({ own, peer })));
      const sameRoot = scopeKey(other.workspaceRoot) === scopeKey(binding.workspaceRoot);
      const scopePairs = matchingScopes.slice(0, 100);
      const overlappingPaths = [...new Set(scopePairs.map(({ own, peer }) => {
        if (own === peer) return own;
        const [first, second] = [own, peer].sort((a, b) => {
          const keyA = process.platform === 'win32' ? a.toLowerCase() : a;
          const keyB = process.platform === 'win32' ? b.toLowerCase() : b;
          return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
        });
        return `${first} ↔ ${second}`;
      }))];
      const overlap = { handoffId: other.handoffId, overlappingPaths, scopePairs, sameRoot, truncated: scopePairs.length < matchingScopes.length };
      let checked;
      let peerFiles;
      try {
        // The current observation already verified this root and base. Compare each binding
        // to that observation so peers still report their own stale branch or commit.
        checked = other.workspaceRoot === current.actual.workspaceRoot && other.baseCommit === current.actual.baseCommit
          ? current : inspectRepository(other.workspaceRoot, { baseCommit: other.baseCommit });
        if (checked && sameWorkspace(other, checked.actual)) {
          peerFiles = sameRoot ? [] : observedPaths(checked, other.baseCommit);
        }
      }
      catch (error) {
        conflicts.push({ ...overlap, status: 'unavailable', reason: error.message });
        continue;
      }
      if (!checked || !peerFiles) {
        conflicts.push({ ...overlap, status: checked && !sameWorkspace(other, checked.actual) ? 'changed' : 'unavailable' });
        continue;
      }
      coordinationIncomplete ||= checked.actual.workspaceState.submodulesExcluded;
      const ownObservations = sameRoot ? [] : (ownFiles ?? []).filter((file) => other.declaredScope.some((scope) => overlaps(file, scope)));
      const peerObservations = peerFiles.filter((file) => {
        const key = scopeKey(file);
        return ownFileKeys.has(key) || ownParentKeys.has(key) || pathParents(key).some((parent) => ownFileKeys.has(parent))
          || binding.declaredScope.some((scope) => overlaps(file, scope));
      });
      const observations = [...ownObservations.map((path) => ({ workspace: 'own', path })),
        ...peerObservations.map((path) => ({ workspace: 'peer', path }))];
      if (!sameRoot && !scopePairs.length && !observations.length) continue;
      conflicts.push({ ...overlap, observedPaths: observations.slice(0, 100), observedPathsTruncated: observations.length > 100,
        status: checked.fingerprint !== other.fingerprint ? 'changed' : scopePairs.length || observations.length ? 'overlap' : 'shared-workspace' });
    }
    return { conflicts, coordinationIncomplete };
  }

  function preview(input) {
    owner();
    if (!exactKeys(input, ['handoffId', 'workspaceRoot', 'declaredScope']) || typeof input.handoffId !== 'string'
      || !store.getHandoff(input.handoffId)) throw new Error('workspace-binding-preview-request-invalid');
    const declaredScope = normalizeScope(input.declaredScope);
    const checked = inspectRepository(input.workspaceRoot);
    if (!checked) throw new Error('workspace-binding-preview-unavailable');
    const existing = select.get(input.handoffId);
    const previous = parse(existing);
    const sameBinding = previous && previous.workspaceRoot === checked.actual.workspaceRoot
      && previous.repositoryId === checked.actual.repositoryId && previous.branch === checked.actual.branch;
    let baseCommit = checked.actual.currentCommit;
    if (sameBinding) {
      const priorBase = inspectRepository(checked.actual.workspaceRoot, { baseCommit: previous.baseCommit });
      if (priorBase) baseCommit = previous.baseCommit;
    }
    const candidate = { handoffId: input.handoffId, workspaceRoot: checked.actual.workspaceRoot,
      repositoryId: checked.actual.repositoryId, branch: checked.actual.branch, baseCommit,
      currentCommit: checked.actual.currentCommit, declaredScope,
      ...(existing ? { expectedRevision: existing.revision } : {}) };
    return { status: 'ready', input: candidate, workspaceState: checked.actual.workspaceState, ...findConflicts(candidate, checked) };
  }

  function inspectBoundWorkspace(handoffId, includeConflicts, expectedWorkspace = null) {
    const handoff = typeof handoffId === 'string' ? store.getHandoff(handoffId) : null;
    const binding = handoff && parse(select.get(handoffId));
    if (!binding) return { status: 'unavailable', binding: null, workspaceState: null, conflicts: [] };
    if (expectedWorkspace !== null && scopeKey(binding.workspaceRoot) !== scopeKey(expectedWorkspace)) {
      return { status: 'unavailable', binding: null, workspaceState: null, conflicts: [] };
    }
    const publicBinding = { id: binding.handoffId, handoffId: binding.handoffId, revision: binding.revision,
      workspaceRoot: binding.workspaceRoot, repositoryId: binding.repositoryId, branch: binding.branch,
      baseCommit: binding.baseCommit, currentCommit: binding.currentCommit, declaredScope: binding.declaredScope,
      initialChanges: binding.initialChanges };
    let current;
    try { current = inspectRepository(binding.workspaceRoot, { baseCommit: binding.baseCommit }); }
    catch (error) {
      return { status: 'unavailable', reason: error.message, binding: publicBinding, workspaceState: null, conflicts: [] };
    }
    if (!current) return { status: 'unavailable', binding: publicBinding, workspaceState: null, conflicts: [] };
    const changed = current.fingerprint !== binding.fingerprint || current.actual.workspaceRoot !== binding.workspaceRoot
      || current.actual.repositoryId !== binding.repositoryId || current.actual.branch !== binding.branch
      || current.actual.currentCommit !== binding.currentCommit;
    return { status: changed ? 'changed' : 'verified', binding: publicBinding,
      workspaceState: current.actual.workspaceState, ...(includeConflicts ? findConflicts(publicBinding, current) : { conflicts: [] }) };
  }

  function inspect(handoffId) {
    owner();
    return inspectBoundWorkspace(handoffId, true);
  }

  function bind(input) {
    owner();
    if (!exactKeys(input, ['handoffId', 'workspaceRoot', 'repositoryId', 'branch', 'baseCommit', 'currentCommit', 'declaredScope', 'expectedRevision'])
      || typeof input.handoffId !== 'string' || !store.getHandoff(input.handoffId)
      || typeof input.branch !== 'string' || !input.branch.trim() || input.branch.length > 200
      || typeof input.baseCommit !== 'string' || !commitPattern.test(input.baseCommit)
      || typeof input.currentCommit !== 'string' || !commitPattern.test(input.currentCommit)
      || (input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1))) {
      throw new Error('workspace-binding-request-invalid');
    }
    const declaredScope = normalizeScope(input.declaredScope);
    const baseCommit = input.baseCommit.toLowerCase();
    const checked = inspectRepository(input.workspaceRoot, { baseCommit });
    if (!checked || (input.repositoryId !== undefined && checked.actual.repositoryId !== input.repositoryId)
      || checked.actual.branch !== input.branch || checked.actual.currentCommit !== input.currentCommit.toLowerCase()) {
      throw new Error('workspace-binding-verification-failed');
    }
    const existing = select.get(input.handoffId);
    if (existing && input.expectedRevision !== existing.revision) throw new Error('workspace-binding-revision-conflict');
    if (!existing && input.expectedRevision !== undefined) throw new Error('workspace-binding-revision-conflict');
    const revisionNumber = (existing?.revision ?? 0) + 1;
    const normalizePathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
    const scopeKeys = declaredScope.map(normalizePathKey);
    const changedPaths = checked.status.split('\0').filter(Boolean).map(entry => entry.slice(3)).filter(file => {
      const key = normalizePathKey(file);
      return scopeKeys.some(scope => key === scope || key.startsWith(`${scope}/`));
    });
    const initialChanges = { paths: changedPaths.slice(0, 100), truncated: changedPaths.length > 100 };
    const update = store.db.prepare(`INSERT INTO workbench_task_workspace_bindings
      (handoff_id,revision,workspace_root,repository_id,branch,base_commit,current_commit,declared_scope_json,initial_changes_json,fingerprint,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(handoff_id) DO UPDATE SET revision=excluded.revision,
      workspace_root=excluded.workspace_root,repository_id=excluded.repository_id,branch=excluded.branch,
      base_commit=excluded.base_commit,current_commit=excluded.current_commit,declared_scope_json=excluded.declared_scope_json,
      initial_changes_json=excluded.initial_changes_json,fingerprint=excluded.fingerprint,updated_at=excluded.updated_at`);
    update.run(input.handoffId, revisionNumber, checked.actual.workspaceRoot, checked.actual.repositoryId, checked.actual.branch,
      baseCommit, checked.actual.currentCommit, JSON.stringify(declaredScope), JSON.stringify(initialChanges), checked.fingerprint, now());
    return inspect(input.handoffId);
  }

  return Object.freeze({ get, inspect, revision, preview, bind,
    inspectEvidenceWorkspace: (handoffId, expectedWorkspace) => inspectBoundWorkspace(handoffId, false, expectedWorkspace) });
}
