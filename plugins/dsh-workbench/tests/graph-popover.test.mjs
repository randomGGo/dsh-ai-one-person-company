import { describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  effects: [], refs: [], states: [], refIndex: 0, stateIndex: 0,
}));

vi.mock('react', () => {
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    forwardRef: (render) => render,
    memo: (render) => render,
  };
  return {
    default: React,
    useCallback: (callback) => callback,
    useEffect: (effect) => hooks.effects.push(effect),
    useId: () => 'test-graph',
    useMemo: (callback) => callback(),
    useRef: (value) => {
      const index = hooks.refIndex++;
      return hooks.refs[index] ??= { current: value };
    },
    useState: (initial) => {
      const index = hooks.stateIndex++;
      if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial;
      return [hooks.states[index], (value) => { hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value; }];
    },
  };
});

import { GraphCanvas } from '../src/client/GraphCanvas.jsx';
import { LEGACY_GRAPH_VIEW_KEY, OLDEST_GRAPH_VIEW_KEY, GRAPH_VIEW_KEY, createGraphLayout } from '../src/client/graph-view.mjs';

import { attachPopoverEscape, clearPopoverTimer, dismissGraphPopover, focusGraphPopoverAction, observePopoverResize, positionGraphPopover, schedulePopoverTimer } from '../src/client/graph-popover.mjs';

