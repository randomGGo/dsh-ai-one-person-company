import React, { useEffect, useState } from 'react';
import { sortOwnerAttention } from '../shared/operations-workspace.mjs';
import { pendingUserDecisionRequests, pendingWorkflowDecisions } from './workspace-navigation.mjs';

export function collectOperationsAttention(workspace, handoffs) {
  const byId = new Map(handoffs.map(item => [item.id, item]));
  const result = [];
  const addTask = (id, kind, handoffId, at, title, reason, section) => {
    const task = byId.get(handoffId);
    if (!task || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return;
    result.push({ id: `${kind}:${id}`, severity: 'red', startedAt: new Date(at).toISOString(),
      task, cardId: task.cardId, title, reason, section });
  };
  for (const item of pendingUserDecisionRequests(workspace.reviewRequests)) {
    addTask(item.id, 'review', item.handoffId, item.escalatedAt ?? item.createdAt, '待你决定验收', item.escalationReason, 'review');
  }
  for (const item of pendingWorkflowDecisions(workspace.workflowDecisions ?? [])) {
    addTask(item.id ?? item.decisionId, 'decision', item.rootHandoffId ?? item.handoffId, item.createdAt ?? item.updatedAt,
      '待你处理原任务', item.question ?? item.reason, 'workflow');
  }
  for (const item of workspace.pendingDeliveryAcceptances ?? []) {
    addTask(`${item.handoffId}:${item.stepId}:${item.attempt}`, 'delivery', item.handoffId,
      item.reviewedAt ?? byId.get(item.handoffId)?.createdAt, '待你签收交付', item.title, 'workflow');
  }
  for (const task of handoffs) if (task.githubUpgradeStatus === 'pending') {
    addTask(task.id, 'github-upgrade', task.id, task.createdAt, '待你签收升级验收单', null, undefined);
  }
  const earliestByTask = new Map();
  for (const item of sortOwnerAttention(result)) if (!earliestByTask.has(item.task.id)) earliestByTask.set(item.task.id, item);
  return [...earliestByTask.values()];
}

const sources = { github: 'GitHub', douyin: '抖音' };
const reasons = {
  'github-project-traffic-credential-required': '请核对 GitHub CLI 登录与仓库流量权限。',
  'github-project-traffic-permission-required': '需要你确认流量权限。',
  'github-project-source-not-found': '请核对仓库地址与访问权限。',
  'github-project-rate-limited': '平台暂时限制读取，保留最近一次成功数据。',
  login_required: '请在创作者中心登录原绑定账号。',
  verification_required: '请按抖音页面提示完成验证。',
  account_changed: '当前登录和项目绑定账号不一致。',
  account_identity_unknown: '请核对当前登录账号。',
  login_window_open: '请完成登录并关闭登录窗口。',
};

export function sourceAttentionSummary(issue) {
  return { ...issue, title: `${sources[issue.source]} ${issue.severity === 'green' ? '连接已恢复' : '连接待核对'}`,
    reason: issue.severity === 'green' ? '已重新取回数据。' : reasons[issue.reason] ?? '尚未取回最新数据；可从原模块重试。' };
}

export function ProjectSourceAttention({ adapter, items, onChanged }) {
  const visible = items.filter(item => item.severity !== 'green' || item.visibility !== 'collapse');
  const history = items.filter(item => item.severity === 'green');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  if (!items.length) return null;
  return <div className="project-source-attention">
    {visible.map(item => <section data-attention={item.severity} key={item.id} aria-label={item.title}>
      <strong>{item.severity === 'red' ? '需要你处理' : item.severity === 'yellow' ? '等待重试' : '已修复'} · {item.title}</strong>
      <p>{item.reason}</p>
      {item.severity === 'green' && <button className="button" type="button" disabled={working} onClick={async () => {
        setWorking(true); setError(false);
        try { await adapter.setOperationsAttentionVisibility({ issueId: item.id, action: 'collapse' }); onChanged(); }
        catch { setError(true); }
        finally { setWorking(false); }
      }}>收起</button>}
    </section>)}
    {history.length > 0 && <details><summary>查看连接修复记录</summary><ul>{history.map(item =>
      <li key={item.id}>{item.title} · {new Date(item.resolvedAt).toLocaleString('zh-CN')}</li>)}</ul></details>}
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
    <div><strong>重要信息 · {active.length}</strong><p>{first.title} · {first.task?.goal ?? first.projectName}</p></div>
    <div className="button-row">
      <button className="button button-primary" type="button" onClick={event => onOpen(first, event.currentTarget)}>{first.task ? '打开原任务' : '打开原项目'}</button>
      <button className="button" type="button" disabled={working} onClick={ignore}>忽略这条信息</button>
      {first.reason && <details><summary>查看原因</summary><p>{first.reason}</p></details>}
    </div>
    {error && <p role="alert">暂时无法确认提醒设置，可重试。</p>}
  </section>;
}

export function HomeArchiveEntry({ state, name, canCreate, onOpen, onCreate, onImport, disabled }) {
  return <section className="operations-home-archive wb-ui-surface" aria-label="协作档案">
    <h2>协作档案</h2>
    {state === 'ready' && name && <p>{name}</p>}
    {state === 'unavailable' && <p>已绑定的档案暂时无法读取。</p>}
    {state === 'unbound' ? <div className="button-row">
      {canCreate && <button className="button button-primary" type="button" disabled={disabled} onClick={onCreate}>新建档案</button>}
      <button className="button" type="button" disabled={disabled} onClick={onImport}>导入已有档案</button>
    </div> : <button className="button" type="button" disabled={disabled || state === 'loading'}
      onClick={state === 'ready' ? onOpen : onImport}>{state === 'ready' ? '打开协作档案' : '核对档案位置'}</button>}
  </section>;
}
