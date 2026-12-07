import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskTelemetryPanel, TaskTokenUsage } from '../src/client/TaskTelemetryPanel.jsx';

function render(nativeModelUsage, tokenUsage = null) {
  return renderToStaticMarkup(createElement(TaskTelemetryPanel, { handoff: { execution: {
    status: 'completed', telemetry: { nativeModelUsage, tokenUsage },
  } } }));
}

const native = {
  version: 1, source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches',
  status: 'complete', attemptCount: 2, knownAttemptCount: 2,
  usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
};

describe('native usage in the folded task telemetry panel', () => {
  it('shows recorded request counters and limits their meaning without inventing speed', () => {
    const html = render(native);
    expect(html).toContain('120');
    expect(html).toContain('150');
    expect(html).toContain('2/2 有有效回执');
    expect(html).toContain('已记录请求均有回执');
    expect(html).toContain('供应方内部重试与完整计费量未核定');
    expect(html).toContain('纯生成速度</dt><dd>未测');
    expect(html).toContain('观测平均输出速率</dt><dd>未知');
    expect(html).not.toMatch(/<details[^>]* open/);
  });

  it('labels partial counters as known receipts and leaves a missing total unknown', () => {
    const html = render({ ...native, status: 'partial', knownAttemptCount: 1,
      usage: { inputTokens: 120, outputTokens: 0 } });
    expect(html).toContain('1/2 有有效回执');
    expect(html).toContain('已知回执小计未缓存输入 token');
    expect(html).toContain('已知回执小计输出 token</dt><dd>0');
    expect(html).toContain('总 token</dt><dd>未提供');
    expect(html).not.toContain('已记录请求均有回执');
  });

  it('includes cached input in both the visible summary and expanded details', () => {
    const nativeModelUsage = { ...native, status: 'partial', attemptCount: 7, knownAttemptCount: 6,
      usage: { inputTokens: 12_343, outputTokens: 3_910, totalTokens: 109_309, cacheReadTokens: 93_056 } };
    const html = renderToStaticMarkup(createElement(TaskTokenUsage, { handoff: {
      execution: { telemetry: { nativeModelUsage } },
    } }));
    expect(html).toContain('输入 105,399（含缓存 93,056） · 输出 3,910 · 总计 109,309');
    expect(html).toContain('6/7 次有回执');
    expect(render(nativeModelUsage)).toContain('输入 token</dt><dd>105,399（含缓存 93,056）');
  });

  it('keeps known uncached input when an exact full input cannot be reconciled', () => {
    const html = render({ ...native, usage: {
      inputTokens: 120, outputTokens: 30, totalTokens: 155, cacheReadTokens: 10, cacheWriteTokens: 2,
    } });
    expect(html).toContain('未缓存输入 token</dt><dd>120');
    expect(html).toContain('缓存读取 token</dt><dd>10');
    expect(html).toContain('缓存写入 token</dt><dd>2');
  });

  it('keeps unknown native receipts unknown instead of displaying an old local count', () => {
    const html = render({ ...native, status: 'unknown', knownAttemptCount: 0, usage: null },
      { source: 'openai-compatible-local', inputTokens: 987, outputTokens: 987, totalTokens: 1974 });
    expect(html).toContain('用量未知');
    expect(html).not.toContain('987');
    expect(html).not.toContain('1974');
    expect(html).toContain('输入 token</dt><dd>未提供');
    const stale = render({ ...native, status: 'unknown' });
    expect(stale).toContain('用量未知');
    expect(stale).not.toContain('150');
    expect(stale).toContain('输入 token</dt><dd>未提供');
    const unsupported = render({ ...native, version: 2 }, { inputTokens: 987, outputTokens: 987, totalTokens: 1974 });
    expect(unsupported).not.toContain('987');
    expect(unsupported).toContain('输入 token</dt><dd>未提供');
  });

  it('retains local counters and refuses malformed or overflowing native numbers', () => {
    const local = render(null, { inputTokens: 12, outputTokens: 7, totalTokens: 19 });
    expect(local).toContain('12');
    expect(local).toContain('本地兼容接口');
    const invalid = render({ ...native, usage: { inputTokens: '12', outputTokens: -1, totalTokens: Number.MAX_SAFE_INTEGER + 1 } });
    expect(invalid.match(/<dd>未提供<\/dd>/g)).toHaveLength(3);
  });
});
