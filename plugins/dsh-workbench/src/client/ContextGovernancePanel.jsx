import React, { useEffect, useRef, useState } from 'react';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../shared/default-organization.mjs';
import { formatLocalDateTime as formatDate } from '../shared/local-dates.mjs';
import { runtimeCheckpointForRequest } from '../shared/runtime-checkpoint.mjs';
import { messageOf } from './actions.mjs';

function contextGovernanceReasonLabel(reason) {
  const labels = {
    'archive-maintenance-not-integrated': '当前环境无法核对档案更新。请先保存工作进展，待档案维护可用后重新核对。',
    'archive-maintenance-pending': '此任务的档案更新尚未核对。请在档案维护中处理后，再回到这里核对。',
    'archive-source-mismatch': '档案维护记录对应的任务不一致。请核对任务与维护记录后重试。',
    'checkpoint-missing': '还没有已保存的检查点，请先填写并保存。',
    'checkpoint-incomplete': '检查点缺少阶段、进展或下一步信息，请补齐后重试。',
    'checkpoint-changed': '其他操作已更新进展。请重新读取进展，再核对接续资料。',
    'handoff-changed': '任务状态已变化，请重新核对接续资料。',
    'context-governance-version-conflict': '其他操作已更新进展。请读取最新版本。如有输入，读取后仍会保留。',
    'context-governance-handoff-changed': '核对时任务状态发生了变化，请再核对一次。',
    'session-governance-event-pending': '还有会话记录待处理。请在「历史会话授权」中核对相关记录后再试。',
    'session-governance-event-blocked': '有一条会话记录的核对受阻。请展开「历史会话授权」查看相关记录。',
    'session-history-grant-revoke-unconfirmed': '最新授权记录未确认撤回，请核对授权状态后再试。',
  };
  return labels[reason] ?? (String(reason).startsWith('archive-') ? '档案维护状态尚未满足接续条件，请检查档案维护记录后重试。' : '操作未完成，请检查当前状态后重试。');
}