describe('graph hover detail placement and cleanup', () => {
  it('moves keyboard focus from an Agent node to its first available action', () => {
    const action = { focus: vi.fn() };
    const popover = { querySelector: vi.fn(() => action) };
    expect(focusGraphPopoverAction(popover)).toBe(true);
    expect(popover.querySelector).toHaveBeenCalledWith('.graph-open-agent-cards:not(:disabled), .graph-edit-agent:not(:disabled)');
    expect(action.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(focusGraphPopoverAction(null)).toBe(false);
  });
  it('does not read or migrate a saved graph view until the canvas has a measured size', () => {
    hooks.effects = [];
    hooks.refs = [];
    hooks.states = [];
    const groups = [{ agent: { id: 'ceo', name: 'CEO Agent', managerId: null }, cards: [] }];
    const legacyLayout = createGraphLayout(groups, 960, { legacy: true });
    const legacyText = JSON.stringify({ version: 1, scale: 0.88, offset: { x: 10, y: 20 }, positions: legacyLayout.positions });
    const values = new Map([[OLDEST_GRAPH_VIEW_KEY, legacyText]]);
    let reads = 0;
    let writes = 0;
    const storage = {
      getItem(key) { reads += 1; return values.get(key) ?? null; },
      setItem(key, value) { writes += 1; values.set(key, value); },
    };
    let observeSize;
    class FakeResizeObserver {
      constructor(callback) { observeSize = callback; }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('window', { localStorage: storage, matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const props = { groups, overviewRef: { current: { getBoundingClientRect: () => ({ left: 0, top: 0, right: 1800, bottom: 900, width: 1800, height: 900 }) } } };
    const render = () => {
      hooks.refIndex = 0;
      hooks.stateIndex = 0;
      hooks.effects = [];
      GraphCanvas(props);
    };
    let resizeCleanup;
    try {
      render();
      hooks.refs[0].current = {};
      resizeCleanup = hooks.effects[1]();
      hooks.effects[6]();
      expect([reads, writes]).toEqual([0, 0]);

      observeSize([{ contentRect: { width: 1800, height: 900 } }]);
      render();
      hooks.effects[6]();
      expect(reads).toBeGreaterThan(0);
      expect(writes).toBe(1);
      expect(values.get(OLDEST_GRAPH_VIEW_KEY)).toBe(legacyText);
      expect(JSON.parse(values.get(GRAPH_VIEW_KEY)).version).toBe(7);
      render();
      hooks.effects[6]();
      expect(writes).toBe(1);
    } finally {
      resizeCleanup?.();
      vi.unstubAllGlobals();
    }
  });

  it('runs the hover effect, observes the canvas and popup, then cleans up', () => {
    hooks.effects = [];
    hooks.refs = [];
    hooks.states = [];
    const observed = [];
    const listeners = new Map();
    let disconnected = false;
    class FakeResizeObserver {
      constructor(callback) { this.callback = callback; }
      observe(target) { observed.push(target); }
      disconnect() { disconnected = true; }
    }
    const node = {
      dataset: { graphNodeId: 'root' },
      getBoundingClientRect: () => ({ left: 120, right: 180, top: 100, bottom: 160, width: 60, height: 60 }),
    };
    const stage = { querySelectorAll: () => [node] };
    const overview = {
      getBoundingClientRect: () => ({ left: 0, right: 600, top: 0, bottom: 500, width: 600, height: 500 }),
    };
    const popup = {
      getBoundingClientRect: () => ({ width: 200, height: 160 }),
    };
    vi.stubGlobal('window', {
      addEventListener: (type, listener) => listeners.set(type, listener),
      removeEventListener: (type, listener) => { if (listeners.get(type) === listener) listeners.delete(type); },
    });
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const props = { groups: [], overviewRef: { current: overview } };

    const render = () => {
      hooks.refIndex = 0;
      hooks.stateIndex = 0;
      hooks.effects = [];
      GraphCanvas(props);
    };
    render();
    hooks.refs[0].current = stage;
    hooks.refs[9].current = popup;
    hooks.states[5] = { type: 'root', id: 'root', nodeId: 'root' };
    render();

    let cleanup;
    try {
      cleanup = hooks.effects[4]();
      expect(observed).toEqual([overview, popup]);
      expect([...listeners.keys()]).toEqual(['resize', 'scroll']);
      cleanup();
      cleanup = null;
      expect(disconnected).toBe(true);
      expect(listeners.size).toBe(0);
    } finally {
      cleanup?.();
      vi.unstubAllGlobals();
    }
  });

  it('chooses a side and clamps the real viewport rectangle within its canvas bounds', () => {
    const bounds = { left: 80, top: 40, right: 980, bottom: 720 };
    const popup = { width: 340, height: 400 };
    const rightEdgeAnchor = { left: 870, right: 930, top: 320, bottom: 380, width: 60, height: 60 };
    const leftResult = positionGraphPopover(rightEdgeAnchor, bounds, popup);
    expect(leftResult.placement).toBe('left');
    expect(leftResult.left).toBeGreaterThanOrEqual(bounds.left + 8);
    expect(leftResult.left + popup.width).toBeLessThanOrEqual(bounds.right - 8);
    expect(leftResult.top).toBeGreaterThanOrEqual(bounds.top + 8);
    expect(leftResult.top + popup.height).toBeLessThanOrEqual(bounds.bottom - 8);

    const middleAnchor = { left: 250, right: 300, top: 220, bottom: 270, width: 50, height: 50 };
    expect(positionGraphPopover(middleAnchor, { ...bounds, right: 500 }, { width: 340, height: 180 }).placement).toBe('bottom');

    const narrowBounds = { left: 400, top: 100, right: 680, bottom: 520 };
    const narrowPopup = { width: 264, height: 280 };
    const narrowResult = positionGraphPopover({ left: 570, right: 630, top: 210, bottom: 270, width: 60, height: 60 }, narrowBounds, narrowPopup);
    expect(narrowResult.left).toBeGreaterThanOrEqual(narrowBounds.left + 8);
    expect(narrowResult.left + narrowPopup.width).toBeLessThanOrEqual(narrowBounds.right - 8);
  });

  it('cancels hover timers and removes Escape listeners', () => {
    const callbacks = new Map();
    let nextId = 0;
    const listeners = new Map();
    const fakeWindow = {
      setTimeout(callback) { const id = ++nextId; callbacks.set(id, callback); return id; },
      clearTimeout(id) { callbacks.delete(id); },
      addEventListener(type, handler) { listeners.set(type, handler); },
      removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); },
    };
    const timerRef = { current: null };
    let shown = 0;
    schedulePopoverTimer(fakeWindow, timerRef, () => { shown += 1; }, 100);
    const firstId = timerRef.current;
    schedulePopoverTimer(fakeWindow, timerRef, () => { shown += 1; }, 170);
    expect(callbacks.has(firstId)).toBe(false);
    let dismissed = 0;
    schedulePopoverTimer(fakeWindow, timerRef, () => { shown += 1; }, 100);
    const cleanup = attachPopoverEscape(fakeWindow, () => dismissGraphPopover(fakeWindow, timerRef, () => { dismissed += 1; }));
    listeners.get('keydown')({ key: 'Escape' });
    expect(dismissed).toBe(1);
    expect(timerRef.current).toBeNull();
    expect(callbacks.size).toBe(0);
    expect(shown).toBe(0);
    clearPopoverTimer(fakeWindow, timerRef);
    cleanup();
    expect(listeners.size).toBe(0);
  });

  it('recalculates when either the canvas or popup resizes and disconnects on cleanup', () => {
    const canvas = {};
    const popup = {};
    let observed = [];
    let callback;
    let disconnected = false;
    class FakeResizeObserver {
      constructor(onResize) { callback = onResize; }
      observe(target) { observed.push(target); }
      disconnect() { disconnected = true; }
    }
    let recalculations = 0;
    const cleanup = observePopoverResize(FakeResizeObserver, [canvas, popup], () => { recalculations += 1; });
    expect(observed).toEqual([canvas, popup]);
    callback([{ target: popup }]);
    expect(recalculations).toBe(1);
    cleanup();
    expect(disconnected).toBe(true);
  });
});
