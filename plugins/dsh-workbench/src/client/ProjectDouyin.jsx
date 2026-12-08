import React, { useEffect, useState } from 'react';
import { DOUYIN_AUDIENCE_METRICS, DOUYIN_PROJECT_METRICS, DOUYIN_WORK_METRICS, isDouyinReleaseTime } from '../shared/douyin-observation.mjs';
import { formatLocalDateTime } from '../shared/local-dates.mjs';
import { DouyinObservationPanel } from './DouyinObservationPanel.jsx';

const ownerRequired = new Set(['login_required', 'verification_required', 'account_changed', 'account_identity_unknown', 'login_window_open']);

function snapshotSource(snapshot) {
  if (snapshot.source?.kind === 'manual') return '后台数据导入';
  if (snapshot.source?.kind === 'sample') return '合成样例';
  return '创作者中心作品列表';
}

function SnapshotMetrics({ snapshot }) {
  const worksMetrics = snapshot.source ? { ...DOUYIN_WORK_METRICS, ...DOUYIN_PROJECT_METRICS } : DOUYIN_PROJECT_METRICS;
  return <>
    <p>{snapshotSource(snapshot)}{snapshot.source?.label && ' · ' + snapshot.source.label} · 账号 {snapshot.accountIdentity}
      {' · 观察时间 '}<time dateTime={snapshot.observedAt}>{formatLocalDateTime(snapshot.observedAt)}</time></p>
    <p>快照编号 <code>{snapshot.id}</code></p>
    {Object.keys(snapshot.audience ?? {}).length > 0 && <>
      <p>账号统计周期 · {snapshot.audiencePeriod || '未记录'}</p>
      <dl>{Object.entries(DOUYIN_AUDIENCE_METRICS).map(([key, label]) =>
        <div key={key}><dt>{label}</dt><dd>{snapshot.audience[key] ?? '未取得'}</dd></div>)}</dl>
    </>}
    <ul>{snapshot.works.map(work => <li key={work.workId ?? work.releaseDate + ':' + work.title}>
      <strong>{work.title}</strong> · {work.releaseDate}{isDouyinReleaseTime(work.releaseTime) && ' ' + work.releaseTime + '（北京时间）'}
      {work.workId && <small> · 作品 ID {work.workId}</small>}
      <dl>{Object.entries(worksMetrics).map(([key, label]) =>
        <div key={key}><dt>{label}</dt><dd>{work.metrics[key] ?? '未取得'}</dd></div>)}</dl>
    </li>)}</ul>
  </>;
}

