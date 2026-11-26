import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readGitLineEndingArgs } from './git-line-endings.mjs';
import { readGitWorktreeIdentity } from './git-worktree-identity.mjs';
import { readLocalTestEvidenceSummary } from './local-test-evidence.mjs';

const HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const MAX_SCOPE = 100;
const MAX_FILES = 25;
export const MAX_DELIVERY_FILE_PATH = 500;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TEST_REPORT_BYTES = 512 * 1024;
const MAX_PREVIEW_BYTES = 8 * 1024;
const MAX_DIFF_BYTES = 8 * 1024;
const GIT_TIMEOUT_MS = 3000;
const TEST_EVIDENCE_PATH = /^\.work\/dsh-workbench-test-evidence\/run-[a-z0-9]{6}\/run\.json$/iu;
export const isRegisteredTestReport = (file, digest) => typeof file === 'string' && TEST_EVIDENCE_PATH.test(file)
  && typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest);

function git(root, args, { maxBuffer = 256 * 1024, lineEndingArgs = [] } = {}) {
  return execFileSync('git', [
    '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'diff.autoRefreshIndex=false',
    '-c', 'core.untrackedCache=false', '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    '-c', 'submodule.recurse=false',
    '-c', 'core.quotePath=false', ...lineEndingArgs, '-C', root, '--no-optional-locks', ...args,
  ], {
    encoding: 'buffer', maxBuffer, timeout: GIT_TIMEOUT_MS, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: safeGitEnv(),
  });
}

function safeGitEnv() {
  const env = Object.create(null);
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_EXTERNAL_DIFF: '',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
  };
}

function gitText(root, args) {
  return git(root, args).toString('utf8').trim();
}

function canonicalPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  try { return fs.realpathSync.native(value); } catch { return null; }
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved;
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value || /[\0-\x1f\x7f]/.test(value)) return null;
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.includes(':')) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..'
    || process.platform === 'win32' && (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(part)))) return null;
  return parts.join('/');
}

function inScope(file, scope) {
  const fileKey = process.platform === 'win32' ? file.toLocaleLowerCase('en-US') : file;
  return scope.some((entry) => {
    const entryKey = process.platform === 'win32' ? entry.toLocaleLowerCase('en-US') : entry;
    return fileKey === entryKey || fileKey.startsWith(`${entryKey}/`);
  });
}

function pathSpec(value, insensitive = process.platform === 'win32') {
  return insensitive ? `:(icase,literal)${value}` : `:(literal)${value}`;
}

function inRawScope(value, scope) {
  const normalized = value.replaceAll('\\', '/');
  const key = process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
  return scope.some((entry) => {
    const entryKey = process.platform === 'win32' ? entry.toLocaleLowerCase('en-US') : entry;
    return key === entryKey || key.startsWith(`${entryKey}/`);
  });
}

function bindingSnapshot({ binding, workspaceState, observedHead }) {
  return JSON.stringify({
    id: binding.id, handoffId: binding.handoffId, revision: binding.revision,
    workspaceRoot: binding.workspaceRoot, repositoryId: binding.repositoryId,
    branch: binding.branch, baseCommit: binding.baseCommit, currentCommit: binding.currentCommit,
    declaredScope: binding.declaredScope, workspaceState, observedHead,
  });
}

