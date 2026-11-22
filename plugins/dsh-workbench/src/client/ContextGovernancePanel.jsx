import React, { useEffect, useRef, useState } from 'react';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../shared/default-organization.mjs';
import { formatLocalDateTime as formatDate } from '../shared/local-dates.mjs';
import { runtimeCheckpointForRequest } from '../shared/runtime-checkpoint.mjs';
import { messageOf } from './actions.mjs';

function contextGovernanceReasonLabel(reason) {
  const labels = {
    'archive-maintenance-not-integrated': '当前环境尚未接入档案维护，接续包暂不能标记为可接续。请先完成档案维护接入，或在确认无需正式内容变更后重新保存检查点。',
    'archive-maintenance-pending': '尚未关联已完成的档案维护记录。请完成维护并关联回执后重试。',
    'archive-source-mismatch': '档案维护记录对应的任务不一致。请核对任务与维护记录后重试。',
    'checkpoint-missing': '还没有已保存的检查点，请先填写并保存。',
    'checkpoint-incomplete': '检查点缺少阶段、进展或下一步信息，请补齐后重试。',
    'checkpoint-changed': '检查点已被更新，请重新读取当前状态后再准备接续。',
    'handoff-changed': '任务执行状态已变化，请重新读取当前状态后再准备接续。',
    'context-governance-version-conflict': '检查点已被其他操作更新。当前输入已保留，请重新读取状态后再保存。',
    'context-governance-handoff-changed': '任务状态在操作期间发生变化，请重新读取后再试。',
    'session-history-grant-revoke-unconfirmed': '最新授权记录未确认撤回，请核对授权状态后再试。',
    'resume-read-failed': '接续包未能完成重新核验，已撤销此前的可接续状态。请重新准备接续包后再读取。',
  };
  return labels[reason] ?? (String(reason).startsWith('archive-') ? '档案维护状态尚未满足接续条件，请检查档案维护记录后重试。' : '操作未完成，请检查当前状态后重试。');
}

