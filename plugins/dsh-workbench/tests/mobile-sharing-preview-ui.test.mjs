import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AiWorkspacePage } from '../src/client/WorkspacePages.jsx';
import { MobileSharingPreview, MobileSharingPreviewSummary } from '../src/client/MobileSharingPreview.jsx';

const snapshot = {
  schemaVersion: 1,
  asOf: '2026-11-16T04:00:00.000Z',
  asOfBasis: 'host-workspace-read',
  tasks: [
    {
      agentName: '内容 Agent', cardTitle: '内容观察', status: 'running',
      sourceTimes: { createdAt: '2026-11-16T03:00:00.000Z', queuedAt: 'PRIVATE-invalid-time' }, elapsedMilliseconds: 65_000,
      usage: { source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches', status: 'partial',
        attemptCount: 2, knownAttemptCount: 1, inputTokens: 14, outputTokens: 0,
        attempts: [{ provider: 'PRIVATE-provider' }] },
      handoffId: 'PRIVATE-handoff-id', requestId: 'PRIVATE-request-id', path: 'C:/private',
    },
    { agentName: null, cardTitle: null, status: 'unrecognized', elapsedMilliseconds: null, usage: null, id: 'PRIVATE-id' },
    { agentName: '未知来源', status: 'running', usage: { source: 'dsh-native-llm-stream', scope: 'private-internal-scope',
      status: 'complete', attemptCount: 1, knownAttemptCount: 1, inputTokens: 987, outputTokens: 654 } },
  ],
};

describe('local task status snapshot UI', () => {
  it('renders an explicit one-time local preview control without reading during render', () => {
    let calls = 0;
    const markup = renderToStaticMarkup(React.createElement(MobileSharingPreview, {
      adapter: {
        getMobileSharingPreview: async () => { calls += 1; return null; },
        getMobileDeviceManagement: async () => { calls += 1; return null; },
        revokeMobileDevice: async () => { calls += 1; return null; },
      },
    }));

    expect(calls).toBe(0);
    expect(markup.match(/<button\b/g)).toHaveLength(1);
    expect(markup).toContain('读取本机快照');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('不自动刷新');
    expect(markup).not.toContain('设备授权');
    expect(markup).not.toContain('二维码');
    expect(markup).not.toContain('开启组网');
  });

  it('shows only projected labels, fixed status, elapsed time, known token counts and coverage', () => {
    const markup = renderToStaticMarkup(React.createElement(MobileSharingPreviewSummary, {
      snapshot, coverage: { limit: 100, hasMore: true },
    }));

    for (const visible of ['本机读取时间：', '2026-11-16T04:00:00.000Z', '后续还有未展示内容', '内容 Agent', '内容观察', '运行中', '1 分钟', '部分记录（已知 1/2 次）', '输入 14 · 输出 0 · 总计未知', 'Agent 名称未知', '卡片名称未知', '未知（没有可用记录）', '未知（记录格式不受支持）']) {
      expect(markup).toContain(visible);
    }
    for (const privateValue of ['PRIVATE-handoff-id', 'PRIVATE-request-id', 'PRIVATE-id', 'PRIVATE-provider', 'private-internal-scope', 'C:/private', 'attempts', '987', '654']) {
      expect(markup).not.toContain(privateValue);
    }
    expect(markup).toMatch(/<summary [^>]*>用量与时间<\/summary>/);
    expect(markup).toContain('2026-11-16T03:00:00.000Z');
    expect(markup).not.toContain('PRIVATE-invalid-time');
    expect(markup).not.toMatch(/<details[^>]* open/);
  });

  it('keeps the settings entry visible with an older adapter and marks only this card unavailable', () => {
    const markup = renderToStaticMarkup(React.createElement(AiWorkspacePage, {
      adapter: {}, executionSettings: { maxConcurrent: 1, activeCount: 0, parkedCount: 0 },
    }));

    expect(markup).toContain('任务快照');
    expect(markup).toContain('任务调度');
    expect(markup).toContain('版本与更新');
    expect(markup).toContain('当前 Host 未提供本机预览能力');
    expect(markup).toContain('其他设置仍可使用');
  });

});
