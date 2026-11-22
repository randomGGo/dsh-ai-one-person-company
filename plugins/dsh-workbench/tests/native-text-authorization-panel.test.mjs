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

  it('lets Owner revoke active and exhausted grants but not expired or revoked grants', () => {
    expect(render('active')).toContain('撤回授权');
    expect(render('exhausted')).toContain('撤回授权');
    expect(render('expired')).not.toContain('撤回授权');
    expect(render('revoked')).not.toContain('撤回授权');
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
    expect(answer).toContain('直接回答必须使用本次任务的 Native 授权');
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
    expect(continuation).toContain('为本次续作明确签发 Native 文本授权');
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
    expect(html).not.toContain('查看冻结授权摘要');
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
    expect(html).toContain('查看冻结授权摘要');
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
