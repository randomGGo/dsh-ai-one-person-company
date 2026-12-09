import React, { useEffect, useRef, useState } from 'react';
import { GITHUB_UPGRADE_BASELINE, GITHUB_UPGRADE_TAG, GITHUB_UPGRADE_STATUS } from '../shared/github-upgrade.mjs';
import { RELEASE_REPOSITORY } from '../shared/release-source.mjs';
import { readWithDeadline } from './workspace-read.mjs';

const attemptKey = (releaseId) => `workbench:github-upgrade:${releaseId}:new-task`;
const checkStatus = { pending: '待验', passed: '已通过', failed: '未通过' };

function releaseLink(url) {
  return <a href={url} target="_blank" rel="noopener noreferrer">查看 GitHub 发行说明</a>;
}

export function GitHubProjectRelease({ adapter, revision, formatDate, busy, onViewHandoff }) {
  const [releases, setReleases] = useState(null);
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState(false);
  const action = useRef(null);
  const readVersion = useRef(0);

  useEffect(() => {
    const version = ++readVersion.current;
    const controller = new AbortController();
    void readWithDeadline(() => adapter.listGitHubUpgradeReleases(), controller).then(list => {
      if (version === readVersion.current) setReleases(list);
    }, () => {
      if (version === readVersion.current && controller.signal.reason?.name !== 'AbortError') setNotice('暂时无法读取已保存的发布记录。');
    });
    return () => controller.abort();
  }, [adapter, revision]);

  const run = async (operation, error) => {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    readVersion.current += 1;
    setWorking(true);
    setNotice('');
    try {
      const release = await readWithDeadline(operation, controller);
      setReleases(list => [release, ...(list ?? []).filter(item => item.id !== release.id)]);
    } catch {
      setNotice(error);
    } finally {
      setWorking(false);
      action.current = null;
    }
  };

  const submit = (releaseId, explicitNew) => run(async () => {
    let newRequestId;
    if (explicitNew) {
      newRequestId = sessionStorage.getItem(attemptKey(releaseId)) ?? crypto.randomUUID();
      sessionStorage.setItem(attemptKey(releaseId), newRequestId);
    }
    const release = await adapter.createGitHubUpgradeHandoff({ releaseId, ...(explicitNew && { newRequestId }) });
    if (explicitNew) sessionStorage.removeItem(attemptKey(releaseId));
    return release;
  }, '交办结果待核对。再点一次可查回同一次提交。');

  return <section className="github-upgrade-panel" aria-label="GitHub 发布">
    <div className="project-progress-actions">
      <strong>GitHub 发布</strong>
      <button className="button" type="button" disabled={busy || working} onClick={() =>
        void run(() => adapter.refreshGitHubUpgradeRelease(), '暂时无法核对 GitHub 发布。可稍后刷新，已保存的记录仍可查看。')}>刷新发布</button>
    </div>
    {notice && <p role="alert">{notice}</p>}
    {working && <p role="status">正在处理…</p>}
    {releases === null && !notice && !working && <p role="status">正在读取发布记录…</p>}
    {releases?.length === 0 && <p>{RELEASE_REPOSITORY} · 基线 {GITHUB_UPGRADE_BASELINE} · 待核对 {GITHUB_UPGRADE_TAG}</p>}
    {releases?.map(release => <article key={release.id} className="github-upgrade-release">
      <div className="project-progress-actions">
        <b>{release.tag}</b><span>发布于 {formatDate(release.publishedAt)}</span>{releaseLink(release.url)}
      </div>
      <p>{release.repository} · 基线 {release.baselineTag}</p>
      {release.tasks.length === 0
        ? <button className="button button-primary" type="button" disabled={busy || working} onClick={() => void submit(release.id, false)}>交给 CEO</button>
        : <>
          <ul className="github-upgrade-task-list" aria-label="该发行的交办">
            {release.tasks.map(task => <li key={task.id} className="project-progress-actions">
              <span className="status-pill">{GITHUB_UPGRADE_STATUS[task.status]}</span>
              {task.available
                ? <button className={release.submittedTaskId === task.id ? 'button button-primary' : 'button'} type="button" disabled={busy || working}
                  onClick={event => onViewHandoff(task, { trigger: event.currentTarget, expectedCardId: task.cardId, overviewTaskSource: 'project' })}>
                  打开原任务 · {task.id.slice(-8)}
                </button>
                : <span>任务记录已归档或移除 · {task.id.slice(-8)}</span>}
            </li>)}
          </ul>
          <button className="button" type="button" disabled={busy || working} onClick={() => void submit(release.id, true)}>
            {globalThis.sessionStorage?.getItem(attemptKey(release.id)) ? '核对这次新交办' : '另发一条交办'}
          </button>
        </>}
    </article>)}
  </section>;
}

