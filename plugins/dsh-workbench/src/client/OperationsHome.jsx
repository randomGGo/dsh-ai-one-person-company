import React, { useEffect, useState } from 'react';
import { GITHUB_PUBLIC_MESSAGES, GITHUB_TRAFFIC_MESSAGES, sortOwnerAttention } from '../shared/operations-workspace.mjs';
import { pendingWorkflowDecisions } from './workspace-navigation.mjs';

export function collectOperationsAttention(workspace, handoffs) {
  const byId = new Map(handoffs.map(item => [item.id, item]));
  const result = [];
  const addTask = (kind, sourceRef, handoffId, at, title, reason, section) => {
    const task = byId.get(handoffId);
    if (!task || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return;
    const id = kind === 'workflow' ? `decision:${sourceRef}` : kind === 'delivery'
      ? `delivery:${handoffId}:${sourceRef}` : `${kind}:${sourceRef}`;
    result.push({ id, kind, sourceRef, handoffId, severity: 'red', startedAt: new Date(at).toISOString(),
      task, cardId: task.cardId, title, reason, section });
  };
  for (const item of (workspace.reviewRequests ?? []).filter(item => item.status === 'pending_user' && item.resultBinding !== 'stale')) {
    addTask('review', item.id, item.handoffId, item.escalatedAt ?? item.createdAt, '待你决定验收', item.escalationReason, 'review');
  }
  for (const item of pendingWorkflowDecisions(workspace.workflowDecisions ?? [])) {
    addTask('workflow', item.id ?? item.decisionId, item.rootHandoffId ?? item.handoffId, item.createdAt ?? item.updatedAt,
      '待你处理原任务', item.question ?? item.reason, 'workflow');
  }
  for (const item of workspace.pendingDeliveryAcceptances ?? []) {
    addTask('delivery', `${item.stepId}:${item.attempt}`, item.handoffId,
      item.reviewedAt ?? byId.get(item.handoffId)?.createdAt, '待你签收交付', item.title, 'workflow');
  }
  for (const task of handoffs) if (task.githubUpgradeStatus === 'pending') {
    addTask('github-upgrade', task.id, task.id, task.createdAt, '待你签收升级验收单', null, undefined);
  }
  return [...new Map(sortOwnerAttention(result).map(item => [item.id, item])).values()];
}

const attentionKindLabels = { review: '验收决定', workflow: '原任务决定', delivery: '交付签收', 'github-upgrade': '升级验收' };

export function mergeTaskAttentionRecords(items, records, handoffs) {
  const result = new Map(items.map(item => [item.id, item]));
  const byId = new Map(handoffs.map(item => [item.id, item]));
  for (const record of records) {
    if (record.status !== 'open' || result.has(record.issueId)) continue;
    const task = byId.get(record.handoffId);
    result.set(record.issueId, { id: record.issueId, kind: record.kind, sourceRef: record.sourceRef,
      handoffId: record.handoffId, severity: 'red', startedAt: record.openedAt, task, cardId: task?.cardId,
      title: `${attentionKindLabels[record.kind] ?? '原任务提醒'}待核实处理`,
      reason: '这条原任务提醒已不在待处理列表，但系统没有找到有效处理回执；请打开原任务核对。' });
  }
  return [...result.values()];
}

const sources = { github: 'GitHub', douyin: '抖音' };
const reasons = {
  ...GITHUB_TRAFFIC_MESSAGES,
  ...GITHUB_PUBLIC_MESSAGES,
  disconnected: '此工作台尚未重新连接原绑定的抖音账号。',
  login_required: '请在创作者中心登录原绑定账号。',
  verification_required: '请按抖音页面提示完成验证。',
  account_changed: '当前登录和项目绑定账号不一致。',
  publication_order_unconfirmed: '同日作品的发布时间不足以确认最近三条，已保留上次成功的快照。',
  account_identity_unknown: '请核对当前登录账号。',
  login_window_open: '请完成登录并关闭登录窗口。',
};

const repairEvidenceLabels = {
  'github-releases': '重新读取发行数据',
  'github-traffic': '重新读取流量数据',
  'douyin-works': '重新读取作品快照',
};

export function sourceAttentionSummary(issue) {
  const reason = reasons[issue.reason] ?? '尚未取回最新数据；可从原模块重试。';
  const checked = issue.severity === 'green';
  const repair = repairEvidenceLabels[issue.evidence?.kind];
  return { ...issue, reasonCode: issue.reason, originalReason: reason, repair,
    title: `${sources[issue.source]} ${checked ? (repair ? '连接已恢复' : '历史修复待核对') : '连接待核对'}`,
    reason: checked ? (repair ? `已${repair}。` : '未找到本次修复对应的取数记录。') : reason };
}

function sourceAttentionNextStep(issue) {
  const reason = issue.reasonCode ?? issue.reason;
  if (issue.source === 'github') {
    if (reason === 'github-project-traffic-credential-required') return '在本机登录 GitHub CLI，然后回到本卡 GitHub 项目观察，重试刷新流量。';
    if (reason === 'github-project-traffic-permission-required') return '在本卡 GitHub 项目观察中明确启用流量读取权限，再刷新数据。';
    if (reason === 'github-project-traffic-access-denied') return '核对 GitHub CLI 登录账号对该仓库的流量读取权限，再刷新数据。';
    if (['github-project-source-not-found', 'github-project-source-access-denied', 'github-project-source-moved'].includes(reason)) {
      return '核对仓库所有者、仓库名和可见性。确认后回到本卡 GitHub 项目观察进行重连或绑定新仓库。';
    }
    return '在本卡 GitHub 项目观察中核对仓库绑定并刷新数据；平台暂时限制读取时可稍后重试。';
  }
  if (reason === 'disconnected' || reason === 'login_required') return '在创作者中心登录原绑定账号，再从本卡抖音项目观察中的「重新连接」核对账号。';
  if (reason === 'verification_required') return '先按抖音页面提示完成验证，再从本卡抖音项目观察中的「重新连接」核对账号。';
  if (reason === 'account_changed' || reason === 'account_identity_unknown') return '核对创作者中心当前账号；确认后从本卡抖音项目观察中的「重新连接」处理。';
  if (reason === 'login_window_open') return '完成登录并关闭登录窗口，然后回到本卡抖音项目观察重试。';
  return '在本卡抖音项目观察中核对账号或作品状态，再重试读取最近作品；上次成功快照仍可查看。';
}

export function ProjectSourceAttention({ adapter, items, onChanged, onOpen }) {
  const visible = items.filter(item => item.severity !== 'green' || item.visibility !== 'collapse');
  const history = items.filter(item => item.severity === 'green');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  if (!items.length) return null;
  return <div className="project-source-attention">
    {visible.map(item => <section data-attention={item.severity === 'green' && !item.repair ? 'history' : item.severity} data-issue-id={item.id} key={item.id} aria-label={item.title}>
      <strong>{item.severity === 'red' ? '需要你处理' : item.severity === 'yellow' ? '等待重试' : item.repair ? '已修复' : '历史记录'} · {item.title}</strong>
      <p>{item.reason}</p>
      {item.severity !== 'green' && <>
        <details>
          <summary>查看影响和处理方法</summary>
          <p>{item.source === 'github' ? '受影响的指标可能停留在上次成功读取。' : '最近作品或指标可能停留在上次成功读取。'}</p>
          <p>{sourceAttentionNextStep(item)}</p>
        </details>
        <button className="button" type="button" onClick={event => onOpen?.(item, event.currentTarget)}>
          定位{sources[item.source]}处理入口
        </button>
      </>}
      {item.severity === 'green' && <button className="button" type="button" disabled={working} onClick={async () => {
        setWorking(true); setError(false);
        try { await adapter.setOperationsAttentionVisibility({ issueId: item.id, action: 'collapse' }); onChanged(); }
        catch { setError(true); }
        finally { setWorking(false); }
      }}>收起</button>}
    </section>)}
    {history.length > 0 && <details><summary>查看连接修复记录</summary><ul>{history.map(item =>
      <li key={item.id}><strong>{item.title}</strong> · <time dateTime={item.resolvedAt}>{new Date(item.resolvedAt).toLocaleString('zh-CN')}</time>
        <p>{item.originalReason}</p><p>{item.reason}</p>
        {item.evidence && <p>取数记录 <code>{item.evidence.id}</code></p>}
      </li>)}</ul></details>}
    {error && <p role="alert">暂时无法保存状态，可重试。</p>}
  </div>;
}

export function OwnerAttention({ adapter, items, onOpen }) {
  const [visibility, setVisibility] = useState(null);
  const [error, setError] = useState(false);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    if (typeof adapter.listOperationsAttentionVisibility !== 'function') return;
    let current = true;
    adapter.listOperationsAttentionVisibility().then(records => {
      if (current) setVisibility(records);
    }, () => {
      if (current) { setVisibility([]); setError(true); }
    });
    return () => { current = false; };
  }, [adapter]);

  if (!visibility) return null;
  const ignored = new Set(visibility.filter(record => record.action === 'ignore').map(record => record.issueId));
  const active = sortOwnerAttention(items, ignored);
  const first = active[0];
  if (!first) return null;
  const ignore = async () => {
    setWorking(true);
    setError(false);
    try {
      const saved = await adapter.setOperationsAttentionVisibility({ issueId: first.id, action: 'ignore' });
      setVisibility(current => [...current.filter(item => item.issueId !== saved.issueId), saved]);
    } catch {
      setError(true);
    } finally {
      setWorking(false);
    }
  };

  return <section className="operations-attention" aria-label="重要信息">
    <div className="operations-attention-copy"><strong>重要信息 · {active.length}</strong>
      <p>{first.title} · {first.task?.goal ?? first.projectName}</p></div>
    <div className="button-row">
      <button className="button button-primary" type="button" onClick={event => onOpen(first, event.currentTarget)}>{first.task || first.handoffId ? '打开原任务' : '打开原项目'}</button>
      <button className="button" type="button" disabled={working} onClick={ignore}>忽略这条信息</button>
      {first.reason && <details><summary>查看原因</summary><p>{first.reason}</p></details>}
    </div>
    {error && <p role="alert">暂时无法确认提醒设置，可重试。</p>}
  </section>;
}