export function ProjectDouyin({ adapter, card, onCreateHandoffDraft, onViewLinkedHandoff, onAction, onStateChanged }) {
  const [state, setState] = useState(null);
  const [message, setMessage] = useState('');
  const [working, setWorking] = useState(false);
  useEffect(() => {
    let live = true;
    if (typeof adapter.getProjectDouyin !== 'function') return;
    adapter.getProjectDouyin(card.id).then(value => { if (live) setState(value); }, () => {
      if (live) setMessage('暂时无法查看抖音连接。');
    });
    return () => { live = false; };
  }, [adapter, card.id]);
  if (!state) return message ? <p role="status">{message}</p> : null;

  const readback = async () => { setState(await adapter.getProjectDouyin(card.id)); onStateChanged?.(); };
  const run = async (action) => {
    if (working) return;
    setWorking(true);
    setMessage('');
    try {
      const result = await action();
      await readback();
      if (result?.status && !['ok', 'publication_order_unconfirmed'].includes(result.status)) setMessage('本次暂未取回数据。已保存的快照可继续查看。');
    } catch {
      setMessage('暂时无法完成操作，可从原处重试。');
    } finally {
      setWorking(false);
    }
  };
  const requiresOwner = !state.disabled && ownerRequired.has(state.binding?.lastStatus);
  const orderUnconfirmed = state.binding?.lastStatus === 'publication_order_unconfirmed';
  const currentAccount = state.binding?.accountIdentity;
  const latest = state.observedSnapshot ?? state.history.find(item => item.accountIdentity === currentAccount && item.works.length);
  const hasMissing = latest?.works.some(work => Object.keys(DOUYIN_PROJECT_METRICS).some(key => work.metrics[key] == null));
  const remaining = state.history.filter(item => item.id !== latest?.id);
  const isCurrentSupplement = item => item.accountIdentity === currentAccount && item.source?.kind === 'manual';
  const supplements = remaining.filter(isCurrentSupplement);
  const history = remaining.filter(item => !isCurrentSupplement(item));
  const canUse = snapshot => onAction && !state.disabled && snapshot.accountIdentity === currentAccount
    && snapshot.works.length > 0 && snapshot.source?.kind !== 'sample';
  const start = snapshot => onAction(card,
    `复盘抖音账号 ${snapshot.accountIdentity} 的作品。依据 ${formatLocalDateTime(snapshot.observedAt)} 的${snapshotSource(snapshot)}（快照 ${snapshot.id}），核对现有指标和缺项，在可比口径下给出一项可验证的小试验。`,
    snapshot.id);
  const historyEntry = snapshot => <details key={snapshot.id}>
    <summary>{snapshotSource(snapshot)} · {snapshot.accountIdentity} · {formatLocalDateTime(snapshot.observedAt)} · {snapshot.works.length} 条作品</summary>
    <SnapshotMetrics snapshot={snapshot} />
    {snapshot.source?.kind === 'manual' && canUse(snapshot) && <button className="button" type="button" onClick={() => start(snapshot)}>按这份快照交办</button>}
  </details>;

  return <section className="operations-project-observation" aria-label="抖音项目观察" data-observation-attention={requiresOwner ? 'red' : undefined}>
    <strong>抖音</strong>
    <p role="status">{state.disabled ? '已停用' : requiresOwner ? '连接中断 · 请核对登录账号' : state.binding ? '账号已绑定' : '待连接'}</p>
    <div className="button-row">
      {state.binding && !state.disabled && !requiresOwner && <button className="button" type="button" disabled={working}
        onClick={() => run(() => adapter.refreshProjectDouyin(card.id))}>读取最近作品</button>}
      <button className="button" type="button" disabled={working} onClick={() =>
        run(() => adapter.setProjectDouyinEnabled({ cardId: card.id, enabled: state.disabled }))}>{state.disabled ? '启用' : '停用'}</button>
    </div>
    {(message || orderUnconfirmed) && <p role="alert">{message || '同日作品的发布顺序尚未确认，已保留上次成功的快照。'}</p>}
    {latest && <>
      {hasMissing && <p>作品缺少部分指标，可核对后台补录。</p>}
      <details open className="operations-observation-data"><summary>{latest.source ? '本次录入作品' : '最近作品'} · {latest.works.length} 条</summary>
        <SnapshotMetrics snapshot={latest} />
      </details>
      {canUse(latest) && <button className="button" type="button" onClick={() => start(latest)}>就此交办</button>}
    </>}
    {supplements.length > 0 && <details><summary>后台补录 · {supplements.length} 份</summary>{supplements.map(historyEntry)}</details>}
    {history.length > 0 && <details><summary>历史作品快照 · {history.length} 份</summary>{history.map(historyEntry)}</details>}
    {!state.disabled && <details onToggle={event => { if (!event.currentTarget.open) void readback().catch(() => {}); }}>
      <summary>{requiresOwner ? '重新连接' : state.binding ? '账号设置与导入' : '连接账号或导入'}</summary>
      <DouyinObservationPanel adapter={adapter} cards={[card]} projectScope refreshToken={0}
        onCreateHandoffDraft={onCreateHandoffDraft} onViewLinkedHandoff={onViewLinkedHandoff} onObservationChanged={readback} />
    </details>}
  </section>;
}
