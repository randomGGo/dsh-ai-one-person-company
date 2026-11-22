import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { snapshotFailedReviewFiles } from '../src/host/failed-review-files.mjs';

const directories = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-review-files-'));
  directories.push(root);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/main.mjs'), 'export const answer = 42;');
  fs.writeFileSync(path.join(root, 'empty.txt'), '');
  return { root, requiredFiles: ['src/main.mjs', 'empty.txt'] };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('failed review file content binding', () => {
  it('returns deterministic content identities without changing files', () => {
    const input = fixture();
    const result = snapshotFailedReviewFiles(input);
    expect(result).toEqual({ version: 1, root: fs.realpathSync.native(input.root), files: [
      { path: 'src/main.mjs', size: 25, sha256: createHash('sha256').update('export const answer = 42;').digest('hex') },
      { path: 'empty.txt', size: 0, sha256: createHash('sha256').update('').digest('hex') },
    ] });
    expect(snapshotFailedReviewFiles(input)).toEqual(result);
  });
  it('invalidates the binding when content changes at the same size', () => {
    const input = fixture();
    const before = snapshotFailedReviewFiles(input);
    fs.writeFileSync(path.join(input.root, 'src/main.mjs'), 'export const answer = 43;');
    expect(snapshotFailedReviewFiles(input).files[0].sha256).not.toBe(before.files[0].sha256);
  });
  it.each(['../escape', '/absolute', 'src/../empty.txt', 'src\\main.mjs', 'file:stream', 'CON', 'trailing.'])('rejects unsafe path %s', (file) => {
    expect(() => snapshotFailedReviewFiles({ ...fixture(), requiredFiles: [file] })).toThrow();
  });
  it('rejects missing files, sparse paths, duplicates and relative roots', () => {
    const input = fixture();
    for (const requiredFiles of [['missing.txt'], new Array(1), [], ['empty.txt', 'empty.txt'], Array(21).fill('empty.txt')]) {
      expect(() => snapshotFailedReviewFiles({ ...input, requiredFiles })).toThrow();
    }
    expect(() => snapshotFailedReviewFiles({ ...input, root: '.' })).toThrow('root-invalid');
  });
  it('rejects hard links', () => {
    const input = fixture();
    fs.linkSync(path.join(input.root, 'empty.txt'), path.join(input.root, 'alias.txt'));
    expect(() => snapshotFailedReviewFiles(input)).toThrow('path-untrusted');
  });
  it('rejects junction/symlink directory escapes', () => {
    const input = fixture();
    fs.symlinkSync(path.join(input.root, 'src'), path.join(input.root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => snapshotFailedReviewFiles({ ...input, requiredFiles: ['alias/main.mjs'] })).toThrow('path-untrusted');
    expect(() => snapshotFailedReviewFiles({ root: path.join(input.root, 'alias'), requiredFiles: ['main.mjs'] })).toThrow('root-invalid');
  });
  it('enforces individual and aggregate byte budgets before reading', () => {
    const input = fixture();
    fs.writeFileSync(path.join(input.root, 'large'), Buffer.alloc(8 * 1024 * 1024 + 1));
    expect(() => snapshotFailedReviewFiles({ ...input, requiredFiles: ['large'] })).toThrow('budget-exceeded');
    const requiredFiles = Array.from({ length: 5 }, (_, i) => `file-${i}`);
    for (const file of requiredFiles) fs.writeFileSync(path.join(input.root, file), Buffer.alloc(7 * 1024 * 1024));
    expect(() => snapshotFailedReviewFiles({ ...input, requiredFiles })).toThrow('budget-exceeded');
  });
  it('fails closed when a file changes while its descriptor is read', () => {
    const input = fixture();
    const realRead = fs.readSync;
    let changed = false;
    vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const n = realRead(...args);
      if (!changed) { changed = true; fs.appendFileSync(path.join(input.root, 'src/main.mjs'), ' changed'); }
      return n;
    });
    expect(() => snapshotFailedReviewFiles(input)).toThrow('changed');
  });
  it('rejects a path replacement after open before reading its bytes', () => {
    const input = fixture();
    const realOpen = fs.openSync;
    let replaced = false;
    vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const fd = realOpen(...args);
      if (!replaced) {
        replaced = true;
        const original = path.join(input.root, 'src/main.mjs');
        fs.renameSync(original, path.join(input.root, 'src/old.mjs'));
        fs.writeFileSync(original, 'replacement');
      }
      return fd;
    });
    const read = vi.spyOn(fs, 'readSync');
    expect(() => snapshotFailedReviewFiles(input)).toThrow('changed');
    expect(read).not.toHaveBeenCalled();
  });
  it('rechecks earlier files after hashing later files', () => {
    const input = fixture();
    const realOpen = fs.openSync;
    let opens = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const fd = realOpen(...args);
      opens += 1;
      if (opens === 2) fs.appendFileSync(path.join(input.root, 'src/main.mjs'), ' later change');
      return fd;
    });
    expect(() => snapshotFailedReviewFiles(input)).toThrow('changed');
  });
});