export function TaskAttentionHistory({ adapter, handoffId, formatDate = value => value }) {
  const [records, setRecords] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!adapter?.listTaskAttentionRecords || !handoffId) return undefined;
    let current = true;
    setFailed(false);
    adapter.listTaskAttentionRecords({ handoffId }).then(value => { if (current) setRecords(value); }, () => {
      if (current) { setRecords([]); setFailed(true); }
    });
    return () => { current = false; };
  }, [adapter, handoffId]);
  if (!records?.length && !failed) return null;
  return <details className="task-attention-history">
    <summary>首页提醒处理记录{records?.length ? ` · ${records.length}` : ''}</summary>
    {failed ? <p role="status">暂时无法读取任务提醒记录。</p> : records.length === 0 ? <p>此任务暂无首页提醒记录。</p> : <ul>{records.map(record => <li key={record.issueId}>
      <strong>{attentionKindLabels[record.kind] ?? '原任务提醒'}</strong> · {record.status === 'resolved' ? record.result : '处理回执待核实'}
      {record.status === 'resolved' && <><span> · {formatDate(record.processedAt)}</span><small>回执 <code>{record.receiptRef}</code></small></>}
      <small>提醒编号 <code>{record.issueId}</code></small>
    </li>)}</ul>}
  </details>;
}

export function HomeArchiveEntry({ state, name, canCreate, onOpen, onCreate, onImport, disabled }) {
  return <section className="operations-home-archive wb-ui-surface" aria-label="协作档案">
    <h2>协作档案</h2>
    {state === 'ready' && name && <p>{name}</p>}
    {state === 'unavailable' && <p>已绑定的档案暂时无法读取。</p>}
    {state === 'unbound' ? <div className="button-row">
      {canCreate && <button className="button" type="button" disabled={disabled} onClick={onCreate}>新建档案</button>}
      <button className="button" type="button" disabled={disabled} onClick={onImport}>导入已有档案</button>
    </div> : <button className="button" type="button" disabled={disabled || state === 'loading'}
      onClick={state === 'ready' ? onOpen : onImport}>{state === 'ready' ? '打开协作档案' : '核对档案位置'}</button>}
  </section>;
}