export function GitHubUpgradeChecklist({ adapter, handoff, formatDate, onDecision }) {
  const [checklist, setChecklist] = useState(null);
  const [ready, setReady] = useState(false);
  const [reason, setReason] = useState('');
  const [returning, setReturning] = useState(false);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState('');
  const action = useRef(null);
  const { id: handoffId } = handoff;
  const status = checklist?.status ?? handoff.githubUpgradeStatus;

  const run = async (operation) => {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    setWorking(true);
    setNotice('');
    try {
      const next = await readWithDeadline(operation, controller);
      setChecklist(next);
      setReady(true);
      if (next.status !== status) onDecision(handoffId, next.status);
    } catch (error) {
      const conflict = ['github-upgrade-checks-changed', 'github-upgrade-already-decided'].some(code => error.message.includes(code));
      setNotice(conflict ? '记录已有更新，请重新读取验收单。' : '暂时无法确认结果，可重试或重新读取验收单。');
      if (conflict) setReady(false);
    } finally {
      setWorking(false);
      action.current = null;
    }
  };
  const readChecklist = () => run(() => adapter.getGitHubUpgradeChecklist({ handoffId }));
  const saveCheck = (itemId, result) => run(() => adapter.saveGitHubUpgradeCheck({
    handoffId, itemId, result, checksVersion: checklist.checksVersion,
  }));
  const decide = (decision) => run(() => adapter.decideGitHubUpgradeChecklist({
    handoffId, decision, ...(decision === 'returned' && { reason: reason.trim() }),
  }));

  return <section className="task-first-actions github-upgrade-panel" aria-label="GitHub 升级验收">
    <p role="status"><b>{GITHUB_UPGRADE_STATUS[status]}</b> · CEO 已交付升级验收单</p>
    <details onToggle={event => {
      if (event.target === event.currentTarget && event.currentTarget.open) void readChecklist();
    }}>
      <summary>打开升级验收单</summary>
      {working && <p role="status">正在处理…</p>}
      {notice && <div className="project-progress-actions"><p role="alert">{notice}</p>
        <button className="button" type="button" disabled={working} onClick={readChecklist}>重新读取验收单</button>
      </div>}
      {checklist && <>
        <div className="project-progress-actions"><b>{checklist.baselineTag} → {checklist.tag}</b>{releaseLink(checklist.url)}</div>
        <p>签收确认收到验收单。实机结果逐项记录。</p>
        {checklist.recoveredFromArchive && <p>这份验收单从协作档案恢复。请在本机重新登记实机检查结果和签收决定。</p>}
        {!!checklist.sourceReceipts?.length && <details>
          <summary>查看来源验收记录</summary>
          <ul>{checklist.sourceReceipts.map((receipt, index) => <li key={`${receipt.updatedAt}-${index}`}>
            <p>{receipt.status === 'pending' ? '仅登记实机结果' : GITHUB_UPGRADE_STATUS[receipt.status]}
              {' · '}{formatDate(receipt.decidedAt ?? receipt.updatedAt)}{receipt.reason && ` · ${receipt.reason}`}</p>
            {receipt.checkHistoryIncomplete && <p>旧版部分检查变更缺少时间。这里显示可核对的来源记录。</p>}
            {receipt.checks.length > 0 && <ul>{receipt.checks.map(item =>
              <li key={item.id}>{item.title} · {checkStatus[item.result]} · {formatDate(item.recordedAt)}</li>)}</ul>}
          </li>)}</ul>
        </details>}
        <ol className="github-upgrade-checklist">
          {checklist.checklist.map(item => <li key={item.id}>
            <b>{item.title}</b><span className="status-pill">{checkStatus[item.result ?? 'pending']}</span>
            <dl><dt>操作</dt><dd>{item.action}</dd><dt>预期</dt><dd>{item.expected}</dd><dt>依据</dt><dd>{item.basis}</dd></dl>
            <div className="project-progress-actions">
              <label><input type="checkbox" checked={item.result === 'passed'} disabled={working || !ready}
                onChange={event => void saveCheck(item.id, event.target.checked ? 'passed' : 'pending')} />{item.title}实机通过</label>
              <button className="button" type="button" disabled={working || !ready}
                onClick={() => void saveCheck(item.id, item.result === 'failed' ? 'pending' : 'failed')}>
                {item.result === 'failed' ? '恢复待验' : '记为未通过'}
              </button>
              {item.recordedAt && <small>{formatDate(item.recordedAt)}</small>}
            </div>
          </li>)}
        </ol>
        {status === 'pending' && !returning && <div className="project-progress-actions">
          <button className="button button-primary" type="button" disabled={working || !ready} onClick={() => void decide('accepted')}>签收验收单</button>
          <button className="button" type="button" disabled={working || !ready} onClick={() => setReturning(true)}>退回验收单</button>
        </div>}
        {status === 'pending' && returning && <form onSubmit={event => { event.preventDefault(); void decide('returned'); }}>
          <label>退回原因<textarea required value={reason} maxLength={500} disabled={working} onChange={event => setReason(event.target.value)} /></label>
          <div className="project-progress-actions">
            <button className="button button-primary" type="submit" disabled={working || !ready || !reason.trim()}>确认退回</button>
            <button className="button" type="button" disabled={working} onClick={() => setReturning(false)}>取消</button>
          </div>
        </form>}
        {checklist.decidedAt && <p>{GITHUB_UPGRADE_STATUS[status]} · {formatDate(checklist.decidedAt)}{checklist.reason && ` · ${checklist.reason}`}</p>}
      </>}
    </details>
  </section>;
}
