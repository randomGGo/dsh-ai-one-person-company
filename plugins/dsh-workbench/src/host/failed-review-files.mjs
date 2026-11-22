import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeRequiredFiles } from './workflow-file-delivery.mjs';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const fail = (reason) => { throw new Error(`failed-review-files-${reason}`); };
const samePath = (left, right) => process.platform === 'win32'
  ? left.toLocaleLowerCase('en-US') === right.toLocaleLowerCase('en-US') : left === right;
const identity = (stat, metadata = false) => [stat.dev, stat.ino, stat.mode, stat.nlink,
  ...(metadata ? [stat.size, stat.mtimeNs, stat.ctimeNs] : [])].join(':');

function inspectRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) fail('root-invalid');
  const declared = path.resolve(root);
  const stat = fs.lstatSync(declared, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('root-invalid');
  const canonical = fs.realpathSync.native(declared);
  if (!samePath(declared, canonical)) fail('root-invalid');
  return { path: canonical, identity: identity(stat) };
}

function inspectFile(root, relative) {
  let current = root;
  const parts = relative.split('/');
  const chain = [];
  let stat;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    const rel = path.relative(root, current);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) fail('path-invalid');
    stat = fs.lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || !samePath(fs.realpathSync.native(current), current)) fail('path-untrusted');
    const final = i === parts.length - 1;
    if (final ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory()) fail('path-untrusted');
    if (final && stat.size > BigInt(MAX_FILE_BYTES)) fail('budget-exceeded');
    chain.push(identity(stat, final));
  }
  return { path: current, size: Number(stat.size), fileIdentity: identity(stat, true), chain: JSON.stringify(chain) };
}

// Content identity only: this does not attest correctness/authorship or provide an OS sandbox.
// Callers must separately authorize this exact workspace and list of required files.
export function snapshotFailedReviewFiles({ root, requiredFiles } = {}) {
  try {
    if (!Array.isArray(requiredFiles) || requiredFiles.length < 1 || requiredFiles.length > 20) fail('paths-invalid');
    for (let i = 0; i < requiredFiles.length; i += 1) {
      if (!Object.hasOwn(requiredFiles, i) || typeof requiredFiles[i] !== 'string') fail('paths-invalid');
    }
    const paths = normalizeRequiredFiles(requiredFiles);
    const initialRoot = inspectRoot(root);
    const observations = paths.map((relative) => inspectFile(initialRoot.path, relative));
    if (observations.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_BYTES) fail('budget-exceeded');
    const assertUnchanged = (index) => {
      const currentRoot = inspectRoot(root);
      if (currentRoot.identity !== initialRoot.identity || !samePath(currentRoot.path, initialRoot.path)
        || inspectFile(currentRoot.path, paths[index]).chain !== observations[index].chain) fail('changed');
    };
    const files = observations.map((file, index) => {
      assertUnchanged(index);
      const fd = fs.openSync(file.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.nlink !== 1n || identity(before, true) !== file.fileIdentity) fail('changed');
        assertUnchanged(index);
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(64 * 1024);
        let total = 0;
        let bytes;
        while ((bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, file.size - total + 1), total)) !== 0) {
          total += bytes;
          if (total > file.size || total > MAX_FILE_BYTES) fail('changed');
          hash.update(buffer.subarray(0, bytes));
        }
        if (total !== file.size || identity(fs.fstatSync(fd, { bigint: true }), true) !== file.fileIdentity) fail('changed');
        assertUnchanged(index);
        return { path: paths[index], size: total, sha256: hash.digest('hex') };
      } finally { fs.closeSync(fd); }
    });
    for (let i = 0; i < paths.length; i += 1) assertUnchanged(i);
    return { version: 1, root: initialRoot.path, files };
  } catch (error) {
    if (error?.message?.startsWith('failed-review-files-')) throw error;
    // Do not expose arbitrary OS paths or errors through an Owner-facing RPC.
    fail('unavailable');
  }
}
