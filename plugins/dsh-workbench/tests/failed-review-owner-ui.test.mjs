import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FailedReviewRecoveryView } from '../src/client/GoalWorkflowContinuationPanel.jsx';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';

const resources = [];
afterEach(async () => {
  for (const { product, store, directory } of resources.splice(0)) {
    await product?.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true });
  }
});
const preview = { previewDigest: 'a'.repeat(64), stepId: 'step-1', usedModelRequests: 9, usedDispatches: 2,
  sourceReviewHandoffId: 'failed-review', reviewerAgentId: 'reviewer', resultDigest: 'b'.repeat(64),
  files: [{ path: 'agent-preset.mjs', size: 6159 }] };
const render = (props) => renderToStaticMarkup(React.createElement(FailedReviewRecoveryView, props));

describe('failed independent review Owner controls', () => {
  it('shows usage, the separate authorization scope and approval without start', () => {
    const markup = render({ preview, failedSteps: [], agents: [{ id: 'reviewer', name: '独立审核员' }] });
    expect(markup).toContain('此前累计：2 次启动、9 次模型请求');
    expect(markup).toContain('此处需要单独授权 1 次启动');
    expect(markup).toContain('本次新增模型请求上限');
    expect(markup).toContain('CEO 与执行者零新增启动');
    expect(markup).toContain('agent-preset.mjs');
    expect(markup).toContain('批准本次审核范围（暂不启动）');
    expect(markup).not.toContain('使用本次新授权启动一次只读审核');
  });
  it('names both routes and requires a specific approval to switch models', () => {
    const routeChange = { previous: { provider: 'previous', model: 'reviewer-model' },
      next: { provider: 'current', model: 'account-model' } };
    const markup = render({ preview: { ...preview, textOnly: true, maxAdditionalModelRequests: 1, files: undefined, routeChange }, requests: '1' });
    expect(markup).toContain('本次改用 current / account-model。原复核使用 previous / reviewer-model。');
    expect(markup).toContain('批准本次改用新模型（暂不启动）');
    expect(markup).not.toContain('使用本次新授权启动一次只读审核');
    expect(render({ recovery: { recoveryId: 'recovery-route', textOnly: true, routeChange } }))
      .toContain('本次已批准 current / account-model。');
  });
  it('only offers explicit start for an approved recovery and disables it during submission', () => {
    const recovery = { recoveryId: 'recovery-1', additionalModelRequests: 4 };
    expect(render({ recovery, approved: true })).toContain('刷新或重新打开不会自动启动');
    expect(render({ recovery, approved: true, busy: true })).toContain('disabled=""');
    expect(render({ recovery, approved: false })).not.toContain('使用本次新授权启动一次只读审核');
  });
  it.each(['0', '5', '1.5', 'NaN'])('rejects invalid incremental request limits in the view: %s', (requests) => {
    expect(render({ preview, requests })).toMatch(/disabled=""[^>]*>批准本次审核范围/);
  });
  it('routes exact Owner operations and rejects unexpected inputs before touching recovery', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-review-owner-ui-'));
    const store = new WorkbenchStore(directory);
    const resource = { product: null, store, directory }; resources.push(resource);
    ensureDefaultOrganization(store);
    const product = await createDesktopProduct({ store, stateDir: directory });
    resource.product = product;
    const service = { preview: vi.fn(async (input) => input), approve: vi.fn(async (input) => input), start: vi.fn(async (input) => input) };
    product.goalWorkflowContinuation.failedReviewRecovery = service;
    const Base = class { constructor(ctx) { this.ctx = ctx; } };
    const Remote = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const owner = new Remote({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, product);
    const guest = new Remote({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {}, product);
    const request = { handoffId: 'root-1', stepId: 'step-1' };
    await expect(owner.invokeProductAction({ method: 'previewFailedGoalWorkflowReview', args: [request] })).resolves.toEqual({ value: request });
    await expect(guest.invokeProductAction({ method: 'previewFailedGoalWorkflowReview', args: [request] })).rejects.toThrow();
    const approval = { ...request, expectedPreviewDigest: 'a'.repeat(64), maxModelRequests: 4, expiresAt: Date.now() + 60_000 };
    await expect(owner.invokeProductAction({ method: 'approveFailedGoalWorkflowReview', args: [approval] })).resolves.toEqual({ value: approval });
    await expect(owner.invokeProductAction({ method: 'startFailedGoalWorkflowReview', args: [{ recoveryId: 'recovery-1' }] })).resolves.toEqual({ value: { recoveryId: 'recovery-1' } });
    for (const invalid of [{ ...approval, maxModelRequests: 5 }, { ...approval, autoStart: true }, { ...approval, expectedPreviewDigest: 'wrong' }]) {
      await expect(owner.invokeProductAction({ method: 'approveFailedGoalWorkflowReview', args: [invalid] })).rejects.toThrow('invalid-failed-review-approval');
    }
    await expect(owner.invokeProductAction({ method: 'startFailedGoalWorkflowReview', args: [{ recoveryId: 'recovery-1', authorizationId: 'old' }] })).rejects.toThrow('invalid-failed-review-start');
    expect(service.preview).toHaveBeenCalledTimes(1);
    expect(service.approve).toHaveBeenCalledTimes(1);
    expect(service.start).toHaveBeenCalledTimes(1);
  });
});
