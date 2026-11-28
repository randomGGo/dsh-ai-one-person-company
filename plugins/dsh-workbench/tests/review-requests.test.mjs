import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { DailyReport, HandoffReviewPanel } from '../src/client/WorkspacePages.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { digestReviewResult } from '../src/host/review-verification.mjs';

const dateLabel = (value) => value == null ? '未知' : String(value);

describe('workbench review request UI and preview contract', () => {
  it('shows bounded request-pool channel aggregates without inventing channel names', () => {
    const markup = renderToStaticMarkup(React.createElement(DailyReport, {
      cards: [], handoffs: [], reviewRequests: [], busy: false, onViewHandoff() {},
      executionStatus: (status) => status, formatDate: dateLabel,
      runtimeDiagnostics: { modelRequests: { active: 1, queued: 2, limit: 1, coverage: 'managed-agent-llm-stream', observationWindowLimit: 100,
        modelRoutes: [{ provider: 'verified-provider', model: 'frozen-model', count: 3,
          outcomes: { completed: 1, rejected: 0, cancelled: 1, failed: 1 }, queued: 2, active: 1,
          queueWaitMs: { average: 12.4, max: 20 }, streamSlotHeldMs: { average: 42, max: 55 } }],
        unattributed: { count: 2, queued: 0, active: 0 } }, lastQueueWaitMs: 20, lastStreamSlotHeldMs: 55 },
    }));
    expect(markup).toContain('统计最近 100 次请求的已记录时长');
    expect(markup).toContain('verified-provider/frozen-model');
    expect(markup).toContain('完成 1、拒绝 0、取消 1、失败 1');
    expect(markup).toContain('平均 / 最长等待 12 / 20 毫秒');
    expect(markup).toContain('未能识别渠道的请求 2 次');
    expect(markup).toContain('模型生成耗时和费用另计');
  });

  it('creates one ordinary request bound to the completed result and never simulates reviewer acceptance', async () => {
    const adapter = createFixtureAdapter();
    const workspace = await adapter.getWorkspace();
    expect(workspace.reviewRequests).toEqual([]);
    const handoff = workspace.handoffs.find((item) => item.id === 'fixture-handoff-completed');
    const expectedResultDigest = digestReviewResult(handoff.id, handoff.execution.sessionId, handoff.execution.result);
    const input = { handoffId: handoff.id, risk: 'ordinary', rationale: '核对已有授权内的指标结果', authorizationRef: 'AUTH-TEST-1',
      expectedResultDigest };
    const request = await adapter.createReviewRequest(input);
    expect(request).toMatchObject({
      handoffId: handoff.id, sessionId: handoff.execution.sessionId, risk: 'ordinary', authorizationRef: input.authorizationRef, status: 'pending_review',
    });
    expect(request.resultDigest).toBe(expectedResultDigest);
    expect(await adapter.createReviewRequest(input)).toEqual(request);
    await expect(adapter.createReviewRequest({ ...input, authorizationRef: '' })).rejects.toThrow('review-authorization-required');
    await expect(adapter.decideReviewRequest({ id: request.id, decision: 'accept', reason: '不应接受普通复核' })).rejects.toThrow('review-independent-review-required');
    await expect(adapter.submitIndependentReview({ id: request.id, reviewerId: 'forged-name', decision: 'accept', evidence: 'fake', signature: 'fake' })).rejects.toThrow('预览不执行签名验真');
    expect((await adapter.getWorkspace()).reviewRequests[0].status).toBe('pending_review');
    const upgraded = await adapter.createReviewRequest({ handoffId: handoff.id, risk: 'important', rationale: '发现风险需用户判断', authorizationRef: request.authorizationRef, escalateRequestId: request.id });
    expect(upgraded).toMatchObject({ id: request.id, sessionId: request.sessionId, resultDigest: request.resultDigest, status: 'pending_user', originalRisk: 'ordinary', originalRationale: request.rationale, escalationReason: '发现风险需用户判断' });
    expect(await adapter.createReviewRequest({ handoffId: handoff.id, risk: 'important', rationale: '发现风险需用户判断', authorizationRef: request.authorizationRef, escalateRequestId: request.id })).toEqual(upgraded);
  });

  it('routes non-ordinary risk to a user decision record without executing or changing the handoff', async () => {
    const adapter = createFixtureAdapter();
    const workspace = await adapter.getWorkspace();
    const handoff = workspace.handoffs.find((item) => item.id === 'fixture-handoff-completed-user-review');
    const request = await adapter.createReviewRequest({ handoffId: handoff.id, risk: 'irreversible', rationale: '需用户决定是否接受该结果', authorizationRef: null });
    expect(request.status).toBe('pending_user');
    await expect(adapter.decideReviewRequest({ id: request.id, decision: 'accept', reason: '接受验收记录', decidedBy: '任意名称' })).rejects.toThrow('invalid-review-decision');
    const decided = await adapter.decideReviewRequest({ id: request.id, decision: 'accept', reason: '接受验收记录' });
    expect(decided).toMatchObject({ status: 'accepted', decidedBy: 'owner', reason: '接受验收记录' });
    expect((await adapter.getWorkspace()).handoffs.find((item) => item.id === handoff.id).execution).toEqual(handoff.execution);
  });

  it('shows the collapsed decision count and only offers user decisions for pending_user', async () => {
    const adapter = createFixtureAdapter();
    const workspace = await adapter.getWorkspace();
    const pendingReview = await adapter.createReviewRequest({ handoffId: 'fixture-handoff-completed', risk: 'ordinary', rationale: '普通复核', authorizationRef: 'AUTH-1' });
    const pendingUser = await adapter.createReviewRequest({ handoffId: 'fixture-handoff-completed-user-review', risk: 'important', rationale: '需要用户验收', authorizationRef: null });
    const handoff = workspace.handoffs.find((item) => item.id === 'fixture-handoff-completed');
    const panelProps = { handoff, reviewRequests: [pendingReview], busy: false, preview: true, formatDate: dateLabel, onCreate() {}, onDecide() {}, onDraftDirtyChange() {} };
    const awaitingResult = { ...handoff, execution: { status: 'pending' } };
    const emptyMarkup = renderToStaticMarkup(React.createElement(HandoffReviewPanel, {
      ...panelProps, handoff: awaitingResult, reviewRequests: [],
    }));
    expect(emptyMarkup).toBe('');
    const historicalMarkup = renderToStaticMarkup(React.createElement(HandoffReviewPanel, {
      ...panelProps, handoff: awaitingResult,
    }));
    expect(historicalMarkup).toContain('历史状态：');
    expect(historicalMarkup).not.toMatch(/提交独立复核|登记待决定事项/);
    const reviewMarkup = renderToStaticMarkup(React.createElement(HandoffReviewPanel, panelProps));
    expect(reviewMarkup).toContain('待独立复核');
    expect(reviewMarkup).toContain('复制绑定字段');
    expect(reviewMarkup).toContain('提交并由 Host 验签');
    expect(reviewMarkup).toContain('合成预览不会验签或登记独立通过');
    expect(reviewMarkup).toContain('转交用户决定');
    expect(reviewMarkup).toContain('升级原因');
    expect(reviewMarkup).toContain('原授权引用仅作历史记录');
    expect(reviewMarkup).not.toContain('记录验收通过');
    expect(reviewMarkup).not.toContain('已通过独立复核');
    const staleMarkup = renderToStaticMarkup(React.createElement(HandoffReviewPanel, {
      ...panelProps, reviewRequests: [{ ...pendingReview, sessionId: 'old-session' }],
    }));
    expect(staleMarkup).toContain('关联成果已变化');
    expect(staleMarkup).not.toContain('提交并由 Host 验签');
    expect(staleMarkup).not.toMatch(/提交独立复核|登记待决定事项/);

    const userHandoff = workspace.handoffs.find((item) => item.id === pendingUser.handoffId);
    const userMarkup = renderToStaticMarkup(React.createElement(HandoffReviewPanel, { ...panelProps, handoff: userHandoff, reviewRequests: [pendingUser] }));
    expect(userMarkup).toContain('待用户决策');
    expect(userMarkup).toContain('记录验收通过');
    expect(userMarkup).toContain('记录验收未通过');

    const pageMarkup = renderToStaticMarkup(React.createElement(DailyReport, {
      cards: workspace.cards, handoffs: workspace.handoffs, reviewRequests: [pendingReview, pendingUser], busy: false,
      onViewHandoff() {}, executionStatus: (status) => status, formatDate: dateLabel,
    }));
    expect(pageMarkup.match(/<summary>(.*?)<\/summary>/s)?.[1]).toContain('待决策 1');
    expect(pageMarkup).not.toContain('daily-review-queues');
    expect(pageMarkup).not.toContain('待独立复核');
  });
});