export function ContextGovernancePanel({ adapter, handoff, handoffs, overviewAvailable }) {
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
  const [historyGrants, setHistoryGrants] = useState({});
  const [archiveTasks, setArchiveTasks] = useState({});
  const operationRef = useRef('loading');
  const busy = operation !== '';
  const runtimeSession = runtimeCheckpointForRequest(checkpoint, handoff.execution);
  const runtimeStageLabel = ({ created: '已创建', prompted: '已提交提示', running: '运行中', terminal: '已结束' })[runtimeSession?.stage] ?? runtimeSession?.stage;
  useEffect(() => {
    let mounted = true;
    operationRef.current = 'loading'; setOperation('loading'); setError('');
    setGovernanceEvents([]); setHistoryGrants({}); setArchiveTasks({});
    adapter.getContextGovernance(handoff.id).then((saved) => {
      if (!mounted) return;
      setCheckpoint(saved ?? null); setStage(saved?.stage ?? ''); setProgress(saved?.progress ?? '');
      setBlockers((saved?.blockers ?? []).join('\n')); setNextStep(saved?.nextStep ?? '');
      setNoContentChange(saved?.archiveDisposition === 'no-content-change');
    }).catch((reason) => { if (mounted) setError(messageOf(reason)); })
      .finally(() => { if (mounted) { operationRef.current = ''; setOperation(''); } });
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
    }).catch((reason) => { if (mounted) setError(messageOf(reason)); });
    return () => { mounted = false; };
  }, [adapter, handoff.id, overviewAvailable]);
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
    catch (reason) {
      if (name === 'reading') setPacket((current) => current ? { ...current, status: 'blocked', blockedReason: 'resume-read-failed' } : null);
      setError(messageOf(reason));
    }
    finally { operationRef.current = ''; setOperation(''); }
  };
  const save = () => runOperation('saving', async () => {
    setPacket(null);
      const saved = await adapter.saveContextCheckpoint({ handoffId: handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage, progress, blockers: blockers.split(/\r?\n/).map((item) => item.trim()).filter(Boolean), nextStep,
        archiveDisposition: noContentChange ? 'no-content-change' : 'required' });
      setCheckpoint(saved);
  });
  const prepare = () => runOperation('preparing', async () => {
    setPacket(await adapter.prepareContextRotation({ handoffId: handoff.id, expectedVersion: checkpoint?.version ?? 0 }));
  });
  const resume = () => runOperation('reading', async () => {
    if (!packet) return;
    setPacket(await adapter.readContextResumePacket({ handoffId: handoff.id, packetVersion: packet.packetVersion, expectedStateVersion: packet.checkpointVersion }));
  });
  return <details className="team-workflow-details context-governance-panel">
    <summary>进展与会话接续</summary>
    <label>阶段<input value={stage} onChange={(event) => setStage(event.target.value)} maxLength={200} disabled={busy} /></label>
    <label>已完成进展<textarea value={progress} onChange={(event) => setProgress(event.target.value)} maxLength={4000} disabled={busy} /></label>
    <label>阻塞事项（每行一项）<textarea value={blockers} onChange={(event) => setBlockers(event.target.value)} maxLength={4000} disabled={busy} /></label>
    <label>下一步<textarea value={nextStep} onChange={(event) => setNextStep(event.target.value)} maxLength={1000} disabled={busy} /></label>
    <label className="context-governance-confirm"><input type="checkbox" checked={noContentChange} onChange={(event) => setNoContentChange(event.target.checked)} disabled={busy} />无需正式内容变更（人工判断）</label>
    {!noContentChange && <p className="note">档案维护接线尚未提供；此状态会阻止交接包标记为可接续。</p>}
    <button className="button button-primary" type="button" onClick={save} disabled={busy}>保存检查点</button>
    <button className="button" type="button" onClick={prepare} disabled={busy || !checkpoint}>准备会话接续</button>
    {error && <div role="alert">治理状态操作失败：{contextGovernanceReasonLabel(error)} <details><summary>技术详情</summary><code>{error}</code></details></div>}
    {checkpoint && <p>检查点 v{checkpoint.version} · 档案：{checkpoint.archiveStatus === 'manual_no_content_change' ? '无需正式内容变更（人工判断）' : checkpoint.archiveStatus === 'written' ? '维护已核验' : '待治理'}{runtimeSession ? ` · Host状态：${runtimeStageLabel}${runtimeSession.progress ? `，${runtimeSession.progress}` : ''}` : ''}</p>}
    {governanceEvents.length > 0 && <section aria-label="会话历史正文授权"><h4>会话历史治理</h4><p>读取正文需为指定档案员工任务、单条事件和目标会话临时授权 30 分钟；同一任务下安全轮换且模型路由不变时仍可使用，可随时撤回。</p>
      {governanceEvents.map((event) => <div key={event.eventId} className="team-workflow-details"><p>事件 {event.eventId} · {event.eventType} · 序号 {event.eventSeq} · {event.evidenceRef}</p>
        <label>接收档案任务<select value={archiveTasks[event.eventId] ?? ''} onChange={(e) => setArchiveTasks((current) => ({ ...current, [event.eventId]: e.target.value }))} disabled={busy}>
          <option value="">选择当前运行中的档案任务</option>{availableArchiveTasks.map((task) => <option key={task.id} value={task.id}>{task.goal.slice(0, 100)} · {task.id}</option>)}
        </select></label>
        <button className="button" type="button" onClick={() => issueHistoryGrant(event.eventId)} disabled={busy || !archiveTasks[event.eventId]}>授权 30 分钟</button>
        {(historyGrants[event.eventId] ?? []).map((grant) => <p key={grant.grantId}>授权 {grant.grantId} · 到期 {formatDate(grant.expiresAt)} {grant.revokedAt ? '· 已撤回' : Date.parse(grant.expiresAt) <= Date.now() ? '· 已过期' : <button className="button" type="button" onClick={() => revokeHistoryGrant(event.eventId, grant.grantId)} disabled={busy}>撤回</button>}</p>)}
      </div>)}
    </section>}
    {packet && <div><p role="status">接续包：{packet.status === 'ready' ? '可接续' : `阻塞：${contextGovernanceReasonLabel(packet.blockedReason ?? '')}`}</p>
      {packet.blockedReason && <details><summary>技术详情</summary><code>{packet.blockedReason}</code></details>}
      <button className="button" type="button" onClick={resume} disabled={busy}>校验并读取接续包</button>
      <details><summary>接续包内容</summary><pre>{JSON.stringify(packet.checkpoint, null, 2)}</pre></details>
    </div>}
  </details>;
}
