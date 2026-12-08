import { describe, expect, it, vi } from 'vitest';
import { createAutoRefresh, DEFAULT_POLL_INTERVAL_MS, getAutoRefreshInterval, mergeAutoRefresh, PARKED_POLL_INTERVAL_MS } from '../src/client/auto-refresh.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function fakeScheduler() {
  const timers = [];
  return {
    timers,
    schedule(fn, ms) { const handle = { fn, ms, cancelled: false }; timers.push(handle); return handle; },
    cancelSchedule(handle) { handle.cancelled = true; },
  };
}

const workspaceWith = (status) => ({
  cards: [], agents: [], handoffs: [{ execution: { status } }],
});

describe('auto refresh activation', () => {
  it('schedules only for active tasks and stops after they finish', () => {
    const scheduler = fakeScheduler();
    const controller = createAutoRefresh({ loadWorkspace: async () => ({}), ...scheduler });
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(3000);
    for (const status of ['starting', 'running', 'interrupted', 'queued']) {
      expect(getAutoRefreshInterval({ workspace: workspaceWith(status) })).toBe(3000);
    }
    for (const status of ['queued_paused', 'cancelled', 'completed']) {
      expect(getAutoRefreshInterval({ workspace: workspaceWith(status) })).toBeNull();
    }
    expect(getAutoRefreshInterval({ workspace: workspaceWith('running'), preview: true })).toBeNull();
    expect(getAutoRefreshInterval({ workspace: { handoffs: [], overviewHandoffs: workspaceWith('running').handoffs } })).toBe(3000);
    expect(getAutoRefreshInterval({ workspace: {
      overviewHandoffs: workspaceWith('pending').handoffs, handoffs: workspaceWith('running').handoffs,
    } })).toBe(3000);
    expect(getAutoRefreshInterval({ workspace: { unassignedTargets: [{ ceoActiveStage: 'staffing' }] } })).toBe(3000);
    expect(getAutoRefreshInterval({ workspace: { unassignedTargets: [{ ceoGoalProgress: { automation: { status: 'planning' },
      progress: { phase: 'queued_paused' } } }] } })).toBeNull();

    controller.start();
    controller.start();
    expect(scheduler.timers).toHaveLength(1);
    expect(scheduler.timers[0].ms).toBe(3000);
    controller.stop();
    expect(scheduler.timers[0].cancelled).toBe(true);
    controller.dispose();
  });

  it('slows both workspace projections only for current parked work and resumes fast polling on change', async () => {
    const parked = { execution: { status: 'interrupted', slotPark: { status: 'parked' } } };
    const active = { execution: { status: 'running' } };
    const read = (handoffs) => getAutoRefreshInterval({ workspace: { overviewHandoffs: handoffs, workspaceAuthorizationExpiresAt: null } });
    expect(PARKED_POLL_INTERVAL_MS).toBe(15_000);
    expect(read([parked])).toBe(15_000);
    expect(read([parked, active])).toBe(3000);
    expect(read([parked, ...workspaceWith('interrupted').handoffs])).toBe(3000);
    expect(read([{ execution: { status: 'interrupted', slotPark: { status: 'consumed' } } }])).toBe(3000);
    expect(getAutoRefreshInterval({ workspace: { handoffs: [parked], workspaceAuthorizationExpiresAt: 1000 } })).toBe(15_000);
    expect(getAutoRefreshInterval({ workspace: { handoffs: [parked] } })).toBe(3000);

    const scheduler = fakeScheduler();
    const result = { ...workspaceWith('running'), workspaceAuthorizationExpiresAt: null };
    const loadWorkspace = vi.fn().mockResolvedValue(result);
    const onSync = vi.fn((next) => controller.start(getAutoRefreshInterval({ workspace: next })));
    const controller = createAutoRefresh({ loadWorkspace, onSync, ...scheduler });
    controller.start(read([parked]));
    expect(scheduler.timers[0].ms).toBe(15_000);
    scheduler.timers[0].fn();
    await Promise.resolve();
    expect(loadWorkspace).toHaveBeenCalledOnce();
    expect(scheduler.timers.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([[15_000, true], [3000, false]]);
    controller.dispose();
  });

  it('skips reads while a write is in progress, including explicit refresh requests', async () => {
    const loadWorkspace = vi.fn();
    const controller = createAutoRefresh({ loadWorkspace, isPaused: () => true });
    await expect(controller.tick()).resolves.toBe('paused');
    expect(loadWorkspace).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('does not stack slow reads and recovers after an error', async () => {
    const pending = deferred();
    const loadWorkspace = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValue({ cards: [], agents: [], handoffs: [] });
    const onSync = vi.fn();
    const onError = vi.fn();
    const controller = createAutoRefresh({ loadWorkspace, onSync, onError });

    const first = controller.tick();
    await expect(controller.tick()).resolves.toBe('in-flight');
    expect(loadWorkspace).toHaveBeenCalledTimes(1);
    pending.resolve({ cards: [], agents: [], handoffs: [] });
    await expect(first).resolves.toBe('synced');

    await expect(controller.tick()).resolves.toBe('failed');
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('temporary failure'));
    await expect(controller.tick()).resolves.toBe('synced');
    expect(onSync).toHaveBeenCalledTimes(2);
  });

  it('discards a read invalidated by a write epoch', async () => {
    const pending = deferred();
    let writeEpoch = 0;
    const onSync = vi.fn();
    const controller = createAutoRefresh({ loadWorkspace: () => pending.promise, onSync, getWriteEpoch: () => writeEpoch });
    const running = controller.tick();
    writeEpoch += 1;
    pending.resolve({ cards: [], agents: [], handoffs: [] });
    await expect(running).resolves.toBe('stale');
    expect(onSync).not.toHaveBeenCalled();
  });

  it('ignores a late response after dispose', async () => {
    const pending = deferred();
    const scheduler = fakeScheduler();
    const onSync = vi.fn();
    const controller = createAutoRefresh({ loadWorkspace: () => pending.promise, onSync, ...scheduler });
    controller.start();
    const running = controller.tick();
    controller.dispose();
    expect(scheduler.timers[0].cancelled).toBe(true);
    pending.resolve({ cards: [], agents: [], handoffs: [] });
    await expect(running).resolves.toBe('stale');
    expect(onSync).not.toHaveBeenCalled();
  });
});

describe('auto refresh merge', () => {
  it('keeps dirty draft fields and applies metrics only to the currently selected card', () => {
    const next = {
      cards: [
        { id: 'card-a', metrics: [{ id: 'a-metric', value: 42 }] },
        { id: 'card-b', metrics: [{ id: 'b-metric', value: 25 }] },
      ],
      agents: [], handoffs: [],
    };
    const unsavedDraftB = {
      id: 'card-b', title: '未保存标题', projectName: '未保存项目',
      responsibleAgentId: 'agent-draft', description: '未保存说明',
      metrics: [{ id: 'b-metric', value: 1 }],
    };

    // 读请求发起时可能选中 A；完成回调/函数式 setter 应根据当前选择 B 合并。
    const merged = mergeAutoRefresh({ selectedId: 'card-b', draft: unsavedDraftB }, next);
    expect(merged.draft).toEqual({ ...unsavedDraftB, metrics: [{ id: 'b-metric', value: 25 }] });
    expect(merged.draft.title).toBe('未保存标题');
    expect(mergeAutoRefresh({ selectedId: 'card-a', draft: unsavedDraftB }, next).draft).toBe(unsavedDraftB);
  });
});
