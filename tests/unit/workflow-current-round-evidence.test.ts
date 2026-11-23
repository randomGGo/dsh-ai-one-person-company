import { describe, expect, it } from 'vitest';
import { currentWorkflowReview } from '../../plugins/dsh-workbench/src/client/task-review-evidence.mjs';
import { workflowAttemptHistory } from '../../plugins/dsh-workbench/src/client/workflow-attempt-history.mjs';
import { pendingWorkflowDeliveryAcceptances } from '../../plugins/dsh-workbench/src/shared/workflow-delivery-acceptance.mjs';

const digest = (char: string) => char.repeat(64);

describe('current workflow round evidence', () => {
  it('keeps a prior round inspectable while only exposing the current review', () => {
    const workflow = { handoffId: 'parent-1', steps: [{
      id: 'step-1', attempt: 2,
      attempts: [
        { attempt: 1, resultDigest: digest('a'), review: { decision: 'rework', resultDigest: digest('a'), checks: [{ itemId: 'check-1' }] } },
        { attempt: 2, resultDigest: digest('b'), review: { decision: 'accept', resultDigest: digest('b'), checks: [{ itemId: 'check-1' }] } },
      ],
      review: { decision: 'accept', attempt: 2, resultDigest: digest('b'), checks: [{ itemId: 'check-1' }] },
    }] };

    const history = workflowAttemptHistory(workflow, 'parent-1', 'step-1', 1);
    expect(history?.selected.attempt).toBe(1);
    expect(history?.selected.review.decision).toBe('rework');
    expect(currentWorkflowReview(workflow.steps[0])?.resultDigest).toBe(digest('b'));
  });

  it('does not treat an old-round acceptance as current or pending final acceptance', () => {
    const workflow = { handoffId: 'parent-1', status: 'complete', steps: [{
      id: 'step-1', title: '发布说明', status: 'accepted', attempt: 2,
      result: { summary: '第二轮结果' },
      attempts: [
        { attempt: 1, resultDigest: digest('a'), result: { summary: '第一轮结果' }, deliveryAcceptance: { resultDigest: digest('a') } },
        { attempt: 2, resultDigest: digest('b'), result: { summary: '第二轮结果' }, review: { decision: 'accept', attempt: 2, resultDigest: digest('b') } },
      ],
      review: { decision: 'accept', attempt: 2, resultDigest: digest('b') },
    }] };

    expect(pendingWorkflowDeliveryAcceptances(workflow)).toHaveLength(1);
    expect(pendingWorkflowDeliveryAcceptances(workflow)[0].attempt).toBe(2);
  });
});
