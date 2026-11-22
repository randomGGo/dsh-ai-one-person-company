import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import { QueryConversationPanel } from '../src/client/Workbench.jsx';

const handoff = (turnNumber, overrides = {}) => ({ id: `turn-${turnNumber}`, goal: `问题 ${turnNumber}`,
  snapshot: { purpose: 'query', queryThread: { threadId: 'thread-one', turnNumber } },
  execution: { status: 'completed', sessionId: `session-${turnNumber}`, requestId: `request-${turnNumber}`,
    result: { summary: `回答 ${turnNumber}`, metrics: [] }, ...overrides } });

describe('query conversation panel', () => {
  it('shows the full saved turn log and same-grant follow-up only after a known completion', () => {
    const html = renderToStaticMarkup(React.createElement(QueryConversationPanel, {
      handoff: handoff(2), turns: [handoff(1), handoff(2)],
      authorization: { status: 'active', modelRequests: 1, maxModelRequests: 4 }, busy: false, onSubmit: vi.fn(),
    }));
    expect(html).toContain('同一问答线程 · 第 2 轮');
    expect(html).toContain('问题 1');
    expect(html).toContain('回答 1');
    expect(html).toContain('继续追问');
    expect(html).toContain('同一 Native 授权');
  });

  it('does not offer follow-up for an unknown result', () => {
    const latest = handoff(1, { status: 'interrupted', result: null });
    const html = renderToStaticMarkup(React.createElement(QueryConversationPanel, {
      handoff: latest, turns: [latest], authorization: { status: 'active' }, busy: false, onSubmit: vi.fn(),
    }));
    expect(html).not.toContain('加入同一线程');
    expect(html).not.toContain('建立待授权追问');
    expect(html).toContain('不会自动');
  });

  it.each([
    ['revoked', { status: 'revoked' }],
    ['expired', { status: 'expired' }],
    ['exhausted', { status: 'exhausted' }],
  ])('offers a pending same-thread question for explicit %s renewal', (_name, authorization) => {
    const latest = handoff(1);
    const html = renderToStaticMarkup(React.createElement(QueryConversationPanel, {
      handoff: latest, turns: [latest], authorization, busy: false, onSubmit: vi.fn(),
    }));
    expect(html).toContain('建立待授权追问');
    expect(html).toContain('明确核对并签发新的额度与期限');
  });
});
