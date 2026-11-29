import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveHealth } from '../src/host/archive-health.mjs';

const databases = [];
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const finding = { code: 'missing-file', path: '02-项目档案/示例/当前状态.md', message: '缺少状态文件' };

function fixture({ bindingId = 'sample-a', scan = vi.fn(async () => ({ issues: [] })), dispatch = vi.fn(() => null), now = () => Date.parse('2026-11-29T00:00:00.000Z') } = {}) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  const store = { db, transaction: WorkbenchStore.prototype.transaction };
  let location = { bindingId, identityValid: true, accessDenied: false };
  const archiveWorkspace = { getArchiveLocation: vi.fn(async () => location) };
  const service = createArchiveHealth({ store, archiveWorkspace, scan, dispatch, now });
  return { db, store, service, scan, dispatch, archiveWorkspace, setLocation(value) { location = value; } };
}

afterEach(() => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) db.close();
});

describe('routine archive health', () => {
  it('defaults to disabled, reads status without scanning, and records manual sample results without dispatch', async () => {
    const f = fixture({ scan: vi.fn(async () => ({ issues: [finding] })) });
    expect(await f.service.getState()).toMatchObject({ bindingId: 'sample-a', enabled: false, status: 'idle', issues: [] });
    expect(f.scan).not.toHaveBeenCalled();
    const state = await f.service.run('sample-a');
    expect(state).toMatchObject({ enabled: false, status: 'issues', issues: [{ ...finding, handoffId: null }] });
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('deduplicates identical findings and gives a pending batch a stable valid UUID', async () => {
    let f;
    const dispatch = vi.fn(({ onCreated }) => {
      f.store.transaction(() => onCreated('archive-task-1'));
      return { handoffId: 'archive-task-1' };
    });
    f = fixture({ scan: vi.fn(async () => ({ issues: [finding] })), dispatch });
    await f.service.configure({ bindingId: 'sample-a', enabled: true });
    await f.service.run('sample-a');
    await f.service.run('sample-a');
    expect(dispatch).toHaveBeenCalledTimes(1);
    const call = dispatch.mock.calls[0][0];
    expect(call.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(call.issueIds).toHaveLength(1);
    expect(await f.service.getState()).toMatchObject({ issues: [{ handoffId: 'archive-task-1' }] });
  });

  it('resolves findings only after a complete clean scan and reopens recurrence', async () => {
    const scan = vi.fn().mockResolvedValueOnce({ issues: [finding] })
      .mockResolvedValueOnce({ issues: [], incomplete: true })
      .mockResolvedValueOnce({ issues: [] })
      .mockResolvedValueOnce({ issues: [finding] });
    const f = fixture({ scan });
    await f.service.run('sample-a');
    const id = (await f.service.getState()).issues[0].id;
    expect((await f.service.run('sample-a')).issues.map((item) => item.id)).toContain(id);
    expect((await f.service.run('sample-a')).issues).toEqual([]);
    expect((await f.service.run('sample-a')).issues[0]).toMatchObject({ id, ...finding });
  });

  it('keeps issue records and retries failures after one hour; failed scans do not resolve findings', async () => {
    let clock = Date.parse('2026-11-29T00:00:00.000Z');
    const scan = vi.fn().mockResolvedValueOnce({ issues: [finding] }).mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'archive-read-denied' })).mockResolvedValueOnce({ issues: [] });
    const f = fixture({ scan, now: () => clock });
    await f.service.configure({ bindingId: 'sample-a', enabled: true });
    await f.service.run('sample-a');
    await f.service.run('sample-a');
    expect(await f.service.getState()).toMatchObject({ status: 'failed', error: 'archive-read-denied', issues: [{ ...finding }] });
    await f.service.run('sample-a', { manual: false });
    expect(scan).toHaveBeenCalledTimes(2);
    clock += HOUR + 1;
    await f.service.run('sample-a', { manual: false });
    expect(scan).toHaveBeenCalledTimes(3);
    expect((await f.service.getState()).nextCheckAt).toBe(new Date(clock + DAY).toISOString());
  });

  it('keeps settings and cooldown after restart and only runs the bound opted-in archive when due', async () => {
    vi.useFakeTimers();
    let clock = Date.parse('2026-11-29T00:00:00.000Z');
    const first = fixture({ now: () => clock });
    await first.service.configure({ bindingId: 'sample-a', enabled: true });
    await first.service.run('sample-a');
    first.service.close();
    const nextScan = vi.fn(async () => ({ issues: [] }));
    const second = createArchiveHealth({ store: first.store, archiveWorkspace: first.archiveWorkspace,
      scan: nextScan, dispatch: vi.fn(() => null), now: () => clock });
    expect(await second.getState()).toMatchObject({ enabled: true, status: 'passed', nextCheckAt: new Date(clock + DAY).toISOString() });
    second.start();
    await vi.waitFor(async () => expect((await second.getState()).status).toBe('passed'));
    expect(nextScan).not.toHaveBeenCalled();
    clock += DAY + 1;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(nextScan).toHaveBeenCalledTimes(1);
    await expect(second.run('sample-b', { manual: false })).rejects.toThrow('archive-health-binding-stale');
    expect(await second.getState()).toMatchObject({ bindingId: 'sample-a' });
    second.close();
  });

  it('does not scan stale bindings and rejects rebinds while scanning before any finding is persisted', async () => {
    const f = fixture({ scan: vi.fn(async () => ({ issues: [finding] })) });
    f.setLocation({ bindingId: 'sample-b', identityValid: true, accessDenied: false });
    await expect(f.service.run('sample-a')).rejects.toThrow('archive-health-binding-stale');
    expect(f.scan).not.toHaveBeenCalled();
    f.setLocation({ bindingId: 'sample-a', identityValid: true, accessDenied: false });
    let release;
    f.scan.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const pending = f.service.run('sample-a');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    f.setLocation({ bindingId: 'sample-b', identityValid: true, accessDenied: false });
    release({ issues: [finding] });
    await pending;
    expect(f.db.prepare('SELECT count(*) AS count FROM workbench_archive_health_findings').get().count).toBe(0);
  });

  it('does not run automatic checks while disabled, applies hourly cooldown and stops after close', async () => {
    vi.useFakeTimers();
    let clock = Date.parse('2026-11-29T00:00:00.000Z');
    const scan = vi.fn(async () => ({ issues: [] }));
    const f = fixture({ scan, now: () => clock });
    f.service.start();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(scan).not.toHaveBeenCalled();
    await f.service.configure({ bindingId: 'sample-a', enabled: true });
    f.service.close();
    clock += DAY;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(scan).not.toHaveBeenCalled();
    await expect(f.service.run('sample-a')).resolves.toMatchObject({ status: 'idle' });
  });

  it('runs an opted-in due check at startup and on the hourly scheduler tick', async () => {
    vi.useFakeTimers();
    let clock = Date.parse('2026-11-29T00:00:00.000Z');
    const scan = vi.fn(async () => ({ issues: [] }));
    const f = fixture({ scan, now: () => clock });
    await f.service.configure({ bindingId: 'sample-a', enabled: true });
    f.service.start();
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    clock += DAY;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(scan).toHaveBeenCalledTimes(2);
    await f.service.close();
  });

  it('retries an undispatched finding after the archive Agent becomes available', async () => {
    let f;
    const dispatch = vi.fn().mockImplementationOnce(() => null).mockImplementationOnce(({ onCreated }) => {
      f.store.transaction(() => onCreated('archive-task-2'));
      return { handoffId: 'archive-task-2' };
    });
    f = fixture({ scan: vi.fn(async () => ({ issues: [finding] })), dispatch });
    await f.service.configure({ bindingId: 'sample-a', enabled: true });
    await f.service.run('sample-a');
    expect(await f.service.getState()).toMatchObject({ error: 'archive-agent-unavailable', issues: [{ handoffId: null }] });
    await f.service.run('sample-a');
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[0][0].requestId).toBe(dispatch.mock.calls[1][0].requestId);
    expect(await f.service.getState()).toMatchObject({ error: null, issues: [{ handoffId: 'archive-task-2' }] });
  });
});
