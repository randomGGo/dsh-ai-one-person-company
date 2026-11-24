import { describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ states: [], index: 0 }));
vi.mock('react', () => ({
  default: { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }) },
  useState: (initial) => {
    const index = hooks.index++;
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial;
    return [hooks.states[index], (value) => { hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value; }];
  },
}));

import { CeoControlledRecoveryActions } from '../src/client/CeoControlledRecoveryActions.jsx';

function reset() { hooks.states = []; hooks.index = 0; }
function render(props) { hooks.index = 0; return CeoControlledRecoveryActions(props); }
function elements(tree, output = []) {
  if (Array.isArray(tree)) { tree.forEach((item) => elements(item, output)); return output; }
  if (!tree || typeof tree !== 'object') return output;
  output.push(tree);
  elements(tree.props?.children, output);
  return output;
}

describe('CEO controlled recovery actions', () => {
  it('uses the Owner adapter for a known queued pending task and refreshes state', async () => {
    reset();
    const occurrence = { occurrenceId: 'synthetic-pending', projectName: 'Synthetic', handoffId: 'handoff-1', status: 'queued' };
    const adapter = { resumeCeoControlledPendingOccurrence: vi.fn(async () => ({ status: 'started' })) };
    const onUpdated = vi.fn();
    const handoffs = [{ id: 'handoff-1', goal: 'Synthetic task', execution: { status: 'queued', queue: { state: 'queued' } } }];
    const stale = elements(render({ adapter, occurrences: [occurrence], handoffs, canResume: false })).filter(node => node.type === 'button');
    expect(stale.find(node => node.props.children.includes('继续启动已排队任务')).props.disabled).toBe(true);
    expect(stale.find(node => node.props.children.includes('取消未启动任务')).props.disabled).toBe(false);
    const button = elements(render({ adapter, occurrences: [occurrence], handoffs, onUpdated })).find((node) => node.type === 'button'
      && node.props.children.includes('继续启动已排队任务'));
    expect(button).toBeTruthy();
    await button.props.onClick();
    expect(adapter.resumeCeoControlledPendingOccurrence).toHaveBeenCalledWith({ occurrenceId: occurrence.occurrenceId });
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown outcomes read-only and never offers automatic replay', async () => {
    reset();
    const tree = render({ adapter: {}, occurrences: [
      { occurrenceId: 'synthetic-unknown', status: 'outcome_unknown', reason: 'synthetic-unknown-result' },
    ] });
    const nodes = elements(tree);
    expect(nodes.some((node) => node.type === 'button')).toBe(false);
    expect(nodes.some((node) => node.props?.role === 'note')).toBe(true);
  });
});
