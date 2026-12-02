import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { TaskRecoveryPanel } from '../src/client/TaskRecoveryPanel.jsx';
import { buildTaskRecoveryModel } from '../src/client/task-recovery-model.mjs';
import { compareTaskExecutionHost } from '../src/host/task-execution-host.mjs';

describe('task recovery model', () => {
  it('uses persisted Host and boot evidence only for the exact request', () => {
    const first = { requestId: 'request-1', hostInstance: '11111111-1111-1111-1111-111111111111',
      systemScope: 'a'.repeat(64), kernelBootId: '22222222-2222-2222-2222-222222222222', uptimeMs: 9_000_000, recordedAtMs: 10_000_000 };
    const second = { ...first, hostInstance: '33333333-3333-3333-3333-333333333333', recordedAtMs: first.recordedAtMs + 80_000 };
    const stored = JSON.stringify(first);
    expect(compareTaskExecutionHost(stored, first.requestId, first)).toMatchObject({ host: 'same_instance', system: 'same_live_host' });
    expect(compareTaskExecutionHost(stored, first.requestId, second)).toMatchObject({ host: 'different_instance', system: 'same_boot_id' });
    expect(compareTaskExecutionHost(stored, first.requestId, { ...second, kernelBootId: second.hostInstance }))
      .toMatchObject({ host: 'different_instance', system: 'boot_id_changed' });
    expect(compareTaskExecutionHost(stored, first.requestId, { ...second, systemScope: 'b'.repeat(64) }))
      .toMatchObject({ host: 'system_scope_changed', system: 'unknown' });
    expect(compareTaskExecutionHost(stored, 'request-2', second)).toMatchObject({ host: 'unknown', system: 'unknown' });
    expect(compareTaskExecutionHost(null, first.requestId, second)).toMatchObject({ host: 'unknown', system: 'unknown' });

    const windows = JSON.stringify({ ...first, kernelBootId: null });
    expect(compareTaskExecutionHost(windows, first.requestId, { ...second, kernelBootId: null, uptimeMs: 2_000 }))
      .toMatchObject({ host: 'different_instance', system: 'uptime_reset_observed' });
    expect(compareTaskExecutionHost(windows, first.requestId, { ...second, kernelBootId: null, uptimeMs: first.uptimeMs + 80_000 }))
      .toMatchObject({ host: 'different_instance', system: 'uptime_consistent' });
    expect(compareTaskExecutionHost(windows, first.requestId, { ...second, kernelBootId: null, uptimeMs: first.uptimeMs + 110_000 }))
      .toMatchObject({ host: 'different_instance', system: 'unknown' });
  });

  it('does not apply older request evidence to the current recovery view', () => {
    const handoff = { id: 'task', execution: { sessionId: 'session', requestId: 'request-2' } };
    const executionHost = { host: 'different_instance', system: 'boot_id_changed', recordedAt: '2026-11-19' };
    const observation = { handoffId: 'task', sessionId: 'session', requestId: 'request-1', executionHost };
    expect(buildTaskRecoveryModel({ handoff, sessionObservation: observation }).session.executionHost).toBeNull();
    expect(buildTaskRecoveryModel({ handoff, sessionObservation: { ...observation, requestId: 'request-2' } }).session.executionHost)
      .toEqual(executionHost);
  });

  it('keeps task status, session evidence, and file versions as separate layers', () => {
    const model = buildTaskRecoveryModel({
      handoff: { id: 'synthetic-handoff', execution: { status: 'interrupted', sessionId: 'synthetic-session', requestId: 'current-request', result: null } },
      checkpoint: { version: 3, runtimeSessions: [{ sessionId: 'synthetic-session', requestId: 'current-request', stage: 'terminal' }] },
      checkpointLoaded: true,
      workspaceBinding: { branch: 'codex/synthetic', baseCommit: 'a'.repeat(40), currentCommit: 'b'.repeat(40), revision: 2 },
      workspaceBindingLoaded: true,
      continuationAvailable: true,
      reviewRequests: [{ handoffId: 'synthetic-handoff', status: 'accepted' }, { handoffId: 'other-task', status: 'pending_user' }],
    });

    expect(model.task.status).toBe('已中断');
    expect(model.task.continuation).toContain('人工核对并续作入口');
    expect(model.session.runtimeStage).toBe('terminal');
    expect(model.session.evidence).toContain('不代表 DSH Session 当前在线');
    expect(model.files.versions.baseCommit).toBe('a'.repeat(40));
    expect(model.files.evidence).toContain('不是文件备份');
    expect(model.files.evidence).toContain('未提交内容也未由检查点保存');
    expect(model.resultEvidence.reviewCount).toBe(1);
    expect(model.resultEvidence.reviewStatuses).toEqual(['已接受']);
  });

  it('marks absent evidence and unsupported recovery as unverified', () => {
    const model = buildTaskRecoveryModel({
      handoff: { execution: { status: 'failed' } },
      checkpointLoaded: true,
      workspaceBindingLoaded: true,
    });

    expect(model.task.status).toBe('执行失败');
    expect(model.task.continuation).toContain('不能回滚');
    expect(model.session.evidence).toContain('没有已登记的 Session ID');
    expect(model.files.versions).toBeNull();
    expect(model.files.evidence).toContain('无法据此恢复文件');
    expect(model.resultEvidence.hasCheckpoint).toBe(false);
  });

  it('does not infer recovery from task result or checkpoint availability alone', () => {
    const model = buildTaskRecoveryModel({
      handoff: { execution: { status: 'completed', sessionId: 'synthetic-session', result: { summary: 'synthetic' } } },
      checkpoint: { version: 1, runtimeSessions: [] },
      checkpointLoaded: true,
      workspaceBinding: null,
      workspaceBindingLoaded: true,
    });

    expect(model.task.continuation).toContain('不能回滚');
    expect(model.session.evidence).toContain('没有找到');
    expect(model.files.evidence).toContain('没有已登记');
    expect(model.resultEvidence.hasResult).toBe(true);
    expect(model.resultEvidence.summary).toContain('此任务记录有已保存结果');
    expect(model.resultEvidence.hasCurrentRequestCheckpoint).toBe(false);
    expect(model.resultEvidence.evidence).toContain('不构成工作区文件备份');
  });

  it('keeps a missing task result distinct from proof that the original session has no result', () => {
    const model = buildTaskRecoveryModel({ handoff: { execution: { status: 'interrupted', sessionId: 'session' } } });
    expect(model.resultEvidence.summary).toContain('不能据此判断没有成果');
  });

  it('starts collapsed and does not read host evidence until expanded', () => {
    let reads = 0;
    const html = renderToStaticMarkup(React.createElement(TaskRecoveryPanel, {
      adapter: {
        getContextGovernance: async () => { reads += 1; return null; },
        getTaskWorkspaceBinding: async () => { reads += 1; return null; },
      },
      handoff: { id: 'synthetic-task', execution: { status: 'pending' } },
    }));

    expect(html).toContain('<details');
    expect(html).not.toContain('<details open');
    expect(html).toContain('分层恢复范围');
    expect(html).not.toContain('任务状态恢复范围');
    expect(reads).toBe(0);
  });

  it('keeps an older or unbound checkpoint as history when the session is reused', () => {
    const handoff = { id: 'synthetic-task', execution: { status: 'starting', sessionId: 'same-session', requestId: 'request-2' } };
    for (const requestId of ['request-1', undefined]) {
      const checkpoint = { version: 1, runtimeSessions: [{ sessionId: 'same-session', requestId, stage: 'terminal' }] };
      const model = buildTaskRecoveryModel({ handoff, checkpoint, checkpointLoaded: true });
      expect(model.session.runtimeStage).toBeNull();
      expect(model.session.evidence).toContain('历史检查点');
      expect(model.resultEvidence.hasCheckpoint).toBe(true);
      expect(model.resultEvidence.hasCurrentRequestCheckpoint).toBe(false);
    }
  });

  it('shows the active request stage alongside earlier checkpoints from the same session', () => {
    const handoff = { id: 'task', execution: { status: 'running', sessionId: 'session', requestId: 'second' } };
    const checkpoint = { runtimeSessions: [
      { sessionId: 'other-session', requestId: 'unrelated', stage: 'terminal' },
      { sessionId: 'session', requestId: 'first', stage: 'terminal' },
      { sessionId: 'session', requestId: 'second', stage: 'running' },
      { sessionId: 'session', stage: 'created' },
    ] };
    const model = buildTaskRecoveryModel({ handoff, checkpoint, checkpointLoaded: true });
    expect(model.session.runtimeStage).toBe('running');
    expect(model.resultEvidence.hasCurrentRequestCheckpoint).toBe(true);
    expect(model.session.historicalCheckpoints).toEqual([
      { requestId: 'first', stage: 'terminal' }, { requestId: null, stage: 'created' },
    ]);
  });

  it('wires explicit refresh and resets the panel on workspace binding revision', () => {
    const panelSource = fs.readFileSync(new URL('../src/client/TaskRecoveryPanel.jsx', import.meta.url), 'utf8');
    const workbenchSource = fs.readFileSync(new URL('../src/client/Workbench.jsx', import.meta.url), 'utf8');

    expect(panelSource).toContain('adapter.inspectTaskWorkspaceBinding(handoffId)');
    expect(workbenchSource).toContain('key={`recovery-${item.id}-${workspaceBindingVersions[item.id] ?? 0}`}');
  });
});
