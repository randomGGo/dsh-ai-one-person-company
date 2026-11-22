import { describe, expect, it } from 'vitest';

import { projectMobileStatusSnapshot } from '../src/host/mobile-status-projection.mjs';

const AS_OF = '2026-11-16T04:00:00.000Z';

function handoff(status, overrides = {}) {
  return {
    id: 'handoff-secret-id',
    requestId: 'outer-request-secret',
    goal: 'CONFIDENTIAL task body',
    cardId: 'card-a',
    agentId: 'agent-a',
    createdAt: '2026-11-16T03:00:00.000Z',
    snapshot: {
      card: { title: '内容观察', description: 'CONFIDENTIAL card body', localPath: 'C:/private/project' },
      agent: { name: '内容 Agent', instructions: 'CONFIDENTIAL instructions', archiveGrants: [{ path: 'private/path' }] },
    },
    execution: {
      status,
      queue: { state: 'queued', requestedAt: '2026-11-16T03:10:00.000Z', pauseReason: 'CONFIDENTIAL reason' },
      sessionId: 'session-secret',
      requestId: 'execution-request-secret',
      startedAt: status === 'running' ? '2026-11-16T03:30:00.000Z' : null,
      completedAt: null,
      error: 'CONFIDENTIAL error',
      diagnostic: { code: 'CONFIDENTIAL' },
      result: { summary: 'CONFIDENTIAL result' },
      modelSelection: { apiKey: 'CONFIDENTIAL credential' },
      telemetry: {
        sessionId: 'session-secret',
        requestId: 'execution-request-secret',
        requestStartedAt: '2026-11-16T03:30:00.000Z',
        firstVisibleAt: '2026-11-16T03:30:03.000Z',
        tokenUsage: { source: 'openai-compatible-local', inputTokens: 14, outputTokens: 8, totalTokens: 22 },
      },
    },
    ...overrides,
  };
}