export function ContextGovernancePanel({ adapter, handoff, handoffs, overviewAvailable, onOpenArchiveMaintenance, onReturnToContinuation }) {
  const [opened, setOpened] = useState(false);
  const [editing, setEditing] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [checkpoint, setCheckpoint] = useState(null);
  const [stage, setStage] = useState('');
  const [progress, setProgress] = useState('');
  const [blockers, setBlockers] = useState('');
  const [nextStep, setNextStep] = useState('');
  const [noContentChange, setNoContentChange] = useState(false);
  const [packet, setPacket] = useState(null);
  const [error, setError] = useState('');
  const [operation, setOperation] = useState('loading');
  const [governanceEvents, setGovernanceEvents] = useState([]);
  const [historyError, setHistoryError] = useState('');
  const [archiveOpenFailed, setArchiveOpenFailed] = useState(false);
  const [historyGrants, setHistoryGrants] = useState({});
  const [archiveTasks, setArchiveTasks] = useState({});
  const operationRef = useRef('loading');
  const keepDraftRef = useRef(false);
  const saveFeedbackRef = useRef(null);
  const focusSavedProgress = useRef(false);
  const editorRef = useRef(null);
  const executionRevision = useRef(0);
  const busy = operation !== '';
  const needsLatest = error === 'context-governance-version-conflict' || packet?.blockedReason === 'checkpoint-changed';
  const showEditor = editing || !checkpoint;
  const canOpenArchiveMaintenance = onOpenArchiveMaintenance && packet?.blockedReason?.startsWith('archive-')
    && packet.blockedReason !== 'archive-maintenance-not-integrated';
  const execution = handoff.execution;
  const runtimeSession = runtimeCheckpointForRequest(checkpoint, handoff.execution);
  const runtimeStageLabel = ({ created: '已创建', prompted: '已提交提示', running: '运行中', terminal: '已结束' })[runtimeSession?.stage] ?? runtimeSession?.stage;
  const restoreCheckpointDraft = (saved) => {
    setStage(saved?.stage ?? ''); setProgress(saved?.progress ?? '');
    setBlockers((saved?.blockers ?? []).join('\n')); setNextStep(saved?.nextStep ?? '');
    setNoContentChange(saved?.archiveDisposition === 'no-content-change');
  };
  useEffect(() => {
    if (!opened) return;
    let mounted = true;
    operationRef.current = 'loading'; setOperation('loading'); setError('');
    setPacket(null);
    adapter.getContextGovernance(handoff.id).then((saved) => {
      if (!mounted) return;
      setCheckpoint(saved ?? null);
      setReadFailed(false);
      if (keepDraftRef.current) setEditing(true);
      else restoreCheckpointDraft(saved);
      keepDraftRef.current = false;
    }).catch((reason) => {
      if (mounted) { setReadFailed(true); setError(messageOf(reason)); }
    })
      .finally(() => { if (mounted) { operationRef.current = ''; setOperation(''); } });
    return () => { mounted = false; };
  }, [adapter, handoff.id, opened, readAttempt]);
  useEffect(() => {
    if (!opened) return;
    let mounted = true;
    setGovernanceEvents([]); setHistoryGrants({}); setArchiveTasks({});
    setHistoryError('');
    const useOverview = overviewAvailable && typeof adapter.getSessionGovernanceOverview === 'function';
    const history = useOverview
      ? adapter.getSessionGovernanceOverview(handoff.id)
      : adapter.getSessionGovernanceEvents?.(handoff.id).then(async (saved) => {
        const events = saved ?? [];
        if (!mounted) return null;
        const entries = await Promise.all(events.map(async ({ eventId }) => [eventId, await adapter.listSessionHistoryReadGrants(eventId)]));
        return { events, grantsByEvent: Object.fromEntries(entries) };
      });
    history?.then((summary) => {
      if (!mounted || !summary) return;
      setGovernanceEvents(summary.events); setHistoryGrants(summary.grantsByEvent);
    }).catch((reason) => { if (mounted) setHistoryError(messageOf(reason)); });
    return () => { mounted = false; };
  }, [adapter, handoff.id, opened, overviewAvailable]);
  useEffect(() => {
    executionRevision.current += 1;
    setPacket(null);
  }, [execution?.sessionId, execution?.requestId, execution?.status, execution?.result]);
  useEffect(() => {
    if (editing) editorRef.current?.focus();
  }, [editing]);
  useEffect(() => {
    if (focusSavedProgress.current && saveFeedbackRef.current) {
      focusSavedProgress.current = false;
      saveFeedbackRef.current.focus();
    }
  }, [checkpoint, editing]);
  const availableArchiveTasks = (handoffs ?? []).filter((item) => item.agentId === DEFAULT_ARCHIVE_AGENT_ID
    && item.execution?.status === 'running' && (item.snapshot?.card?.projectName ?? null) === (handoff.snapshot?.card?.projectName ?? null));
  const issueHistoryGrant = (eventId) => runOperation(`grant:${eventId}`, async () => {
    const archiveTaskId = archiveTasks[eventId];
    const grant = await adapter.issueSessionHistoryReadGrant({ eventId, archiveTaskId });
    setHistoryGrants((current) => ({ ...current, [eventId]: [grant, ...(current[eventId] ?? [])] }));
  });
  const revokeHistoryGrant = (eventId, grantId) => runOperation(`revoke:${grantId}`, async () => {
    const receipt = await adapter.revokeSessionHistoryReadGrant({ grantId });
    if (receipt?.revoked !== true) {
      const grants = await adapter.listSessionHistoryReadGrants(eventId);
      setHistoryGrants((current) => ({ ...current, [eventId]: grants }));
      if (!grants.some((grant) => grant.grantId === grantId && grant.revokedAt)) throw new Error('session-history-grant-revoke-unconfirmed');
      return;
    }
    setHistoryGrants((current) => ({ ...current, [eventId]: (current[eventId] ?? []).map((item) => item.grantId === grantId ? { ...item, revokedAt: new Date().toISOString() } : item) }));
  });
  const runOperation = async (name, work) => {
    if (operationRef.current) return;
    operationRef.current = name; setOperation(name); setError('');
    try { await work(); }
    catch (reason) { setError(messageOf(reason)); }
    finally { operationRef.current = ''; setOperation(''); }
  };
  const save = (checkContinuation) => runOperation(checkContinuation ? 'saving-and-checking' : 'saving', async () => {
    setPacket(null);
    const saved = await adapter.saveContextCheckpoint({ handoffId: handoff.id, expectedVersion: checkpoint?.version ?? 0,
      stage, progress, blockers: blockers.split(/\r?\n/).map((item) => item.trim()).filter(Boolean), nextStep,
      archiveDisposition: noContentChange ? 'no-content-change' : 'required' });
    const returnAfterSaving = checkContinuation && editorRef.current?.getClientRects().length > 0;
    focusSavedProgress.current = !returnAfterSaving;
    setCheckpoint(saved);
    setEditing(false);
    if (returnAfterSaving) onReturnToContinuation();
  });
  const verify = () => runOperation('verifying', async () => {
    setPacket(null);
    setArchiveOpenFailed(false);
    const revision = executionRevision.current;
    const prepared = await adapter.prepareContextRotation({ handoffId: handoff.id, expectedVersion: checkpoint.version });
    const checked = prepared.status === 'ready'
      ? await adapter.readContextResumePacket({ handoffId: handoff.id, packetVersion: prepared.packetVersion, expectedStateVersion: prepared.checkpointVersion })
      : prepared;
    if (revision !== executionRevision.current) throw new Error('context-governance-handoff-changed');
    setPacket(checked);
  });
  return <details id={`task-diagnostic-progress-${handoff.id}`} className="team-workflow-details context-governance-panel" onToggle={(event) => {
    if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true);
  }}>
    <summary>进展与会话接续</summary>
    {operation === 'loading' && <p role="status">正在读取已保存的进展…</p>}
    {!readFailed && checkpoint && <>
      <p ref={saveFeedbackRef} tabIndex={-1}>已保存进展 · 第 {checkpoint.version} 版{checkpoint.updatedAt ? ` · ${formatDate(checkpoint.updatedAt)}` : ''}</p>
      <p><strong>当前阶段</strong> {checkpoint.stage?.trim() || '待补充'}</p>
      <p><strong>已完成进展</strong> {checkpoint.progress?.trim() || '待补充'}</p>
      {checkpoint.blockers?.length > 0 && <p><strong>阻塞事项</strong> {checkpoint.blockers.join('、')}</p>}
      <p><strong>下一步</strong> {checkpoint.nextStep?.trim() || '待补充'}</p>
      {runtimeSession && <p>执行记录：{runtimeStageLabel}{runtimeSession.progress && `，${runtimeSession.progress}`}</p>}
    </>}
    {showEditor && (editing || operation !== 'loading' && !readFailed) && <div className="context-progress-editor" role="group" aria-label="记录进展">
      <label>当前阶段<input ref={editorRef} value={stage} onChange={(event) => setStage(event.target.value)} maxLength={200} disabled={busy} /></label>
      <label>已完成进展<textarea value={progress} onChange={(event) => setProgress(event.target.value)} maxLength={4000} disabled={busy} /></label>
      <label>下一步<textarea value={nextStep} onChange={(event) => setNextStep(event.target.value)} maxLength={1000} disabled={busy} /></label>
      <label>阻塞事项（选填，每行一项）<textarea value={blockers} onChange={(event) => setBlockers(event.target.value)} maxLength={4000} disabled={busy} /></label>
      <label className="context-governance-confirm"><input type="checkbox" checked={noContentChange} onChange={(event) => setNoContentChange(event.target.checked)} disabled={busy} />我已确认这次进展无需更新协作档案</label>
      <div className="button-row">
        {onReturnToContinuation && <button className="button button-primary" type="button"
          onClick={() => save(true)} disabled={busy || readFailed || needsLatest}>
          {operation === 'saving-and-checking' ? '正在保存…' : '保存进展并检查续作条件'}
        </button>}
        <button className={onReturnToContinuation ? 'button' : 'button button-primary'} type="button"
          onClick={() => save(false)} disabled={busy || readFailed || needsLatest}>{operation === 'saving' ? '正在保存…' : '保存进展'}</button>
        {editing && checkpoint && <button className="button" type="button" disabled={busy} onClick={() => {
          restoreCheckpointDraft(checkpoint);
          focusSavedProgress.current = true;
          setEditing(false);
        }}>取消编辑</button>}
      </div>
    </div>}
    {!showEditor && !readFailed && !needsLatest && <div className="button-row">
      <button className="button button-primary" type="button" onClick={verify} disabled={busy}>{operation === 'verifying' ? '正在核对…' : packet ? '重新核对接续资料' : '核对接续资料'}</button>
      <button className="button" type="button" onClick={() => { setPacket(null); setEditing(true); }} disabled={busy}>编辑进展</button>
    </div>}
    {error && <div role="alert">{readFailed ? '无法读取已保存的进展。' : contextGovernanceReasonLabel(error)} <details><summary>技术详情</summary><code>{error}</code></details></div>}
    {(readFailed || needsLatest) && <button className="button" type="button" disabled={busy} onClick={() => {
      keepDraftRef.current = editing || (showEditor && needsLatest);
      setReadAttempt(attempt => attempt + 1);
    }}>重新读取进展</button>}
    {packet && <div>
      <p role={packet.status === 'ready' ? 'status' : 'alert'}>{packet.status === 'ready' ? '接续资料已核对。新会话可按上面的进展和下一步继续。' : contextGovernanceReasonLabel(packet.blockedReason ?? '')}</p>
      {canOpenArchiveMaintenance && <button className="button" type="button"
        onClick={(event) => setArchiveOpenFailed(!onOpenArchiveMaintenance(event))}>查看档案修改建议</button>}
      {canOpenArchiveMaintenance && archiveOpenFailed && <p role="status">这项任务暂无可查看的档案建议。维护完成后，可回来重新核对。</p>}
      {packet.status === 'ready' && packet.checkpoint && <details><summary>接续资料详情</summary><pre>{JSON.stringify(packet.checkpoint, null, 2)}</pre></details>}
      {packet.blockedReason && <details><summary>技术详情</summary><code>{packet.blockedReason}</code></details>}
    </div>}
    {onReturnToContinuation && <button className="text-link" type="button" onClick={onReturnToContinuation} disabled={busy}>返回并重新检查续作条件</button>}
    {(governanceEvents.length > 0 || historyError) && <details aria-label="会话历史正文授权"><summary>历史会话授权</summary>
      {historyError && <p role="alert">历史会话记录读取失败。<code>{historyError}</code></p>}
      <p>可为指定的档案任务授权读取一条会话记录，授权 30 分钟内有效，可随时撤回。同一任务切换会话时，若模型配置保持一致，授权继续有效。</p>
      {governanceEvents.map((event) => <div key={event.eventId} className="team-workflow-details"><p>事件 {event.eventId} · {event.eventType} · 序号 {event.eventSeq} · {event.evidenceRef}</p>
        <label>接收档案任务<select value={archiveTasks[event.eventId] ?? ''} onChange={(e) => setArchiveTasks((current) => ({ ...current, [event.eventId]: e.target.value }))} disabled={busy}>
          <option value="">选择当前运行中的档案任务</option>{availableArchiveTasks.map((task) => <option key={task.id} value={task.id}>{task.goal.slice(0, 100)} · {task.id}</option>)}
        </select></label>
        <button className="button" type="button" onClick={() => issueHistoryGrant(event.eventId)} disabled={busy || !archiveTasks[event.eventId]}>授权 30 分钟</button>
        {(historyGrants[event.eventId] ?? []).map((grant) => <p key={grant.grantId}>授权 {grant.grantId} · 到期 {formatDate(grant.expiresAt)} {grant.revokedAt ? '· 已撤回' : Date.parse(grant.expiresAt) <= Date.now() ? '· 已过期' : <button className="button" type="button" onClick={() => revokeHistoryGrant(event.eventId, grant.grantId)} disabled={busy}>撤回</button>}</p>)}
      </div>)}
    </details>}
  </details>;
}
