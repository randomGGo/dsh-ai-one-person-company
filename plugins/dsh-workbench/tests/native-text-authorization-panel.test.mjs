import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { NativeTextAuthorizationPanel, nativeTextAuthorizationErrorMessage } from '../src/client/WorkspacePages.jsx';

describe('Native text authorization panel', () => {
  const render = (status) => renderToStaticMarkup(createElement(NativeTextAuthorizationPanel, {
    adapter: { getNativeTextAuthorization: async () => null },
    handoff: { id: 'synthetic-handoff', execution: { status: 'running' }, snapshot: {} },
    authorization: { authorizationId: 'synthetic-auth', status, provider: 'synthetic', model: 'synthetic-model',
      modelRequests: 1, maxModelRequests: 1, expiresAt: Date.now() + 60_000, allowArchiveExcerpts: true },
    formatDate: () => 'synthetic date',
  }));

  it('waits for Host readback before offering revocation even with a cached grant', () => {
    for (const status of ['active', 'exhausted', 'expired', 'revoked']) {
      const markup = render(status);
      expect(markup).toContain('正在读取授权状态');
      expect(markup).not.toContain('撤回授权');
    }
  });

  it('offers an explicit answer CTA only for a pending direct query, not for its interrupted continuation', () => {
    const authorization = { authorizationId: 'query-auth', status: 'active', provider: 'synthetic', model: 'synthetic-model',
      modelRequests: 0, maxModelRequests: 2, expiresAt: Date.now() + 60_000, allowArchiveExcerpts: false };
    const queryHandoff = { id: 'query-handoff', goal: '合成问题', cardId: 'card-one', agentId: 'agent-one',
      execution: { status: 'pending' }, snapshot: { purpose: 'query', goal: '合成问题', card: { title: '合成卡片',
        projectName: '合成项目', description: '冻结说明', metrics: [] } } };
    const answer = renderToStaticMarkup(createElement(NativeTextAuthorizationPanel, {
      adapter: { getNativeTextAuthorization: async () => authorization }, handoff: queryHandoff, authorization,
      formatDate: () => 'synthetic date', onIssuedAndAnswer() {},
    }));
    expect(answer).toContain('使用此授权回答');
    expect(answer).toContain('回答需要本次问答授权');
    const summary = renderToStaticMarkup(createElement(NativeTextAuthorizationPanel, {
      adapter: { getNativeTextAuthorization: async () => authorization }, handoff: queryHandoff,
      authorization: { ...authorization, provider: undefined, model: undefined },
      formatDate: () => 'synthetic date', onIssuedAndAnswer() {}, canIssueAndAnswer: true,
    }));
    expect(summary).toContain('冻结模型路由尚未读取');
    expect(summary).toMatch(/<button[^>]*disabled=""[^>]*>使用此授权回答/);
    const continuation = renderToStaticMarkup(createElement(NativeTextAuthorizationPanel, {
      adapter: { getNativeTextAuthorization: async () => authorization }, handoff: { ...queryHandoff,
        execution: { status: 'interrupted', result: null } }, authorization, continuation: true,
      formatDate: () => 'synthetic date', onIssuedAndAnswer() {},
    }));
    expect(continuation).toContain('查看续作授权范围');
    expect(continuation).toContain('保存授权后，仍需批准并点「开始续作」');
    expect(continuation).not.toContain('使用此授权回答');
    expect(continuation).not.toContain('明确授权并回答');
  });

  it('uses the existing thread grant on a pending follow-up without offering another authorization preview', () => {
    const authorization = { authorizationId: 'thread-auth', status: 'active', provider: 'synthetic', model: 'synthetic-model',
      modelRequests: 1, maxModelRequests: 4, expiresAt: Date.now() + 60_000, allowArchiveExcerpts: false };
    const followup = { id: 'query-turn-2', goal: '追问', cardId: null, agentId: 'global-agent', execution: { status: 'pending' },
      snapshot: { purpose: 'query', queryThread: { threadId: 'thread-one', turnNumber: 2 }, card: null } };
    const html = renderToStaticMarkup(createElement(NativeTextAuthorizationPanel, {
      adapter: { getNativeTextAuthorization: async () => authorization }, handoff: followup, authorization,
      formatDate: () => 'synthetic date', onIssuedAndAnswer() {},
    }));
    expect(html).toContain('使用此授权回答');
    expect(html).not.toContain('查看本次授权范围');
    expect(html).not.toContain('明确授权并回答');
  });

  it('offers a new explicit preview only after the same-thread grant is inactive', () => {
    const followup = { id: 'query-turn-3', goal: '再问一轮', cardId: null, agentId: 'global-agent', execution: { status: 'pending' },
      snapshot: { purpose: 'query', queryThread: { threadId: 'thread-one', turnNumber: 3 }, card: null } };
    const html = renderToStaticMarkup(createElement(NativeTextAuthorizationPanel, {
      adapter: { getNativeTextAuthorization: async () => null }, handoff: followup,
      authorization: { authorizationId: 'old-thread-auth', status: 'exhausted', provider: 'synthetic', model: 'synthetic-model',
        modelRequests: 2, maxModelRequests: 2, expiresAt: Date.now() - 1, allowArchiveExcerpts: false },
      formatDate: () => 'synthetic date', onIssuedAndAnswer() {},
    }));
    expect(html).toContain('查看本次授权范围');
    expect(html).toContain('建立新的额度与有效期');
    expect(html).not.toContain('明确授权并回答');
  });

  it('shows actionable Chinese errors for stale or missing target scope and an active grant', () => {
    expect(nativeTextAuthorizationErrorMessage('target-attribution-scope-stale')).toContain('重新查看冻结摘要');
    expect(nativeTextAuthorizationErrorMessage('goal-target-attribution-scope-required')).toContain('撤回旧授权');
    expect(nativeTextAuthorizationErrorMessage('native-text-authorization-already-active')).toContain('先撤回');
    expect(nativeTextAuthorizationErrorMessage(new Error('synthetic-unmapped-error'))).toBe('操作失败：synthetic-unmapped-error');
  });
});
