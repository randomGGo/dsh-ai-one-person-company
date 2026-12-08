import { describe, expect, it, vi } from 'vitest';

const hookContext = vi.hoisted(() => ({ renderer: null }));
vi.mock('react', async (importOriginal) => {
  const React = await importOriginal();
  return {
    ...React,
    useState(initial) { return hookContext.renderer.useState(initial); },
    useRef(initial) { return hookContext.renderer.useRef(initial); },
    useMemo(factory, dependencies) { return hookContext.renderer.useMemo(factory, dependencies); },
    useEffect(effect, dependencies) { return hookContext.renderer.useEffect(effect, dependencies); },
  };
});

import React from 'react';
import { DouyinObservationPanel } from '../src/client/DouyinObservationPanel.jsx';

// This hook runner drives the real component and its returned event callbacks without a DOM.
class ComponentHookRunner {
  slots = [];
  cursor = 0;
  pendingEffects = [];
  tree = null;
  stateWrites = 0;

  useState(initial) {
    const index = this.cursor++;
    if (!(index in this.slots)) this.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [this.slots[index], (next) => {
      this.stateWrites++;
      this.slots[index] = typeof next === 'function' ? next(this.slots[index]) : next;
    }];
  }

  useRef(initial) {
    const index = this.cursor++;
    if (!(index in this.slots)) this.slots[index] = { current: initial };
    return this.slots[index];
  }

  useMemo(factory, dependencies) {
    const index = this.cursor++;
    const previous = this.slots[index];
    if (!previous || dependencies.length !== previous.dependencies.length
      || dependencies.some((value, depIndex) => !Object.is(value, previous.dependencies[depIndex]))) {
      this.slots[index] = { value: factory(), dependencies };
    }
    return this.slots[index].value;
  }

  useEffect(effect, dependencies) {
    const index = this.cursor++;
    if (!(index in this.slots)) this.slots[index] = { dependencies: undefined, cleanup: null };
    const slot = this.slots[index];
    const changed = dependencies === undefined || slot.dependencies === undefined
      || dependencies.length !== slot.dependencies.length
      || dependencies.some((value, depIndex) => !Object.is(value, slot.dependencies[depIndex]));
    if (changed) this.pendingEffects.push({ slot, effect, dependencies });
  }

  render(props) {
    this.cursor = 0;
    this.pendingEffects = [];
    hookContext.renderer = this;
    try { this.tree = DouyinObservationPanel(props); }
    finally { hookContext.renderer = null; }
    for (const { slot, effect, dependencies } of this.pendingEffects) {
      slot.cleanup?.();
      slot.dependencies = dependencies;
      slot.effect = effect;
      slot.cleanup = effect() ?? null;
    }
    return this.tree;
  }

  unmount() {
    for (const slot of this.slots) slot?.cleanup?.();
  }

  replayEffects() {
    for (const slot of this.slots) slot?.cleanup?.();
    for (const slot of this.slots) {
      if (typeof slot?.effect === 'function') slot.cleanup = slot.effect() ?? null;
    }
  }
}

function walk(node, result = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, result); return result; }
  if (!node || typeof node !== 'object' || !node.props) return result;
  result.push(node);
  walk(node.props.children, result);
  return result;
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return textOf(node.props?.children);
}

function button(tree, title) {
  return walk(tree).find((element) => element.type === 'button' && textOf(element).trim() === title);
}

function cardPicker(tree, currentCardId) {
  return walk(tree).find((element) => element.type === 'select' && element.props.value === currentCardId);
}

