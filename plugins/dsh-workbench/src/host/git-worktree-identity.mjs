import path from 'node:path';

const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const pathOptions = ['--show-toplevel', '--git-common-dir'];

export function readGitWorktreeIdentity(runGit, baseCommit, { includeBranch = false } = {}) {
  const revisions = ['HEAD^{commit}'];
  if (baseCommit !== undefined) {
    if (!commitPattern.test(baseCommit)) throw new Error('git-worktree-base-invalid');
    revisions.push(`${baseCommit}^{commit}`);
  }
  const prefix = ['rev-parse', '--path-format=absolute'];
  const branchArgs = includeBranch ? ['--abbrev-ref', 'HEAD'] : [];
  const lines = runGit([...prefix, ...pathOptions, '--revs-only', ...revisions, ...branchArgs, '--']).trimEnd().split(/\r?\n/u);
  const branch = includeBranch ? lines.pop() : null;
  const [head, base = null] = lines.splice(-revisions.length);
  if (!commitPattern.test(head) || (baseCommit !== undefined && base?.toLowerCase() !== baseCommit.toLowerCase())) {
    throw new Error('git-worktree-commit-mismatch');
  }
  if (includeBranch && !branch) throw new Error('git-worktree-branch-missing');
  if (lines.length < pathOptions.length) throw new Error('git-worktree-path-missing');
  // POSIX paths may contain newlines, so read each path separately if their boundary is ambiguous.
  const [root, commonDir] = lines.length === pathOptions.length ? lines : pathOptions.map(option => runGit([...prefix, option]));
  if (!path.isAbsolute(root) || !path.isAbsolute(commonDir)) throw new Error('git-worktree-path-invalid');
  return { root, commonDir, head: head.toLowerCase(), base: base?.toLowerCase() ?? null, ...(includeBranch ? { branch } : {}) };
}