describe('mobile status whitelist projection', () => {
  it('projects only current native aggregate counters and coverage, never private attempt records', () => {
    const native = { version: 1, source: 'dsh-native-llm-stream', scope: 'current-execution-recorded-native-dispatches',
      status: 'partial', attemptCount: 2, knownAttemptCount: 1,
      usage: { inputTokens: 20, outputTokens: 0, cacheReadTokens: 4, reasoningTokens: 2 },
      attempts: [{ provider: 'PRIVATE-provider', model: 'PRIVATE-model', authorizationId: 'PRIVATE-auth' }] };
    const project = (nativeModelUsage, sessionId = 'session-secret') => projectMobileStatusSnapshot({ handoffs: [handoff('completed', {
      execution: { status: 'completed', sessionId, requestId: 'execution-request-secret', telemetry: {
        sessionId: 'session-secret', requestId: 'execution-request-secret', nativeModelUsage,
        tokenUsage: { source: 'openai-compatible-local', inputTokens: 999, outputTokens: 999, totalTokens: 1998 },
      } },
    })] }, { asOf: AS_OF }).tasks[0].usage;
    expect(project(native)).toEqual({ source: native.source, scope: native.scope, status: 'partial',
      attemptCount: 2, knownAttemptCount: 1, inputTokens: 20, outputTokens: 0 });
    expect(JSON.stringify(project(native))).not.toMatch(/PRIVATE|cacheRead|reasoning|attempts/);
    expect(project({ ...native, status: 'complete' })).toBeNull();
    expect(project({ ...native, status: 'unknown', usage: null })).toBeNull();
    expect(project({ ...native, version: 2 })).toBeNull();
    expect(project({ ...native, source: 'unrecognized-source' })).toBeNull();
    expect(project({ ...native, knownAttemptCount: 3 })).toBeNull();
    expect(project({ ...native, usage: { inputTokens: 20, outputTokens: 0, totalTokens: -1 } })).toBeNull();
    expect(project(native, 'other-session')).toBeNull();
  });

  it('keeps queued separate from running and returns only display status, source times, and matched single-request usage', () => {
    const source = {
      cards: [{ id: 'card-a', title: '内容观察', description: 'PRIVATE' }],
      agents: [{ id: 'agent-a', name: '内容 Agent', instructionsPath: 'C:/private/agent.md' }],
      handoffs: [handoff('queued'), handoff('running', { id: 'another-handoff', execution: {
        status: 'running', sessionId: 'session-secret', requestId: 'execution-request-secret',
        startedAt: '2026-11-16T03:30:00.000Z', completedAt: null,
        telemetry: { sessionId: 'session-secret', requestId: 'execution-request-secret', requestStartedAt: '2026-11-16T03:30:00.000Z', firstVisibleAt: null,
          tokenUsage: { source: 'openai-compatible-local', inputTokens: 14, outputTokens: 8, totalTokens: 22 } },
      } })],
    };
    const snapshot = projectMobileStatusSnapshot(source, { asOf: AS_OF });

    expect(snapshot).toMatchObject({ schemaVersion: 1, asOf: AS_OF, asOfBasis: 'host-workspace-read' });
    expect(snapshot.tasks.map((task) => task.status)).toEqual(['queued', 'running']);
    expect(snapshot.tasks[0].elapsedMilliseconds).toBeNull();
    expect(snapshot.tasks[0].usage).toEqual({ source: 'openai-compatible-local', inputTokens: 14, outputTokens: 8, totalTokens: 22 });
    expect(snapshot.tasks[1].elapsedMilliseconds).toBe(1_800_000);
    expect(snapshot.tasks[1].sourceTimes).toEqual({
      createdAt: '2026-11-16T03:00:00.000Z', queuedAt: null, startedAt: '2026-11-16T03:30:00.000Z', completedAt: null,
      requestStartedAt: '2026-11-16T03:30:00.000Z', firstVisibleAt: null,
    });
  });

  it('omits private source fields and rejects mismatched telemetry as unknown', () => {
    const source = {
      cards: [{ id: 'card-a', title: '内容观察', description: 'PRIVATE', localPath: 'C:/private' }],
      agents: [{ id: 'agent-a', name: '内容 Agent', instructions: 'PRIVATE', instructionsPath: 'C:/private' }],
      handoffs: [handoff('running', { execution: {
        status: 'running', sessionId: 'session-secret', requestId: 'request-current', startedAt: '2026-11-16T03:30:00.000Z',
        telemetry: { sessionId: 'session-old', requestId: 'request-old', requestStartedAt: '2026-11-16T03:30:00.000Z', firstVisibleAt: null,
          tokenUsage: { source: 'openai-compatible-local', inputTokens: 14, outputTokens: 8, totalTokens: 22 } },
      } })],
    };
    const snapshot = projectMobileStatusSnapshot(source, { asOf: AS_OF });
    const serialized = JSON.stringify(snapshot);

    expect(snapshot.tasks[0].usage).toBeNull();
    for (const privateValue of ['CONFIDENTIAL', 'PRIVATE', 'session-secret', 'session-old', 'request-current', 'execution-request-secret', 'outer-request-secret', 'request-old', 'C:/private', 'archiveGrants', 'modelSelection']) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(Object.keys(snapshot.tasks[0])).toEqual(['agentName', 'cardTitle', 'status', 'sourceTimes', 'elapsedMilliseconds', 'usage']);
  });

  it('does not expose a card or Agent display label that looks like a path', () => {
    const snapshot = projectMobileStatusSnapshot({
      cards: [{ id: 'card-a', title: 'C:/private/project' }],
      agents: [{ id: 'agent-a', name: 'C:\\private\\Agent' }],
      handoffs: [handoff('queued', { snapshot: { card: { title: 'D:/private/snapshot' }, agent: { name: 'E:\\private\\snapshot-agent' } } })],
    }, { asOf: AS_OF });

    expect(snapshot.tasks[0].cardTitle).toBeNull();
    expect(snapshot.tasks[0].agentName).toBeNull();
  });

  it('accepts token usage only from the validated local compatibility source and exact schema', () => {
    const usage = { source: 'openai-compatible-local', inputTokens: 14, outputTokens: 8, totalTokens: 22 };
    const project = (tokenUsage) => projectMobileStatusSnapshot({ cards: [], agents: [], handoffs: [handoff('completed', {
      execution: { status: 'completed', sessionId: 'session-secret', requestId: 'execution-request-secret',
        telemetry: { sessionId: 'session-secret', requestId: 'execution-request-secret', tokenUsage } },
    })] }, { asOf: AS_OF }).tasks[0].usage;

    expect(project(usage)).toEqual(usage);
    expect(project({ ...usage, source: 'unknown-provider' })).toBeNull();
    expect(project({ ...usage, detail: 'not in the usage contract' })).toBeNull();
  });

  it('requires caller-sourced asOf and preserves it when the same snapshot is projected again', () => {
    const source = { cards: [], agents: [], handoffs: [handoff('queued')] };
    const first = projectMobileStatusSnapshot(source, { asOf: AS_OF });
    const second = projectMobileStatusSnapshot(source, { asOf: AS_OF });

    expect(second).toEqual(first);
    expect(() => projectMobileStatusSnapshot(source)).toThrow('mobile-status-as-of-required');
    expect(() => projectMobileStatusSnapshot(source, { asOf: 'not-a-timestamp' })).toThrow('mobile-status-as-of-required');
  });

  it('maps the Host status vocabulary without treating queued work as running', () => {
    const statuses = ['pending', 'queued', 'queued_paused', 'starting', 'running', 'interrupted', 'completed', 'failed', 'cancelled', 'unexpected'];
    const snapshot = projectMobileStatusSnapshot({
      cards: [], agents: [], handoffs: statuses.map((status) => ({ execution: { status } })),
    }, { asOf: AS_OF });

    expect(snapshot.tasks.map((task) => task.status)).toEqual([...statuses.slice(0, -1), 'unknown']);
    expect(snapshot.tasks[1].status).toBe('queued');
    expect(snapshot.tasks[1].status).not.toBe('running');
  });

  it('computes elapsed time only for active or final states with a valid asOf-bounded interval', () => {
    const cases = [
      ['running', '2026-11-16T03:30:00.000Z', '2026-11-16T03:35:00.000Z', 1_800_000],
      ['starting', '2026-11-16T03:30:00.000Z', null, 1_800_000],
      ['completed', '2026-11-16T03:30:00.000Z', '2026-11-16T03:45:00.000Z', 900_000],
      ['failed', '2026-11-16T03:30:00.000Z', '2026-11-16T04:01:00.000Z', null],
      ['interrupted', '2026-11-16T03:30:00.000Z', null, null],
      ['queued', '2026-11-16T03:30:00.000Z', null, null],
      ['pending', '2026-11-16T03:30:00.000Z', null, null],
      ['queued_paused', '2026-11-16T03:30:00.000Z', null, null],
      ['unknown', '2026-11-16T03:30:00.000Z', null, null],
      ['running', '2026-11-16T04:01:00.000Z', null, null],
      ['completed', '2026-11-16T03:45:00.000Z', '2026-11-16T03:30:00.000Z', null],
    ];
    const snapshot = projectMobileStatusSnapshot({ cards: [], agents: [], handoffs: cases.map(([status, startedAt, completedAt]) => ({
      execution: { status, startedAt, completedAt },
    })) }, { asOf: AS_OF });

    expect(snapshot.tasks.map((task) => task.elapsedMilliseconds)).toEqual(cases.map((item) => item[3]));
  });
});