function inspectBinding(handoffId, resolved, allowDescendantHead = false) {
  const binding = resolved?.binding;
  const verified = resolved?.status === 'verified';
  if ((!verified && !(allowDescendantHead && resolved?.status === 'changed')) || !binding || binding.handoffId !== handoffId
    || !Array.isArray(resolved.conflicts)
    || typeof binding.id !== 'string' || !Number.isSafeInteger(binding.revision) || binding.revision < 0
    || typeof binding.branch !== 'string' || !HASH.test(binding.baseCommit ?? '')
    || !HASH.test(binding.currentCommit ?? '') || !Array.isArray(binding.declaredScope)
    || binding.declaredScope.length > MAX_SCOPE) return null;
  const root = canonicalPath(binding.workspaceRoot);
  const repositoryId = canonicalPath(binding.repositoryId);
  if (!root || !repositoryId || pathKey(root) !== pathKey(binding.workspaceRoot)) return null;
  const identity = readGitWorktreeIdentity(args => gitText(root, args), binding.baseCommit, { includeBranch: true });
  const topLevel = canonicalPath(identity.root);
  const commonDir = canonicalPath(identity.commonDir);
  if (!topLevel || pathKey(topLevel) !== pathKey(root) || !commonDir
    || pathKey(repositoryId) !== pathKey(commonDir) || identity.branch !== binding.branch) return null;
  const { head } = identity;
  const boundHead = binding.currentCommit.toLowerCase();
  if (head !== boundHead) {
    if (!allowDescendantHead) return null;
    try { git(root, ['merge-base', '--is-ancestor', boundHead, head]); }
    catch (error) {
      if (error.status === 1) return null;
      throw error;
    }
  } else if (!verified) return null;
  const scope = binding.declaredScope.map(safeRelativePath);
  if (scope.some((entry) => entry === null)) return null;
  return {
    binding: { ...binding, workspaceRoot: root, repositoryId, declaredScope: scope },
    workspaceState: resolved.workspaceState ?? { clean: null, digest: null },
    conflicts: resolved.conflicts,
    observedHead: head,
  };
}

function configuredFilters(root) {
  try {
    const output = git(root, ['config', '--includes', '--get-regexp', '^filter\\..*\\.(clean|process)$']).toString('utf8');
    return output.split(/\r?\n/).some((line) => line.trim().split(/\s+/, 2)[1]);
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function changedPaths(root, baseCommit, currentCommit, scope, lineEndingArgs) {
  if (!scope.length) return [];
  const paths = ['--', ...scope.map((entry) => pathSpec(entry))];
  const names = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all', '--name-only', '--diff-filter=ACDMRTUXB', '-z'];
  const committed = git(root, [...names, baseCommit, currentCommit, ...paths]).toString('utf8');
  // Porcelain status checks contents when stat data is stale without refreshing the index on disk.
  const status = git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
    '--ignore-submodules=all', ...paths], { lineEndingArgs }).toString('utf8');
  const local = status.split('\0').filter(Boolean).map(entry => entry.slice(3));
  return [...new Set([...committed.split('\0').filter(Boolean), ...local])];
}

const indexEntries = (root, file) => git(root, ['ls-files', '--stage', '-z', '--', pathSpec(file, false)]).toString('utf8');

function trackedFile(root, file) {
  const entries = indexEntries(root, file).split('\0');
  return entries.some(entry => {
    const tab = entry.indexOf('\t');
    return tab >= 0 && entry.slice(tab + 1) === file && /^100(?:644|755) [a-f0-9]+ 0$/.test(entry.slice(0, tab));
  });
}

function safeFilePath(root, file) {
  const absolute = path.resolve(root, ...file.split('/'));
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  let current = root;
  for (const part of file.split('/')) {
    current = path.join(current, part);
    try {
    if (fs.lstatSync(current).isSymbolicLink()) return null;
    } catch (error) {
      if (error.code === 'ENOENT') return { absolute, missing: true };
      return null;
    }
  }
  const real = canonicalPath(absolute);
  return real && pathKey(real) === pathKey(absolute) ? { absolute, missing: false } : null;
}

function sameSingleLink(current, expected) {
  return current.isFile() && current.nlink === 1n && current.dev === expected.dev && current.ino === expected.ino;
}

