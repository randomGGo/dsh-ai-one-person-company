import { describe, expect, it, vi, beforeEach } from 'vitest';
const hooks = vi.hoisted(() => ({ slots: [], cursor: 0, effects: [] }));
vi.mock('react', async () => {
  const actual = await vi.importActual('react');
  const useState = (initial) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[index], (value) => { hooks.slots[index] = typeof value === 'function' ? value(hooks.slots[index]) : value; }];
  };
  const useRef = (initial) => useState(() => ({ current: initial }))[0];
  const useEffect = (effect, dependencies) => {
    const index = hooks.cursor++;
    const old = hooks.slots[index];
    if (!old || dependencies.some((value, i) => value !== old.dependencies[i])) {
      hooks.effects.push(() => { old?.cleanup?.(); hooks.slots[index] = { dependencies, cleanup: effect() }; });
    }
  };
  return { ...actual, useState, useRef, useEffect };
});
import { FailedReviewRecoveryPanel } from '../src/client/GoalWorkflowContinuationPanel.jsx';

beforeEach(() => { hooks.slots = []; hooks.cursor = 0; hooks.effects = []; });
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
function render(props) {
  hooks.cursor = 0;
  const result = FailedReviewRecoveryPanel(props);
  hooks.effects.splice(0).forEach((effect) => effect());
  return result;
}
const fixture = () => ({
  adapter: { previewFailedGoalWorkflowReview: vi.fn(), approveFailedGoalWorkflowReview: vi.fn(), startFailedGoalWorkflowReview: vi.fn() },
  handoff: { id: 'root' }, agents: [], onUpdated: vi.fn(async () => {}),
  workflow: { steps: [{ id: 'step', title: 'Test', status: 'submitted', attempt: 1, reviewAssignment: { handoffId: 'old-review', status: 'failed' } }] },
  grant: { policy: {} },
});
describe('failed review confirmation interaction state', () => {
  it('deduplicates pending approval and keeps explicit start separate, including repeated start clicks', async () => {
    const props = fixture();
    const frozen = { stepId: 'step', previewDigest: 'a'.repeat(64) };
    props.adapter.previewFailedGoalWorkflowReview.mockResolvedValue(frozen);
    await render(props).props.onPreview('step');
    const approved = deferred();
    props.adapter.approveFailedGoalWorkflowReview.mockReturnValue(approved.promise);
    const view = render(props);
    const first = view.props.onApprove();
    const second = view.props.onApprove();
    expect(props.adapter.approveFailedGoalWorkflowReview).toHaveBeenCalledTimes(1);
    expect(props.adapter.startFailedGoalWorkflowReview).not.toHaveBeenCalled();
    approved.resolve({ recoveryId: 'new-review', status: 'approved', additionalModelRequests: 4 });
    await Promise.all([first, second]);
    const startView = render(props);
    expect(startView.props.approved).toBe(true);
    const started = deferred();
    props.adapter.startFailedGoalWorkflowReview.mockReturnValue(started.promise);
    const a = startView.props.onStart(); const b = startView.props.onStart();
    expect(props.adapter.startFailedGoalWorkflowReview).toHaveBeenCalledTimes(1);
    started.resolve({ recoveryId: 'new-review', status: 'started' });
    await Promise.all([a, b]);
    expect(render(props).props.approved).toBe(false);
  });
  it('drops a preview response after the workflow binding changes', async () => {
    const props = fixture(); const pending = deferred();
    props.adapter.previewFailedGoalWorkflowReview.mockReturnValue(pending.promise);
    const task = render(props).props.onPreview('step');
    const changed = { ...props, workflow: { steps: [{ ...props.workflow.steps[0], reviewAssignment: { handoffId: 'new-review', status: 'pending' } }] } };
    render(changed);
    pending.resolve({ stepId: 'step', previewDigest: 'a'.repeat(64) }); await task;
    expect(render(changed)).toBeNull();
    expect(props.adapter.approveFailedGoalWorkflowReview).not.toHaveBeenCalled();
  });
  it('recovers an approved entry from persisted grant without dispatching on mount', () => {
    const props = fixture();
    props.grant = { policy: { failedReviewRecovery: { recoveryId: 'saved', status: 'approved', additionalModelRequests: 2 } } };
    const view = render(props);
    expect(view.props.approved).toBe(true);
    expect(props.adapter.startFailedGoalWorkflowReview).not.toHaveBeenCalled();
  });
});