function workIdInput(tree, workId) {
  return walk(tree).find((element) => element.type === 'input' && element.props.value === workId);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

async function flushPromises() {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}

function observation(cardId, workId, accountIdentity) {
  const binding = { cardId, accountIdentity, selectedWork: workId ? { workId, title: `Work ${cardId}`, releaseDate: '2026-11-01' } : null, trackingEnabled: true, lastStatus: 'ok' };
  return { accounts: [binding], binding, latestSnapshot: null, probe: null };
}

function createAdapter() {
  const calls = { getState: [], snapshotLists: [], sync: [] };
  const states = new Map([
    ['card-1', observation('card-1', 'work-01', '@synthetic-01')],
    ['card-2', observation('card-2', 'work-02', '@synthetic-02')],
  ]);
  const getStateQueue = new Map();
  const syncQueue = new Map();
  let probeFailure = null;
  return {
    calls,
    states,
    getStateQueue,
    syncQueue,
    setProbeFailure(value) { probeFailure = value; },
    async getDouyinObservationState(cardId) {
      calls.getState.push(cardId);
      const queued = getStateQueue.get(cardId)?.shift();
      return queued ? queued.promise : states.get(cardId);
    },
    async listDouyinObservationSnapshots(identity) { calls.snapshotLists.push(identity); return []; },
    async listDouyinObservationDrafts() { return []; },
    async listDouyinTrialRecords() { return []; },
    async probeDouyinAccount({ cardId }) {
      if (probeFailure) throw probeFailure;
      return { status: 'ok', accountIdentity: states.get(cardId)?.binding.accountIdentity };
    },
    async syncDouyinObservation(identity) {
      calls.sync.push(identity);
      const queued = syncQueue.get(identity)?.shift();
      return queued ? queued.promise : { status: 'ok' };
    },
  };
}

const cards = [
  { id: 'card-1', title: '合成卡一', responsibleAgentId: 'agent-1' },
  { id: 'card-2', title: '合成卡二', responsibleAgentId: 'agent-2' },
];
const propsFor = (adapter, onCreateHandoffDraft = async () => {}) => ({ adapter, cards, onCreateHandoffDraft });

describe('Douyin observation card scope in the real panel component', () => {
  it('opens only the exact same-card linked handoff and ignores a late read after switching cards', async () => {
    const adapter = createAdapter();
    adapter.listDouyinObservationDrafts = async identity => identity === '@synthetic-01' ? [{
      id: 'synthetic-draft', title: '已交办草稿', goal: '创作任务', kind: 'douyin_video_review',
      linkedHandoffId: 'synthetic-linked-task', evidenceQuality: 'insufficient_baseline',
      evidence: { accountIdentity: identity, snapshotId: 'synthetic-snapshot', workId: 'work-01' },
      facts: [], hypotheses: [], acceptance: [], deliverable: '试做脚本',
    }] : [];
    const handoff = { id: 'synthetic-linked-task', cardId: 'card-1' };
    adapter.getHandoff = vi.fn().mockResolvedValueOnce({ ...handoff, cardId: 'card-2' }).mockResolvedValueOnce(handoff);
    const onViewLinkedHandoff = vi.fn(() => true);
    const props = { ...propsFor(adapter), onViewLinkedHandoff };
    const runner = new ComponentHookRunner();
    runner.render(props);
    await flushPromises();
    let tree = runner.render(props);
    const readCount = adapter.calls.getState.length;
    await button(tree, '打开关联交办').props.onClick();
    tree = runner.render(props);
    expect(textOf(tree)).toContain('关联交办与当前草稿或业务卡片不匹配');
    expect(onViewLinkedHandoff).not.toHaveBeenCalled();
    await button(tree, '打开关联交办').props.onClick();
    tree = runner.render(props);
    expect(onViewLinkedHandoff).toHaveBeenCalledExactlyOnceWith(handoff);
    expect(adapter.getHandoff.mock.calls).toEqual([[handoff.id], [handoff.id]]);
    expect(adapter.calls.getState).toHaveLength(readCount);

    const pending = deferred();
    adapter.getHandoff.mockReturnValueOnce(pending.promise);
    const requested = button(tree, '打开关联交办').props.onClick();
    cardPicker(runner.render(props), 'card-1').props.onChange({ target: { value: 'card-2' } });
    runner.render(props);
    await flushPromises();
    pending.resolve(handoff);
    await requested;
    tree = runner.render(props);
    expect(onViewLinkedHandoff).toHaveBeenCalledTimes(1);
    expect(button(tree, '打开关联交办')).toBeUndefined();
    runner.unmount();
  });

  it('clears prior-card success and error notices while keeping current-card actions working', async () => {
    const adapter = createAdapter();
    const runner = new ComponentHookRunner();
    let props = propsFor(adapter);
    runner.render(props);
    await flushPromises();
    let tree = runner.render(props);

    await button(tree, '核对当前账号').props.onClick();
    await flushPromises();
    tree = runner.render(props);
    expect(textOf(tree)).toContain('读取成功：@synthetic-01');

    cardPicker(tree, 'card-1').props.onChange({ target: { value: 'card-2' } });
    tree = runner.render(props);
    await flushPromises();
    tree = runner.render(props);
    expect(textOf(tree)).not.toContain('读取成功：@synthetic-01');
    expect(workIdInput(tree, 'work-02')).toBeTruthy();

    adapter.setProbeFailure(new Error('synthetic-probe-error'));
    await button(tree, '核对当前账号').props.onClick();
    await flushPromises();
    tree = runner.render(props);
    expect(textOf(tree)).toContain('synthetic-probe-error');

    cardPicker(tree, 'card-2').props.onChange({ target: { value: 'card-1' } });
    tree = runner.render(props);
    await flushPromises();
    tree = runner.render(props);
    expect(textOf(tree)).not.toContain('synthetic-probe-error');
    expect(workIdInput(tree, 'work-01')).toBeTruthy();
    runner.unmount();
  });

  it('ignores old success and failure actions without changing the new card state or busy owner', async () => {
    const adapter = createAdapter();
    const runner = new ComponentHookRunner();
    const props = propsFor(adapter);
    runner.render(props);
    await flushPromises();
    let tree = runner.render(props);
    const oldCardAction = button(tree, '手动同步').props.onClick;
    const oldSuccess = deferred();
    adapter.syncQueue.set('@synthetic-01', [oldSuccess]);
    const oldActionPromise = oldCardAction();
    tree = runner.render(props);
    expect(tree.props.children).toBeTruthy();

    cardPicker(tree, 'card-1').props.onChange({ target: { value: 'card-2' } });
    tree = runner.render(props);
    await flushPromises();
    tree = runner.render(props);
    expect(workIdInput(tree, 'work-02')).toBeTruthy();
    const callsBeforeStaleCallback = adapter.calls.sync.length;
    await oldCardAction();
    expect(adapter.calls.sync).toHaveLength(callsBeforeStaleCallback);

    const currentFailure = deferred();
    adapter.syncQueue.set('@synthetic-02', [currentFailure]);
    const currentActionPromise = button(tree, '手动同步').props.onClick();
    tree = runner.render(props);
    expect(button(tree, '手动同步').props.disabled).toBe(true);

    oldSuccess.resolve({ status: 'ok', message: 'stale success' });
    await oldActionPromise;
    tree = runner.render(props);
    expect(button(tree, '手动同步').props.disabled).toBe(true);
    expect(textOf(tree)).not.toContain('stale success');
    expect(workIdInput(tree, 'work-02')).toBeTruthy();

    cardPicker(tree, 'card-2').props.onChange({ target: { value: 'card-1' } });
    tree = runner.render(props);
    await flushPromises();
    tree = runner.render(props);
    currentFailure.reject(new Error('stale failure'));
    await currentActionPromise;
    tree = runner.render(props);
    expect(textOf(tree)).not.toContain('stale failure');
    expect(workIdInput(tree, 'work-01')).toBeTruthy();
    expect(button(tree, '手动同步').props.disabled).toBe(false);
    runner.unmount();
  });

  it('rejects a stale refresh before account-scoped reads and invalidates actions on adapter replacement and unmount', async () => {
    const adapter = createAdapter();
    const pendingFirstRefresh = deferred();
    adapter.getStateQueue.set('card-1', [pendingFirstRefresh]);
    const runner = new ComponentHookRunner();
    let props = propsFor(adapter);
    runner.render(props);
    cardPicker(runner.tree, 'card-1').props.onChange({ target: { value: 'card-2' } });
    runner.render(props);
    await flushPromises();
    let tree = runner.render(props);
    const accountListCount = adapter.calls.snapshotLists.length;
    pendingFirstRefresh.resolve(observation('card-1', 'stale-work', '@synthetic-01'));
    await flushPromises();
    tree = runner.render(props);
    expect(workIdInput(tree, 'work-02')).toBeTruthy();
    expect(adapter.calls.snapshotLists.slice(accountListCount)).not.toContain('@synthetic-01');

    const adapterAction = deferred();
    adapter.syncQueue.set('@synthetic-02', [adapterAction]);
    const pendingAction = button(tree, '手动同步').props.onClick();
    tree = runner.render(props);
    const replacement = createAdapter();
    props = propsFor(replacement);
    runner.render(props);
    await flushPromises();
    tree = runner.render(props);
    adapterAction.resolve({ status: 'ok', message: 'old adapter result' });
    await pendingAction;
    tree = runner.render(props);
    expect(textOf(tree)).not.toContain('old adapter result');
    expect(workIdInput(tree, 'work-02')).toBeTruthy();

    cardPicker(tree, 'card-2').props.onChange({ target: { value: 'card-1' } });
    tree = runner.render(props);
    await flushPromises();
    tree = runner.render(props);
    expect(workIdInput(tree, 'work-01')).toBeTruthy();

    const unmountAction = deferred();
    replacement.syncQueue.set('@synthetic-01', [unmountAction]);
    const pendingUnmountAction = button(tree, '手动同步').props.onClick();
    runner.render(props);
    const writesAtUnmount = runner.stateWrites;
    runner.unmount();
    unmountAction.resolve({ status: 'ok', message: 'after unmount' });
    await pendingUnmountAction;
    expect(runner.stateWrites).toBe(writesAtUnmount);
  });

  it('survives StrictMode effect cleanup and setup without a render between them', async () => {
    const adapter = createAdapter();
    const firstRefresh = deferred();
    adapter.getStateQueue.set('card-1', [firstRefresh]);
    const runner = new ComponentHookRunner();
    const props = propsFor(adapter);
    runner.render(props);
    runner.replayEffects();
    await flushPromises();
    let tree = runner.render(props);
    expect(workIdInput(tree, 'work-01')).toBeTruthy();

    firstRefresh.resolve(observation('card-1', 'stale-strict-mode-work', '@synthetic-01'));
    await flushPromises();
    tree = runner.render(props);
    expect(workIdInput(tree, 'work-01')).toBeTruthy();
    expect(workIdInput(tree, 'stale-strict-mode-work')).toBeUndefined();
    runner.unmount();
  });
});
