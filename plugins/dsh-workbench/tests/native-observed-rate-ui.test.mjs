import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskTelemetryPanel } from '../src/client/TaskTelemetryPanel.jsx';
import { MobileSharingPreviewSummary } from '../src/client/MobileSharingPreview.jsx';

function nativeUsage({ status = 'partial', attemptCount = 2, knownAttemptCount = 1,
  inputTokens = 12, outputTokens = 7, totalTokens, outputRate } = {}) {
  return {
    source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches',
    status, attemptCount, knownAttemptCount, inputTokens, outputTokens,
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(outputRate === undefined ? {} : { outputRate }),
  };
}

const partialRate = {
  basis: 'dispatch-to-finish-observed', status: 'partial', attemptCount: 2,
  timedAttemptCount: 1, outputTokens: 7, observedMilliseconds: 2000,
  tokensPerSecond: 999999, provider: 'PRIVATE-provider',
};

function renderPanel(usage, tokenUsage = null) {
  return renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: { execution: {
    status: 'completed', telemetry: { nativeModelUsage: usage, tokenUsage },
  } } }));
}

describe('native observed output rate UI', () => {
  it('renders the shared validated rate in task details and the local snapshot while retaining legacy counters', () => {
    const completeZero = {
      version: 1, source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches',
      status: 'complete', attemptCount: 1, knownAttemptCount: 1,
      usage: { inputTokens: 4, outputTokens: 0, totalTokens: 4 },
      outputRate: { basis: 'dispatch-to-finish-observed', status: 'complete', attemptCount: 1,
        timedAttemptCount: 1, outputTokens: 0, observedMilliseconds: 1000, tokensPerSecond: 700 },
    };
    const panel = renderPanel(completeZero);
    expect(panel).toContain('观测平均输出速率</dt><dd>0 token/s（已计时 1/1 次已记录请求；含响应等待与消费延迟）');
    expect(panel).toContain('纯生成速度</dt><dd>未测');
    expect(panel).toContain('首次可见按Session reader首次读到非空回复记录，不等于首token时间');

    const snapshot = { tasks: [
      { agentName: 'partial', usage: { ...nativeUsage({ totalTokens: undefined }), outputRate: partialRate } },
      { agentName: 'zero', usage: { source: completeZero.source, scope: completeZero.scope,
        status: completeZero.status, attemptCount: 1, knownAttemptCount: 1,
        inputTokens: 4, outputTokens: 0, outputRate: completeZero.outputRate } },
      { agentName: 'missing', usage: nativeUsage() },
      { agentName: 'malformed', usage: nativeUsage({ outputRate: { ...partialRate, observedMilliseconds: 0 } }) },
      { agentName: 'legacy', usage: { source: 'openai-compatible-local', inputTokens: 12, outputTokens: 7, totalTokens: 19 } },
    ] };
    const snapshotMarkup = renderToStaticMarkup(createElement(MobileSharingPreviewSummary, {
      snapshot, coverage: { limit: 100, hasMore: false },
    }));
    expect(snapshotMarkup).toContain('3.5 token/s（部分计时 1/2 次已记录请求；含响应等待与消费延迟）');
    expect(snapshotMarkup).toContain('0 token/s（已计时 1/1 次已记录请求；含响应等待与消费延迟）');
    expect(snapshotMarkup.match(/未知（无有效计时记录）/g)).toHaveLength(3);
    expect(snapshotMarkup).toContain('本机记录');
    expect(snapshotMarkup).toContain('输入 12 · 输出 7 · 总计 19');
    expect(snapshotMarkup).not.toContain('999999');
    expect(snapshotMarkup).not.toContain('PRIVATE-provider');
  });
});