function readBounded(absolute, maxBytes, expected = null) {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(absolute, fs.constants.O_RDONLY | noFollow);
  try {
    if (expected && !sameSingleLink(fs.fstatSync(fd, { bigint: true }), expected)) throw new Error('report-file-identity-changed');
    const buffer = Buffer.alloc(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (expected && !sameSingleLink(fs.fstatSync(fd, { bigint: true }), expected)) throw new Error('report-file-identity-changed');
    return buffer.subarray(0, bytesRead);
  } finally { fs.closeSync(fd); }
}

function readStableFile(root, file, maxBytes = MAX_FILE_BYTES, requireSingleLink = false) {
  const safe = safeFilePath(root, file);
  if (!safe) return { path: file, status: 'unverified', reason: 'path-or-reparse-point' };
  if (safe.missing) return { path: file, status: 'deleted', change: 'deleted', preview: null, digest: null };
  const before = fs.lstatSync(safe.absolute);
  if (!before.isFile()) return { path: file, status: 'unverified', reason: 'not-a-file' };
  if (before.size > maxBytes) return { path: file, status: 'unverified', reason: 'file-too-large', size: before.size };
  const identity = requireSingleLink ? fs.lstatSync(safe.absolute, { bigint: true }) : null;
  const first = readBounded(safe.absolute, maxBytes, identity);
  if (first.length > maxBytes) return { path: file, status: 'unverified', reason: 'file-too-large', size: first.length };
  if (first.includes(0)) return { path: file, status: 'unverified', reason: 'binary-file', size: first.length };
  const firstDigest = createHash('sha256').update(first).digest('hex');
  const secondSafe = safeFilePath(root, file);
  if (!secondSafe || secondSafe.missing) return { path: file, status: 'unverified', reason: 'path-changed' };
  const second = readBounded(secondSafe.absolute, maxBytes, identity);
  const secondDigest = createHash('sha256').update(second).digest('hex');
  const after = fs.lstatSync(secondSafe.absolute);
  if (first.length !== second.length || firstDigest !== secondDigest || after.size !== before.size
    || after.mtimeMs !== before.mtimeMs) return { path: file, status: 'unverified', reason: 'file-changed-during-read' };
  return { path: file, status: 'verified', change: 'observed', size: first.length, digest: firstDigest, preview: first.toString('utf8') };
}

function inspectArtifact(root, baseCommit, currentCommit, file, initialChanges, lineEndingArgs) {
  const before = readStableFile(root, file);
  if (before.status === 'unverified') return before;
  try {
    const literalPath = pathSpec(file, false);
    const indexed = indexEntries(root, file);
    const trackedAtBase = git(root, ['ls-tree', '-r', '-z', '--full-tree', baseCommit, '--', literalPath]).length > 0;
    const tracked = trackedAtBase || Boolean(indexed)
      || git(root, ['ls-tree', '-r', '-z', '--full-tree', currentCommit, '--', literalPath]).length > 0;
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=all', '--unified=3'];
    const committedDiff = tracked
      ? git(root, [...diff, baseCommit, currentCommit, '--', literalPath], { maxBuffer: 64 * 1024 })
      : Buffer.alloc(0);
    const stagedDiff = tracked
      ? git(root, [...diff, '--cached', currentCommit, '--', literalPath], { maxBuffer: 64 * 1024 })
      : Buffer.alloc(0);
    const workingDiff = tracked
      ? git(root, [...diff, '--', literalPath], { maxBuffer: 64 * 1024, lineEndingArgs })
      : Buffer.alloc(0);
    const after = readStableFile(root, file);
    if (after.status !== before.status || after.digest !== before.digest || after.size !== before.size) {
      return { path: file, status: 'unverified', reason: 'file-changed-during-read' };
    }
    if (indexEntries(root, file) !== indexed) return { path: file, status: 'unverified', reason: 'git-index-changed-during-read' };
    if ([committedDiff, stagedDiff, workingDiff].some(section => section.includes(0))) return { path: file, status: 'unverified', reason: 'binary-diff' };
    const diffBytes = committedDiff.length + stagedDiff.length + workingDiff.length;
    const committedText = diffBytes <= MAX_DIFF_BYTES ? committedDiff.toString('utf8') : '';
    const stagedText = diffBytes <= MAX_DIFF_BYTES ? stagedDiff.toString('utf8') : '';
    const unstaged = workingDiff.length > 0 || (!indexed && after.status === 'verified');
    const bindingHadChange = initialChanges?.paths?.some(path => process.platform === 'win32'
      ? path.toLowerCase() === file.toLowerCase() : path === file);
    const impact = {
      kind: after.status === 'deleted' ? 'deleted' : !tracked ? 'untracked' : !trackedAtBase ? 'added'
        : diffBytes ? 'modified' : 'unchanged',
      committed: committedDiff.length > 0,
      staged: stagedDiff.length > 0,
      unstaged,
      workingTree: stagedDiff.length > 0 || unstaged,
      bindingChange: bindingHadChange ? 'present' : initialChanges?.truncated === false ? 'not-observed' : 'unknown',
      committedTextLength: committedText.length,
      stagedTextLength: stagedText.length,
    };
    return {
      ...after,
      impact,
      preview: after.preview?.slice(0, MAX_PREVIEW_BYTES),
      previewTruncated: typeof after.preview === 'string' && after.preview.length > MAX_PREVIEW_BYTES,
      diff: diffBytes <= MAX_DIFF_BYTES ? committedText + stagedText + workingDiff.toString('utf8') : null,
      diffStatus: !tracked ? 'untracked' : diffBytes > MAX_DIFF_BYTES ? 'too-large' : diffBytes ? 'available' : 'no-diff',
    };
  } catch {
    return { path: file, status: 'unverified', reason: 'git-diff-unavailable' };
  }
}

export function createTaskDeliverablesService({ store, resolveWorkspace, resolveEvidenceWorkspace = null } = {}) {
  if (!store || typeof store.getHandoff !== 'function' || typeof resolveWorkspace !== 'function') {
    throw new Error('task-deliverables-dependencies-required');
  }

  return {
    captureReworkFiles(handoffId, workspace, files) {
      if (!resolveEvidenceWorkspace) return null;
      try {
        const inspect = () => inspectBinding(handoffId, resolveEvidenceWorkspace(handoffId, workspace));
        const before = inspect();
        if (!before || before.workspaceState.clean !== true || pathKey(before.binding.workspaceRoot) !== pathKey(workspace)
          || configuredFilters(workspace)) return null;
        const { workspaceRoot, declaredScope, revision } = before.binding;
        if (!files.every(file => safeRelativePath(file) === file && inScope(file, declaredScope)
          && trackedFile(workspaceRoot, file))) return null;
        const evidence = files.map(file => readStableFile(workspaceRoot, file, MAX_FILE_BYTES, true));
        if (evidence.some(file => file.status !== 'verified')) return null;
        const after = inspect();
        if (!after || bindingSnapshot(after) !== bindingSnapshot(before)) return null;
        return { revision, commit: before.observedHead, files: evidence.map(({ path, digest }) => ({ path, digest })) };
      } catch { return null; }
    },
    readVerifiedWorkflowRunReports(handoffId, workspace, reports) {
      if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || !reports.length || !resolveEvidenceWorkspace) return null;
      try {
        const inspect = () => inspectBinding(handoffId, resolveEvidenceWorkspace(handoffId, workspace));
        const before = inspect();
        if (!before || before.workspaceState.clean !== true || pathKey(before.binding.workspaceRoot) !== pathKey(workspace)) return null;
        const { workspaceRoot, declaredScope } = before.binding;
        const verified = new Map();
        for (const { reference, logDigest, fileVersion } of reports) {
          if (!isRegisteredTestReport(reference, logDigest) || !inScope(reference, declaredScope)
            || fileVersion !== before.observedHead) return null;
          if (!verified.has(reference)) {
            const report = readStableFile(workspaceRoot, reference, MAX_TEST_REPORT_BYTES, true);
            if (report.status !== 'verified' || report.digest !== logDigest) return null;
            const summary = readLocalTestEvidenceSummary(report.preview);
            const source = summary?.source;
            // The report's own run identity must corroborate the Owner's metadata when available.
            if (source && (source.commit !== fileVersion || source.finishedCommit !== fileVersion
              || source.dirty !== false || source.finishedDirty !== false)) return null;
            const runSummary = summary && { exitCode: summary.exitCode,
              groups: summary.groups.map(({ status, counts }) => counts ? { status, counts } : { status }) };
            verified.set(reference, { logDigest, runSummary });
          }
          if (verified.get(reference).logDigest !== logDigest) return null;
        }
        const after = inspect();
        if (!after || bindingSnapshot(after) !== bindingSnapshot(before)) return null;
        return reports.map(report => {
          const { runSummary } = verified.get(report.reference);
          return runSummary ? { ...report, runSummary } : report;
        });
      } catch { return null; }
    },
    inspectHistoricalRequiredFile(handoffId, file, { reportReference, logDigest, fileVersion } = {}) {
      const reason = 'historical-required-file-unverified';
      const unavailable = { status: 'unavailable', reason, artifacts: [{ path: file, status: 'unverified', reason }] };
      if (!resolveEvidenceWorkspace || safeRelativePath(file) !== file || !isRegisteredTestReport(reportReference, logDigest)
        || !HASH.test(fileVersion ?? '')) return unavailable;
      try {
        const resolved = resolveEvidenceWorkspace(handoffId);
        const before = inspectBinding(handoffId, resolved, true);
        if (!before) return unavailable;
        const { workspaceRoot, declaredScope, currentCommit } = before.binding;
        if (!inScope(file, declaredScope) || !inScope(reportReference, declaredScope) || configuredFilters(workspaceRoot)) return unavailable;
        const report = readStableFile(workspaceRoot, reportReference, MAX_TEST_REPORT_BYTES, true);
        if (report.status !== 'verified' || report.digest !== logDigest) return unavailable;
        const payload = JSON.parse(report.preview);
        const commit = fileVersion.toLowerCase();
        if (payload?.schemaVersion !== 1 || payload.origin !== 'dsh-workbench-test-launcher' || payload.verificationType !== 'offline'
          || payload.source?.dirty !== false || payload.source?.finishedDirty !== false
          || payload.source?.commit?.toLowerCase() !== commit || payload.source?.finishedCommit?.toLowerCase() !== commit
          || commit !== currentCommit.toLowerCase() || !Array.isArray(payload.groups) || payload.groups.length > 4) return unavailable;
        const hashes = payload.groups.flatMap(group => group?.files && Object.hasOwn(group.files, file) ? [group.files[file]] : []);
        if (!hashes.length || hashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash))
          || new Set(hashes.map(hash => hash.toLowerCase())).size !== 1) return unavailable;
        const tree = git(workspaceRoot, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', pathSpec(file, false)]).toString('utf8');
        const [entry, end] = tree.split('\0');
        const [metadata, name] = entry.split('\t');
        const [mode, type, objectId] = metadata.split(' ');
        if (end !== '' || name !== file || type !== 'blob' || !/^100(?:644|755)$/.test(mode) || !HASH.test(objectId ?? '')) return unavailable;
        const size = Number(gitText(workspaceRoot, ['cat-file', '-s', objectId]));
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) return unavailable;
        const bytes = git(workspaceRoot, ['cat-file', 'blob', objectId], { maxBuffer: MAX_FILE_BYTES + 1 });
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (bytes.length !== size || bytes.includes(0) || digest !== hashes[0].toLowerCase()) return unavailable;
        const afterReport = readStableFile(workspaceRoot, reportReference, MAX_TEST_REPORT_BYTES, true);
        const after = inspectBinding(handoffId, resolveEvidenceWorkspace(handoffId), true);
        if (!after || afterReport.status !== 'verified' || afterReport.digest !== logDigest
          || bindingSnapshot(before) !== bindingSnapshot(after)) return { ...unavailable, status: 'changed' };
        const preview = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const artifact = { path: file, status: 'verified', change: 'historical', size, digest, preview: preview.slice(0, MAX_PREVIEW_BYTES),
          previewTruncated: preview.length > MAX_PREVIEW_BYTES };
        return { status: 'verified', reason: null, binding: before.binding, artifacts: [artifact] };
      } catch { return unavailable; }
    },
    verifyAcceptanceFiles(handoffId, { revision, files }, registeredDigests) {
      try {
        const before = inspectBinding(handoffId, resolveWorkspace(handoffId));
        if (!before || before.binding.revision !== revision) return false;
        const { workspaceRoot, declaredScope, baseCommit, currentCommit } = before.binding;
        if (configuredFilters(workspaceRoot)) return false;
        let paths;
        const verifiedPaths = [];
        for (const { path: file, digest } of files) {
          if (safeRelativePath(file) !== file || !inScope(file, declaredScope)) return false;
          const registeredDigest = registeredDigests?.get(file);
          const recordedReport = isRegisteredTestReport(file, registeredDigest);
          if (recordedReport) {
            if (digest !== registeredDigest) return false;
          } else {
            paths ??= new Set(changedPaths(workspaceRoot, baseCommit, currentCommit, declaredScope, readGitLineEndingArgs(workspaceRoot)));
            if (!paths.has(file) && !trackedFile(workspaceRoot, file)) return false;
          }
          verifiedPaths.push({ file, digest, limit: recordedReport ? MAX_TEST_REPORT_BYTES : MAX_FILE_BYTES });
        }
        const after = inspectBinding(handoffId, resolveWorkspace(handoffId));
        const expectedBinding = bindingSnapshot(before);
        if (!after || bindingSnapshot(after) !== expectedBinding
          || !verifiedPaths.every(({ file, digest, limit }) => readStableFile(workspaceRoot, file, limit).digest === digest)) return false;
        const checked = inspectBinding(handoffId, resolveWorkspace(handoffId));
        return Boolean(checked && bindingSnapshot(checked) === expectedBinding);
      } catch { return false; }
    },
    async inspectTaskDeliverables(handoffId, selectedFile, {
      registeredTestEvidenceDigest = null, historical = false, verifyLogDigest = false, changedOnly = false, listOnly = false,
    } = {}) {
      if (typeof handoffId !== 'string' || !handoffId.trim()) throw new Error('invalid-handoff-id');
      const handoff = store.getHandoff(handoffId);
      if (!handoff) throw new Error('handoff-not-found');
      // Only a historical report already pinned by digest can survive a later commit on its branch.
      const requireRegisteredEvidence = (historical || verifyLogDigest)
        && typeof selectedFile === 'string' && typeof registeredTestEvidenceDigest === 'string'
        && /^[a-f0-9]{64}$/u.test(registeredTestEvidenceDigest);
      const allowDescendantHead = historical && requireRegisteredEvidence;
      let before;
      let resolved;
      try {
        resolved = await resolveWorkspace(handoffId);
        before = inspectBinding(handoffId, resolved, allowDescendantHead);
      }
      catch { return { status: 'unavailable', reason: 'workspace-binding-unavailable', artifacts: [] }; }
      if (resolved?.status === 'unavailable' && resolved.binding === null) {
        return { status: 'unavailable', reason: 'workspace-binding-missing', artifacts: [] };
      }
      if (!before) return {
        status: resolved?.status === 'changed' ? 'changed' : 'unavailable',
        reason: resolved?.status === 'changed' ? 'workspace-binding-changed' : 'workspace-binding-not-verified', artifacts: [],
      };

      let artifacts;
      let truncated = false;
      try {
        const requested = selectedFile === undefined ? null : safeRelativePath(selectedFile);
        if (selectedFile !== undefined && (!requested || !inScope(requested, before.binding.declaredScope))) {
          return { status: 'unavailable', reason: 'file-outside-workspace-scope', artifacts: [] };
        }
        if (configuredFilters(before.binding.workspaceRoot)) {
          return { status: 'unavailable', reason: 'configured-filter-not-supported', artifacts: [] };
        }
        const recordedReport = requested && isRegisteredTestReport(requested, registeredTestEvidenceDigest);
        const { workspaceRoot, baseCommit, currentCommit, declaredScope, initialChanges } = before.binding;
        const lineEndingArgs = recordedReport ? [] : readGitLineEndingArgs(workspaceRoot);
        const observedPaths = recordedReport ? [] : changedPaths(workspaceRoot, baseCommit, before.observedHead, requested ? [requested] : declaredScope, lineEndingArgs)
          .filter((file) => inRawScope(file, declaredScope));
        if (requested && !recordedReport && !observedPaths.includes(requested)
          && (changedOnly || !trackedFile(workspaceRoot, requested))) {
          return { status: 'unavailable', reason: changedOnly ? 'file-not-in-observed-changes' : 'file-not-in-workspace-evidence', artifacts: [] };
        }
        const paths = (requested ? [requested] : observedPaths).map((file) => ({ raw: file, safe: safeRelativePath(file) }));
        truncated = paths.length > MAX_FILES;
        if (recordedReport || requireRegisteredEvidence) {
          const report = recordedReport ? readStableFile(before.binding.workspaceRoot, requested, MAX_TEST_REPORT_BYTES)
            : readStableFile(before.binding.workspaceRoot, requested);
          artifacts = [report.status === 'verified' && report.digest !== registeredTestEvidenceDigest
            ? { path: requested, status: 'unverified', reason: 'registered-test-evidence-digest-mismatch' }
            : { ...report, preview: report.preview?.slice(0, MAX_PREVIEW_BYTES) ?? null,
              previewTruncated: typeof report.preview === 'string' && report.preview.length > MAX_PREVIEW_BYTES,
              ...(recordedReport && report.status === 'verified' ? { localTestEvidence: readLocalTestEvidenceSummary(report.preview) } : {}) }];
        } else {
          const candidatesOnly = listOnly && selectedFile === undefined;
          artifacts = paths.slice(0, MAX_FILES).map(({ raw, safe }) => {
            if (!safe || (candidatesOnly && safe !== raw)) {
              return { path: JSON.stringify(raw), status: 'unverified', reason: 'unsafe-path' };
            }
            // Keep evidence accessible when a path is too long for the single-file RPC.
            if (candidatesOnly && raw.length <= MAX_DELIVERY_FILE_PATH) return { path: raw, status: 'candidate' };
            return inspectArtifact(workspaceRoot, baseCommit, currentCommit, safe, initialChanges, lineEndingArgs);
          });
        }
      } catch {
        return { status: 'unavailable', reason: 'git-inspection-failed', artifacts: [] };
      }

      try {
        const after = inspectBinding(handoffId, await resolveWorkspace(handoffId), allowDescendantHead);
        if (!after || bindingSnapshot(before) !== bindingSnapshot(after)) {
          return { status: 'changed', reason: 'workspace-binding-changed-during-read', artifacts: [] };
        }
      } catch {
        return { status: 'changed', reason: 'workspace-binding-changed-during-read', artifacts: [] };
      }
      return {
        status: 'verified', binding: before.binding, workspaceState: before.workspaceState,
        conflicts: before.conflicts,
        attribution: 'observed-in-bound-scope-may-include-pre-existing-wip', artifacts, truncated,
      };
    },
  };
}
