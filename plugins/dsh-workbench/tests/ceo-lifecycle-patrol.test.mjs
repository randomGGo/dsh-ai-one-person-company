import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createCeoLifecyclePatrol } from '../src/host/ceo-lifecycle-patrol.mjs';

const stores = [];
const directories = [];

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ceo-lifecycle-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  let timestamp = Date.parse('2026-11-16T00:00:00.000Z');
  let fingerprint = 'a'.repeat(64);
  let timerId = 0;
  let timerCallback = null;
  let intervalMs = null;
  const grant = { grantId: 'grant-synthetic', status: 'active', expiresAt: timestamp + 86400000,
    patrols: 0, maxPatrols: 4, modelRequests: 0, maxModelRequests: 4 };
  const runControlledTick = vi.fn(options.runControlledTick ?? (async () => ({ status: 'queued', occurrenceId: 'synthetic-occurrence' })));
  const service = createCeoLifecyclePatrol({ store,
    getGrant: options.getGrant ?? (() => grant), getBusinessFingerprint: () => fingerprint,
    runControlledTick, isOwnerAction: options.isOwnerAction ?? (() => ({ authorized: true, actorId: 'synthetic-owner' })),
    now: () => timestamp, monotonicNow: () => timestamp,
    schedule: (callback, ms) => { timerCallback = callback; intervalMs = ms; timerId += 1; return timerId; },
    cancelSchedule: vi.fn((id) => { if (id === timerId) timerCallback = null; }),
  });
  return { store, service, runControlledTick, grant,
    get timerCallback() { return timerCallback; }, get intervalMs() { return intervalMs; },
    setFingerprint(value) { fingerprint = value; }, setTime(value) { timestamp = value; } };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('CEO lifecycle patrol', () => {
  it('persists a closed 60-minute default and requires Owner-selected active grant to enable', async () => {
    const test = setup();
    expect(test.service.getState()).toMatchObject({ enabled: false, intervalMinutes: 60, grantId: null, running: false });
    await test.service.start();
    expect(test.service.getState().running).toBe(true);
    expect(test.timerCallback).toBeNull();
    expect(test.runControlledTick).not.toHaveBeenCalled();
    expect(() => test.service.configure({ enabled: true, intervalMinutes: 60, grantId: null }))
      .toThrow('ceo-lifecycle-patrol-active-grant-required');
    expect(() => test.service.configure({ enabled: false, intervalMinutes: 45, grantId: null }))
      .toThrow('ceo-lifecycle-patrol-configuration-invalid');
    expect(() => createCeoLifecyclePatrol({ store: test.store, getGrant: () => test.grant,
      getBusinessFingerprint: () => 'a'.repeat(64), runControlledTick: async () => ({}), isOwnerAction: () => null })
      .configure({ enabled: false, intervalMinutes: 30, grantId: null })).toThrow('ceo-lifecycle-patrol-owner-required');
    expect(test.service.configure({ enabled: false, intervalMinutes: 30, grantId: null }))
      .toMatchObject({ enabled: false, intervalMinutes: 30 });
    expect(test.service.getState()).toMatchObject({ enabled: false, intervalMinutes: 30, grantId: null });
    const restored = createCeoLifecyclePatrol({ store: test.store, getGrant: () => test.grant,
      getBusinessFingerprint: () => 'a'.repeat(64), runControlledTick: async () => ({}),
      isOwnerAction: () => ({ authorized: true, actorId: 'synthetic-owner' }), now: () => Date.parse('2026-11-16T00:00:00.000Z'),
      schedule: () => 1, cancelSchedule: () => {} });
    expect(restored.getState()).toMatchObject({ enabled: false, intervalMinutes: 30, grantId: null });
    expect(test.runControlledTick).not.toHaveBeenCalled();
  });

  it.each([[30, 1800000], [60, 3600000]])('uses only the selected %i-minute running interval', async (minutes, expectedMs) => {
    const test = setup();
    test.service.configure({ enabled: true, intervalMinutes: minutes, grantId: test.grant.grantId });
    await test.service.start();
    await test.service.start();
    expect(test.intervalMs).toBe(expectedMs);
    expect(test.runControlledTick).toHaveBeenCalledTimes(1);
    expect(test.runControlledTick.mock.calls[0][0].trigger).toBe('startup');
    await test.service.stop();
  });

  it('runs startup once, skips unchanged business state, and triggers once for a new fingerprint', async () => {
    const test = setup();
    test.service.configure({ enabled: true, intervalMinutes: 60, grantId: test.grant.grantId });
    await test.service.start();
    await vi.waitFor(() => expect(test.runControlledTick).toHaveBeenCalledTimes(1));
    const interval = test.timerCallback;
    interval?.();
    await Promise.resolve();
    expect(test.runControlledTick).toHaveBeenCalledTimes(1);
    expect(test.service.getState().recentChecks).toMatchObject([
      { trigger: 'interval', outcome: 'unchanged', relatedOccurrenceId: 'synthetic-occurrence', delayedIntervals: 0 },
      { trigger: 'startup', outcome: 'queued', relatedOccurrenceId: 'synthetic-occurrence', delayedIntervals: 0 },
    ]);
    test.setFingerprint('b'.repeat(64));
    interval?.();
    await vi.waitFor(() => expect(test.runControlledTick).toHaveBeenCalledTimes(2));
    expect(test.runControlledTick.mock.calls[1][0].trigger).toBe('interval');
    await test.service.stop();
  });

  it('separates business deduplication for a newly selected grant', async () => {
    const activeGrant = { status: 'active', expiresAt: Date.parse('2026-11-17T00:00:00.000Z'),
      patrols: 0, maxPatrols: 4, modelRequests: 0, maxModelRequests: 4 };
    const test = setup({ getGrant: (grantId) => ({ ...activeGrant, grantId,
      projectName: grantId === 'grant-project-a' ? '合成项目甲' : '合成项目乙' }) });
    test.service.configure({ enabled: true, intervalMinutes: 60, grantId: 'grant-project-a' });
    await test.service.start();
    await vi.waitFor(() => expect(test.service.getState().lastOutcome).toBe('queued'));
    test.service.configure({ enabled: true, intervalMinutes: 30, grantId: 'grant-project-a' });
    test.timerCallback?.();
    await vi.waitFor(() => expect(test.service.getState().lastOutcome).toBe('unchanged'));
    expect(test.runControlledTick).toHaveBeenCalledTimes(1);
    test.service.configure({ enabled: true, intervalMinutes: 30, grantId: 'grant-project-b' });
    expect(test.service.getState()).toMatchObject({ lastCheckAt: null, lastOutcome: null, lastReason: null, recentChecks: [] });
    test.timerCallback?.();
    await vi.waitFor(() => expect(test.runControlledTick).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(test.service.getState().lastOutcome).toBe('queued'));
    expect(test.service.getExecutionBinding().grantId).toBe('grant-project-b');
    test.timerCallback?.();
    await vi.waitFor(() => expect(test.service.getState().lastOutcome).toBe('unchanged'));
    expect(test.runControlledTick).toHaveBeenCalledTimes(2);
    await test.service.stop();
  });

  it('does not overlap interval ticks or queue catch-up work while a prior check is unresolved', async () => {
    const gate = deferred();
    const test = setup({ runControlledTick: async ({ assertCurrent }) => { await gate.promise; assertCurrent(); return { status: 'queued' }; } });
    test.service.configure({ enabled: true, intervalMinutes: 30, grantId: test.grant.grantId });
    await test.service.start();
    await vi.waitFor(() => expect(test.runControlledTick).toHaveBeenCalledTimes(1));
    test.setFingerprint('b'.repeat(64));
    test.setTime(Date.parse('2026-11-16T02:00:00.000Z'));
    test.timerCallback?.();
    test.timerCallback?.();
    expect(test.runControlledTick).toHaveBeenCalledTimes(1);
    expect(test.service.getState()).toMatchObject({ lastOutcome: null, recentChecks: [
      { trigger: 'interval', outcome: 'skipped', reason: 'lifecycle-patrol-in-flight', delayedIntervals: 0 },
      { trigger: 'interval', outcome: 'skipped', reason: 'lifecycle-patrol-in-flight', delayedIntervals: 3 },
    ] });
    gate.resolve();
    await vi.waitFor(() => expect(test.service.getState().lastOutcome).toBe('queued'));
    test.timerCallback?.();
    await vi.waitFor(() => expect(test.runControlledTick).toHaveBeenCalledTimes(2));
    await test.service.stop();
  });

  it('stops future ticks and waits for an in-flight tick before recording the close checkpoint', async () => {
    const gate = deferred();
    const test = setup({ runControlledTick: async ({ assertCurrent }) => { await gate.promise; assertCurrent(); return { status: 'queued' }; } });
    test.service.configure({ enabled: true, intervalMinutes: 60, grantId: test.grant.grantId });
    await test.service.start();
    await vi.waitFor(() => expect(test.runControlledTick).toHaveBeenCalledTimes(1));
    const interval = test.timerCallback;
    expect(test.service.isChecking()).toBe(true);
    const closing = test.service.stop();
    interval?.();
    gate.resolve();
    await closing;
    expect(test.service.isChecking()).toBe(false);
    interval?.();
    await Promise.resolve();
    expect(test.runControlledTick).toHaveBeenCalledTimes(1);
    expect(test.service.getState()).toMatchObject({ running: false, enabled: true, stoppedAt: '2026-11-16T00:00:00.000Z' });
    expect(test.timerCallback).toBeNull();
  });

  it('does not run when the configured grant is revoked or has exhausted its model-request budget', async () => {
    const revoked = setup({ getGrant: () => ({ grantId: 'grant-synthetic', status: 'revoked', revokedAt: 'synthetic',
      expiresAt: Date.parse('2026-11-17T00:00:00.000Z'), patrols: 0, maxPatrols: 1, modelRequests: 0, maxModelRequests: 1 }) });
    expect(() => revoked.service.configure({ enabled: true, intervalMinutes: 60, grantId: revoked.grant.grantId }))
      .toThrow('ceo-lifecycle-patrol-active-grant-required');
    expect(revoked.runControlledTick).not.toHaveBeenCalled();
  });
});
