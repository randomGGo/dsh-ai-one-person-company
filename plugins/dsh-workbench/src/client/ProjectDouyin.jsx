import React, { useEffect, useState } from 'react';
import { DOUYIN_PROJECT_METRICS, isDouyinReleaseTime } from '../shared/douyin-observation.mjs';
import { formatLocalDateTime } from '../shared/local-dates.mjs';
import { DouyinObservationPanel } from './DouyinObservationPanel.jsx';

const ownerRequired = new Set(['login_required', 'verification_required', 'account_changed', 'account_identity_unknown', 'login_window_open']);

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
  const latest = state.history.find(item => item.accountIdentity === state.binding?.accountIdentity);
  const hasMissing = latest?.works.some(work => Object.keys(DOUYIN_PROJECT_METRICS).some(key => work.metrics[key] == null));
  const observedSource = latest?.source?.kind === 'sample' ? '合成样例' : latest?.source?.kind === 'manual' ? '后台数据导入' : '创作者中心作品列表';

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
      <p>{observedSource} · 账号 {latest.accountIdentity} · {formatLocalDateTime(latest.observedAt)}</p>
      {hasMissing && <p>作品列表缺少部分字段，可以核对平台后台数据。</p>}
      <details open className="operations-observation-data"><summary>最近作品 · {latest.works.length} 条</summary>
        <ul>{latest.works.map(work => <li key={work.workId ?? `${work.releaseDate}:${work.title}`}>
          <strong>{work.title}</strong> · {work.releaseDate}{isDouyinReleaseTime(work.releaseTime) && ` ${work.releaseTime}（北京时间）`}
          <dl>{Object.entries(DOUYIN_PROJECT_METRICS).map(([key, label]) =>
            <div key={key}><dt>{label}</dt><dd>{work.metrics[key] ?? '未取得'}</dd></div>)}</dl>
        </li>)}</ul>
      </details>
      {latest.source?.kind !== 'sample' && <button className="button" type="button" onClick={() => onAction?.(card,
        `查看抖音账号 ${latest.accountIdentity} 的最近作品。依据 ${formatLocalDateTime(latest.observedAt)} 的${observedSource}（快照 ${latest.id}），${hasMissing ? '先核对缺失字段，给出一项可验证的小试验。' : '在可比口径下给出下一条作品的一项可执行调整。'}`)}>就此交办</button>}
    </>}
    {state.history.some(item => item.accountIdentity !== state.binding?.accountIdentity) && <details><summary>其他账号的历史</summary>
      <ul>{state.history.filter(item => item.accountIdentity !== state.binding?.accountIdentity).map(item =>
        <li key={item.id}>{item.accountIdentity} · {formatLocalDateTime(item.observedAt)} · {item.works.length} 条作品</li>)}</ul>
    </details>}
    {!state.disabled && <details onToggle={event => { if (!event.currentTarget.open) void readback().catch(() => {}); }}>
      <summary>{requiresOwner ? '重新连接' : state.binding ? '账号设置与导入' : '连接账号或导入'}</summary>
      <DouyinObservationPanel adapter={adapter} cards={[card]} projectScope refreshToken={0}
        onCreateHandoffDraft={onCreateHandoffDraft} onViewLinkedHandoff={onViewLinkedHandoff} />
    </details>}
  </section>;
}
