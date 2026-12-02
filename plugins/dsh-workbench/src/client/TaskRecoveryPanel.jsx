import React, { useEffect, useState } from 'react';
import { buildTaskRecoveryModel } from './task-recovery-model.mjs';
import { readWithDeadline } from './workspace-read.mjs';

const hostEvidence = {
  same_instance: '原执行 Host 仍是当前实例。',
  different_instance: '当前 Host 与接手原请求的实例不同。',
  system_scope_changed: '当前宿主环境与原请求的登记环境不同。',
  unknown: '缺少与原请求对应的宿主记录。',
};
const systemEvidence = {
  same_live_host: '原 Host 仍在同一系统启动周期。',
  same_boot_id: '系统启动标识一致。',
  boot_id_changed: '系统启动标识已变化。',
  uptime_reset_observed: '系统运行时长回落，符合系统重启或运行环境恢复的情况。',
  uptime_consistent: '运行时长与同次系统启动相符，整机状态待独立核对。',
  unknown: '整机重启状态未知。',
};

export function TaskRecoveryPanel({ adapter, handoff, continuationAvailable = false,
  checkpointEnabled = true, workspaceBindingEnabled = true, reviewRequests = [], onReturnToOverview, onOpenContinuation, refreshRevision = 0 }) {
  const [opened, setOpened] = useState(false);
  const [refresh, setRefresh] = useState(null);
  const [read, setRead] = useState(null);
  const handoffId = handoff.id;
  const checkpointAvailable = checkpointEnabled && typeof adapter?.getContextGovernance === 'function';
  const bindingAvailable = workspaceBindingEnabled && typeof adapter?.getTaskWorkspaceBinding === 'function';
  const workspaceInspectionAvailable = bindingAvailable && typeof adapter?.inspectTaskWorkspaceBinding === 'function';
  const sessionInspectionAvailable = Boolean(handoff.execution?.sessionId || handoff.execution?.requestId)
    && typeof adapter?.inspectTaskRecoverySession === 'function';
  const evidenceKey = JSON.stringify([handoffId, handoff.execution?.sessionId, handoff.execution?.requestId, handoff.execution?.status, refreshRevision]);
  const manualRefresh = refresh?.evidenceKey === evidenceKey ? refresh.count : 0;
  const inspectWorkspace = workspaceInspectionAvailable && manualRefresh > 0;
  const key = JSON.stringify([evidenceKey, manualRefresh, checkpointAvailable, bindingAvailable, workspaceInspectionAvailable, sessionInspectionAvailable]);
  const current = read?.key === key && read.adapter === adapter ? read : null;
  const { checkpoint, binding, session } = current ?? {};
  const loading = opened && ((checkpointAvailable && !checkpoint) || (bindingAvailable && !binding) || (sessionInspectionAvailable && !session));

  useEffect(() => {
    if (!opened) return undefined;
    if (!manualRefresh) setRefresh(null);
    const controller = new AbortController();
    let live = true;
    const readers = {
      checkpoint: checkpointAvailable && (() => adapter.getContextGovernance(handoffId)),
      binding: bindingAvailable && (() => inspectWorkspace
        ? adapter.inspectTaskWorkspaceBinding(handoffId) : adapter.getTaskWorkspaceBinding(handoffId)),
      session: sessionInspectionAvailable && (() => adapter.inspectTaskRecoverySession(handoffId)),
    };
    for (const [name, reader] of Object.entries(readers)) {
      if (!reader) continue;
      const settle = (result) => {
        if (live) setRead(previous => ({
          ...(previous?.key === key && previous.adapter === adapter ? previous : { key, adapter }),
          [name]: result,
        }));
      };
      void readWithDeadline(reader, controller).then(
        value => settle({ status: 'fulfilled', value }),
        reason => settle({ status: 'rejected', reason }),
      );
    }
    return () => { live = false; controller.abort(); };
  }, [opened, key, adapter, handoffId, checkpointAvailable, bindingAvailable, inspectWorkspace, sessionInspectionAvailable, manualRefresh]);

  const checkpointLoaded = checkpoint?.status === 'fulfilled';
  const bindingLoaded = binding?.status === 'fulfilled';
  const bindingValue = binding?.value;
  const readFailures = [checkpoint, binding, session].filter(result => result?.status === 'rejected');
  const readTimedOut = readFailures.some(result => result.reason?.name === 'TimeoutError');
  const model = buildTaskRecoveryModel({ handoff, checkpoint: checkpoint?.value, checkpointLoaded,
    workspaceBinding: inspectWorkspace ? bindingValue?.binding : bindingValue,
    workspaceBindingLoaded: bindingLoaded, workspaceInspection: inspectWorkspace ? bindingValue : null,
    sessionObservation: session?.value,
    continuationAvailable, reviewRequests });
  const host = model.session.executionHost;

  return <details id={`task-diagnostic-recovery-${handoff.id}`} className="team-workflow-details task-recovery-panel" aria-label="分层恢复范围" onToggle={(event) => {
    const nextOpened = event.currentTarget.open;
    setOpened(nextOpened);
    if (!nextOpened) { setRead(null); setRefresh(null); }
  }}>
    <summary>分层恢复范围</summary>
    {opened && <>
      {onReturnToOverview && <button className="button" type="button" aria-label="从恢复记录回到任务概况" onClick={onReturnToOverview}>回到任务概况</button>}
      <p>任务状态、DSH 会话连接和代码文件版本是三类不同证据；本区只读展示现有凭证，不执行恢复。</p>
      {loading && <p role="status">正在读取恢复凭证…</p>}
      {readFailures.length > 0 && <p role="status">部分凭证读取{readTimedOut ? '超时' : '失败'}。相关恢复范围尚未核实，可刷新重试。</p>}
      <button className="button" type="button" disabled={loading} onClick={() => setRefresh(previous => ({ evidenceKey, count: (previous?.count ?? 0) + 1 }))}>
        {loading ? '正在读取恢复凭证…' : workspaceInspectionAvailable ? '刷新恢复凭证并核对当前工作区' : '刷新恢复凭证'}
      </button>
      <section aria-label="任务状态恢复范围">
        <h4>任务状态</h4>
        <p>当前记录：{model.task.status}。{model.task.evidence}</p>
        {model.task.pauseReason && <p>暂停原因：{model.task.pauseReason}</p>}
        <p>{model.task.continuation}</p>
        <p><b>原任务成果：</b>{model.resultEvidence.summary}</p>
        {continuationAvailable && <a className="text-link" href={`#task-continuation-${handoff.id}`} onClick={(event) => {
          if (onOpenContinuation?.()) event.preventDefault();
        }}>前往续作核对</a>}
      </section>
      <section aria-label="会话连接恢复范围">
        <h4>DSH 会话连接</h4>
        <p>Session：{model.session.sessionId ? <code>{model.session.sessionId}</code> : '未登记'}{model.session.runtimeStage ? ` · 检查点阶段 ${model.session.runtimeStage}` : ''}</p>
        <p>{model.session.evidence}</p>
        {model.session.historicalCheckpoints.length > 0 && <details>
          <summary>同一会话的历史检查点</summary>
          <ul>{model.session.historicalCheckpoints.map(({ requestId, stage }) => <li key={requestId ?? 'legacy'}>
            {requestId ? <>请求 <code style={{ overflowWrap: 'anywhere' }}>{requestId}</code></> : '未登记请求'} · 阶段 {stage || '未记录'}
          </li>)}</ul>
        </details>}
        {model.session.availability && <p>{model.session.availability} {model.session.observedAt && <small>核对时间 {new Date(model.session.observedAt).toLocaleString()}</small>}</p>}
        {host ? <p><b>执行宿主与系统启动</b> · {hostEvidence[host.host]} {systemEvidence[host.system]}
          {host.recordedAt && <small> 原请求接手时间 {new Date(host.recordedAt).toLocaleString()}</small>}</p>
          : handoff.execution?.requestId && <p>原请求的宿主与整机重启状态尚未核实。</p>}
        {!checkpointAvailable && <p>当前 Host 未提供检查点读取接口，恢复凭证未核实。</p>}
        {checkpointLoaded && !checkpoint.value && <p>没有已保存的会话检查点；仅凭任务状态不能恢复会话上下文。</p>}
      </section>
      <section aria-label="文件版本恢复范围">
        <h4>代码文件版本</h4>
        {model.files.versions && <p>登记分支 {model.files.versions.branch || '未知'} · 基线 <code>{model.files.versions.baseCommit.slice(0, 8)}</code> · 登记提交 <code>{model.files.versions.currentCommit.slice(0, 8)}</code> · 绑定版本 {model.files.versions.revision ?? '未知'}</p>}
        <p>{model.files.evidence}</p>
        {model.files.inspectionStatus && <p>{({
          verified: '当前目录、分支与登记版本一致。',
          changed: '工作区身份或提交已变化，请在代码工作区区块重新核对绑定。',
          unavailable: '当前无法核对工作区及提交。',
        })[model.files.inspectionStatus] ?? '工作区版本待核对。'}</p>}
        {model.files.workspaceClean === false && <p>工作区有未提交修改，登记的提交未覆盖这些内容。</p>}
        {model.files.submodulesExcluded && <p>本次核对没有检查子模块内容。</p>}
        {!bindingAvailable && <p>当前 Host 未提供工作区绑定读取接口，文件版本恢复凭证未核实。</p>}
      </section>
      <section aria-label="结果凭证范围">
        <h4>结果与检查点</h4>
        <p>{model.resultEvidence.evidence}</p>
        <p>任务结果：{model.resultEvidence.hasResult ? '有登记结果' : '无登记结果'} · 审阅记录：{model.resultEvidence.reviewCount} 条 · 任务检查点：{model.resultEvidence.hasCheckpoint ? '已保存' : checkpointLoaded ? '未保存' : '未核实'}</p>
        <p>当前执行请求检查点：{model.resultEvidence.hasCurrentRequestCheckpoint ? '已找到匹配记录' : checkpointLoaded ? '未找到匹配记录' : '未核实'}</p>
        {model.resultEvidence.reviewStatuses.length > 0 && <p>审阅状态：{model.resultEvidence.reviewStatuses.join('、')}</p>}
        <p>绑定文件的正文与差异仍由“成果、审阅与履历”中的用户点击核验入口读取；未检查或未提交内容不因此变成备份。</p>
      </section>
      <p className="execution-isolation-note">恢复仍须使用下方既有任务操作，并按其原有核对、授权与确认流程进行。这里不会自动续作、重连 Session、检出 Git 版本或还原文件。</p>
    </>}
  </details>;
}
