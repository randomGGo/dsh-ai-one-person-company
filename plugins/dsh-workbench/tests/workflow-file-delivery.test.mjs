import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WORKFLOW_DELIVERY_SNAPSHOT_DDL } from '../src/host/store-schema.mjs';
import { createWorkflowDeliverySnapshots } from '../src/host/workflow-delivery-snapshot.mjs';

import { inspectRequiredFiles, normalizeRequiredFiles } from '../src/host/workflow-file-delivery.mjs';

const roots = [];

function createRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-file-delivery-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('workflow required file metadata checks', () => {
  it('normalizes only a bounded list of unique standard relative paths', () => {
    const input = ['src/agent-preset.mjs', 'tests/agent-preset.test.mjs'];
    const normalized = normalizeRequiredFiles(input);
    expect(normalized).toEqual(input);
    expect(normalized).not.toBe(input);
    expect(normalizeRequiredFiles(undefined)).toBeUndefined();
    for (const invalid of [null, [], Array(21).fill('a'), Array(1), [''], ['./file'], ['../file'], ['/absolute/file'], ['a\\b'], ['C:/file'], ['a//b'], ['CON.txt'], ['src/trailing.'], ['src/trailing '], ['bad\nname']]) {
      expect(() => normalizeRequiredFiles(invalid)).toThrow();
    }
    expect(() => normalizeRequiredFiles(['same.txt', 'same.txt'])).toThrow('duplicate-required-file-path');
    if (process.platform === 'win32') expect(() => normalizeRequiredFiles(['same.txt', 'SAME.TXT'])).toThrow('duplicate-required-file-path');
  });

  it('reports existing and empty files by metadata without reading their contents', () => {
    const root = createRoot();
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'present.txt'), 'synthetic payload');
    fs.writeFileSync(path.join(root, 'empty.txt'), '');
    const readFile = vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw new Error('file contents must not be read'); });
    const open = vi.spyOn(fs, 'openSync').mockImplementation(() => { throw new Error('file contents must not be read'); });
    const result = inspectRequiredFiles({ root, requiredFiles: ['src/present.txt', 'empty.txt'] });
    expect(result).toEqual({ status: 'present', files: [
      { path: 'src/present.txt', status: 'present', size: 17 },
      { path: 'empty.txt', status: 'present', size: 0 },
    ], assurance: 'existence-only-not-authorship-or-content' });
    expect(readFile).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps each CEO delivery copy bound to its task, round, request and exact declared files', () => {
    const root = createRoot();
    fs.writeFileSync(path.join(root, 'deliverable.txt'), 'first round');
    fs.writeFileSync(path.join(root, 'other.txt'), 'not a deliverable');
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE workbench_handoffs (id TEXT PRIMARY KEY);
        CREATE TABLE workbench_ceo_goal_plans (target_id TEXT, handoff_id TEXT, receipt_json TEXT);
        CREATE TABLE workbench_ceo_goal_automation (target_id TEXT, plan_handoff_id TEXT);
        CREATE TABLE workbench_task_workspace_bindings (handoff_id TEXT);
        INSERT INTO workbench_handoffs VALUES ('child');
        INSERT INTO workbench_ceo_goal_plans VALUES ('target','ceo','{"handoffId":"root"}');
      `);
      db.exec(WORKFLOW_DELIVERY_SNAPSHOT_DDL);
      const delivery = createWorkflowDeliverySnapshots({ db });
      const first = { root, requiredFiles: ['deliverable.txt'], sourceHandoffId: 'child', rootHandoffId: 'root',
        sourceSessionId: 'session-one', sourceRequestId: 'request-one', stepId: 'step', attempt: 1, resultDigest: 'result-one' };
      expect(delivery.capture(first)).toBeNull();
      db.exec("INSERT INTO workbench_ceo_goal_automation VALUES ('target','ceo')");
      db.exec("INSERT INTO workbench_task_workspace_bindings VALUES ('child')");
      expect(delivery.capture(first)).toBeNull();
      db.exec('DELETE FROM workbench_task_workspace_bindings');
      expect(delivery.capture({ ...first, requiredFiles: ['../outside.txt'] })).toBeNull();
      const saved = { ...first, ...delivery.capture(first) };
      expect(saved.snapshotId).toBeTruthy();
      fs.writeFileSync(path.join(root, 'deliverable.txt'), 'second round');
      const second = { ...first, attempt: 2, sourceSessionId: 'session-two', sourceRequestId: 'request-two', resultDigest: 'result-two' };
      const revised = { ...second, ...delivery.capture(second) };
      const original = delivery.read(saved, 'deliverable.txt');
      expect(original).toMatchObject({ preview: 'first round' });
      expect(delivery.read(revised, 'deliverable.txt')).toMatchObject({ preview: 'second round' });
      expect(delivery.read(saved, 'other.txt')).toBeNull();
      for (const wrongBinding of [{ attempt: 2 }, { rootHandoffId: 'other' }, { sourceHandoffId: 'other' },
        { sourceSessionId: 'session-two' }, { sourceRequestId: 'request-two' }, { resultDigest: 'result-two' },
        { snapshotId: revised.snapshotId }]) {
        expect(delivery.read({ ...saved, ...wrongBinding }, 'deliverable.txt')).toBeNull();
      }
      expect(delivery.verify(saved, [{ path: original.path, digest: original.digest }])).toBe(true);
      expect(delivery.verify(revised, [{ path: original.path, digest: original.digest }])).toBe(false);
    } finally { db.close(); }
  });

  it('reports missing files separately from directories and unavailable roots', () => {
    const root = createRoot();
    fs.mkdirSync(path.join(root, 'directory'));
    expect(inspectRequiredFiles({ root, requiredFiles: ['missing.txt'] })).toMatchObject({
      status: 'incomplete', files: [{ path: 'missing.txt', status: 'missing' }],
    });
    expect(inspectRequiredFiles({ root, requiredFiles: ['directory'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'directory', status: 'unverified' }],
    });
    expect(inspectRequiredFiles({ root: path.join(root, 'absent'), requiredFiles: ['missing.txt'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'missing.txt', status: 'unverified' }],
    });
  });

  it('rejects reported file links before resolving or opening them', () => {
    const root = createRoot();
    const target = path.join(root, 'linked.txt');
    const lstat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) =>
      file === target ? { isSymbolicLink: () => true } : lstat(file, options));
    const realpath = vi.spyOn(fs.realpathSync, 'native');
    const open = vi.spyOn(fs, 'openSync');
    expect(inspectRequiredFiles({ root, requiredFiles: ['linked.txt'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'linked.txt', status: 'unverified' }],
    });
    expect(realpath).not.toHaveBeenCalledWith(target);
    expect(open).not.toHaveBeenCalled();
  });

  it('rejects real file symbolic links when the OS permits creating one', ({ skip }) => {
    const parent = createRoot();
    const root = path.join(parent, 'workspace');
    const outside = path.join(parent, 'outside.txt');
    fs.mkdirSync(root);
    fs.writeFileSync(outside, 'outside synthetic file');
    const link = path.join(root, 'linked.txt');
    try {
      fs.symlinkSync(outside, link, 'file');
    } catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) skip('Windows symlink creation is unavailable in this environment');
      throw error;
    }
    expect(inspectRequiredFiles({ root, requiredFiles: ['linked.txt'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'linked.txt', status: 'unverified' }],
    });
  });

  it('rejects directory junctions used as root aliases or workspace paths', ({ skip }) => {
    const parent = createRoot();
    const root = path.join(parent, 'workspace');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'payload.txt'), 'synthetic outside file');
    const alias = path.join(parent, 'workspace-alias');
    const escape = path.join(root, 'escape');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.symlinkSync(root, alias, linkType);
      fs.symlinkSync(outside, escape, linkType);
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) skip('Directory junction creation is unavailable in this environment');
      throw error;
    }
    expect(inspectRequiredFiles({ root: alias, requiredFiles: ['payload.txt'] })).toMatchObject({ status: 'unavailable' });
    expect(inspectRequiredFiles({ root, requiredFiles: ['escape/payload.txt'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'escape/payload.txt', status: 'unverified' }],
    });
  });

  it('rejects hard-linked required files', ({ skip }) => {
    const root = createRoot();
    const original = path.join(root, 'original.txt');
    fs.writeFileSync(original, 'synthetic hardlink payload');
    try { fs.linkSync(original, path.join(root, 'required.txt')); }
    catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EMLINK'].includes(error?.code)) skip('Hard links are unavailable in this environment');
      throw error;
    }
    expect(inspectRequiredFiles({ root, requiredFiles: ['required.txt'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'required.txt', status: 'unverified' }],
    });
  });

  it('fails closed when a required file identity changes during inspection', () => {
    const root = createRoot();
    const target = path.join(root, 'required.txt');
    const replacement = path.join(root, 'replacement.tmp');
    fs.writeFileSync(target, 'first payload');
    fs.writeFileSync(replacement, 'other payload');
    const lstat = fs.lstatSync.bind(fs);
    let targetChecks = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      if (file === target && ++targetChecks === 2) fs.renameSync(replacement, target);
      return lstat(file, options);
    });
    expect(inspectRequiredFiles({ root, requiredFiles: ['required.txt'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'required.txt', status: 'unverified' }],
    });
  });

  it('discards already checked files if the workspace changes at the end of inspection', () => {
    const root = createRoot();
    const replacement = createRoot();
    const target = path.join(root, 'required.txt');
    fs.writeFileSync(target, 'synthetic payload');
    const lstat = fs.lstatSync.bind(fs);
    const realpath = fs.realpathSync.native.bind(fs.realpathSync);
    let fileChecks = 0;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation((file) => {
      if (file === target) fileChecks += 1;
      return realpath(file);
    });
    vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) =>
      lstat(file === root && fileChecks === 2 ? replacement : file, options));
    expect(inspectRequiredFiles({ root, requiredFiles: ['required.txt'] })).toMatchObject({
      status: 'unavailable', files: [{ path: 'required.txt', status: 'unverified' }],
    });
    expect(fileChecks).toBe(2);
  });
});
