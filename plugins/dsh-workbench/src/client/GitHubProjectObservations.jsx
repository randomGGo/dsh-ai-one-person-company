import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { GITHUB_PUBLIC_MESSAGES, GITHUB_TRAFFIC_MESSAGES } from '../shared/operations-workspace.mjs';

const METRIC_LABELS = { releases: '发行', stars: '星标', feedback: '反馈', traffic: '流量' };
const sourceKey = ({ owner, repository }) => `${owner}/${repository}`;
const displayDate = (value, formatDate) => value ? formatDate?.(value) ?? new Date(value).toLocaleString() : '暂无成功读取';

function list(value) {
  return Array.isArray(value) ? value : [];
}

function MetricValue({ metric, data, formatDate }) {
  if (!data) return <p>暂无成功读取的数据</p>;
  if (metric === 'releases') return <ul>
    {list(data).map(release => <li key={release.id}><a href={release.url} target="_blank" rel="noopener noreferrer">{release.title} · {release.tag}</a>
      <span> · {release.publishedAt ? displayDate(release.publishedAt, formatDate) : '发布时间未知'}</span>
      {list(release.assets).map(asset => <div key={asset.id}><a href={asset.downloadUrl} target="_blank" rel="noopener noreferrer" download>
        下载 {asset.name}
      </a><span> · {asset.downloadCount} 次下载 · {asset.size} bytes</span></div>)}
    </li>)}
  </ul>;
  if (metric === 'stars') return <p>{data.count ?? '未取得'} 星标 · <a href={data.url} target="_blank" rel="noopener noreferrer">打开仓库</a></p>;
  if (metric === 'feedback') return <ul>{list(data).map(item => <li key={item.id}>
    <a href={item.url} target="_blank" rel="noopener noreferrer">#{item.number} {item.title}</a> · {item.state} · {item.comments} 条评论
  </li>)}</ul>;
  return <p>{data.viewCount} 次浏览／{data.uniqueVisitors} 独立访客 · {data.cloneCount} 次克隆／{data.uniqueCloners} 独立克隆者 · {data.window}</p>;
}

export function GitHubProjectObservations({ adapter, projectId, cardId, revision = 0, version = 2, defaultRepository, formatDate,
  onOpenSuggestionHandoff, onStateChanged }) {
  const [binding, setBinding] = useState(null);
  const [observations, setObservations] = useState(null);
  const [sources, setSources] = useState([]);
  const [historySource, setHistorySource] = useState('');
  const [history, setHistory] = useState([]);
  const [owner, setOwner] = useState('');
  const [repository, setRepository] = useState('');
  const [suggestionTitle, setSuggestionTitle] = useState('');
  const [suggestionBody, setSuggestionBody] = useState('');
  const [suggestionBasis, setSuggestionBasis] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const refreshView = useCallback(async () => {
    const target = { projectId, cardId };
    const current = await adapter.getGitHubProjectBinding(target);
    setBinding(current);
    const [defaultOwner = '', defaultName = ''] = defaultRepository?.split('/') ?? [];
    setOwner(current?.repository_owner ?? defaultOwner);
    setRepository(current?.repository_name ?? defaultName);
    if (current) setObservations(await adapter.getGitHubProjectObservations({ bindingId: current.binding_id }));
    else setObservations(null);
    const knownSources = await adapter.listGitHubProjectSources(target);
    setSources(knownSources);
    setHistorySource(previous => knownSources.some(item => sourceKey(item) === previous) ? previous
      : knownSources.length ? sourceKey(knownSources[0]) : '');
  }, [adapter, projectId, cardId, defaultRepository]);

  useEffect(() => {
    let live = true;
    void refreshView().catch(() => { if (live) setNotice('无法读取 GitHub 项目记录。'); });
    return () => { live = false; };
  }, [refreshView, revision, version]);

  useEffect(() => {
    let live = true;
    const selected = sources.find(item => sourceKey(item) === historySource);
    setHistory([]);
    if (selected) void adapter.listGitHubProjectHistory({ projectId, cardId, owner: selected.owner, repository: selected.repository })
      .then(items => { if (live) setHistory(items); }, () => { if (live) setNotice('无法读取所选来源的历史观察。'); });
    return () => { live = false; };
  }, [adapter, projectId, cardId, historySource, sources]);

  const run = async (operation, success = '') => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      await operation();
      await refreshView();
      if (success) setNotice(success);
    } catch (error) {
      await refreshView().catch(() => {});
      setNotice(GITHUB_TRAFFIC_MESSAGES[error?.message] ?? GITHUB_PUBLIC_MESSAGES[error?.message] ?? '操作未完成，已保存的数据仍可查看。');
    } finally { setBusy(false); onStateChanged?.(); }
  };

  const moduleVersion = observations?.moduleVersion ?? version;
  const hasTraffic = moduleVersion >= 2 && Boolean(binding?.traffic_permission);
  const active = binding?.status === 'active';
  const readError = observations?.lastError;
  const rolledBack = readError === 'github-project-module-rolled-back';
  const trafficNotice = GITHUB_TRAFFIC_MESSAGES[readError];
  const shownNotice = (active && hasTraffic && trafficNotice)
    || (binding?.status === 'disconnected' && GITHUB_PUBLIC_MESSAGES[readError]) || notice;
  const allMetrics = observations?.metrics ?? {};
  const metrics = moduleVersion >= 2 ? allMetrics : allMetrics.releases ? { releases: allMetrics.releases } : {};
  const source = useMemo(() => binding ? `${binding.repository_owner}/${binding.repository_name}` : '', [binding]);
  const sameRepository = source === `${owner.trim().toLowerCase()}/${repository.trim().toLowerCase()}`;

  const observationsMatchSource = Boolean(binding && observations?.bindingId === binding.binding_id && observations.repository === source);
  const suggestionSourceChanged = suggestionBasis && (suggestionBasis.repository !== source
    || suggestionBasis.observations.some(item => item.metric !== 'releases' && moduleVersion < 2 || item.metric === 'traffic' && !hasTraffic));

  const seedSuggestion = () => {
    if (!observationsMatchSource) return;
    const evidence = [];
    const releases = list(metrics.releases?.data);
    const stars = metrics.stars?.data;
    const feedback = list(metrics.feedback?.data);
    if (releases.length) evidence.push(`最近发行：${releases[0].tag} ${releases[0].url}`);
    if (stars) evidence.push(`星标：${stars.count} ${stars.url}`);
    if (feedback.length) evidence.push(`近期反馈：${feedback.length} 条，示例 ${feedback[0].url}`);
    if (hasTraffic && metrics.traffic?.data) evidence.push(`流量窗口 ${metrics.traffic.data.window}：${metrics.traffic.data.viewCount} 次浏览，${metrics.traffic.data.cloneCount} 次克隆`);
    const selected = Object.entries(metrics).filter(([metric, item]) => item.id && (metric !== 'traffic' || hasTraffic))
      .map(([metric, item]) => ({ metric, id: item.id, capturedAt: item.capturedAt }));
    setSuggestionBasis({ repository: source, observations: selected });
    setSuggestionTitle(`复盘 GitHub ${source} 的近期变化`);
    setSuggestionBody(`请根据以下已读取证据判断是否需要后续行动。交付简短结论、引用依据和一项可执行的下一步。\n${evidence.length ? evidence.map(item => `- ${item}`).join('\n') : '- 暂无已读取的观察数据'}`);
  };

  const openSuggestionHandoff = () => {
    if (!suggestionBasis || suggestionSourceChanged) return;
    const observedAt = suggestionBasis.observations.map(item => `${METRIC_LABELS[item.metric]} ${item.capturedAt}`).join(' · ');
    const goal = [suggestionTitle.trim(), suggestionBasis.repository, observedAt, suggestionBody.trim()].filter(Boolean).join('\n');
    if (goal.length > 500) {
      setNotice('交办目标最多 500 字。请精简标题或建议后再打开，保留仓库和取数时间。');
      return;
    }
    const githubSource = { repository: suggestionBasis.repository, observationIds: suggestionBasis.observations.map(item => item.id) };
    if (!onOpenSuggestionHandoff?.(goal, githubSource)) {
      setNotice('未打开项目交办。请先核对当前草稿或项目负责人。');
    }
  };

  return <section className="github-upgrade-panel" aria-label="GitHub 项目观察">
    <div className="project-progress-actions">
      <strong>GitHub 项目观察</strong>
      {binding && <span>{source}</span>}
      {binding && <span className="status-pill">{binding.status === 'active' ? (observations?.lastSuccessAt && (!readError || rolledBack || trafficNotice) ? '已连接' : '待刷新') : binding.status === 'disabled' ? '已停用' : '连接中断'}</span>}
    </div>
    {rolledBack
      ? <p role="status">新版取数核验未通过，已恢复发行模块 v1。原仓库和历史数据已保留。</p>
      : shownNotice && <p role="status">{shownNotice}</p>}
    <form className="project-progress-actions" onSubmit={event => {
      event.preventDefault();
      void run(() => adapter.bindGitHubProject({ projectId, cardId, owner: owner.trim(), repository: repository.trim() }),
        binding ? '仓库绑定已更新，旧来源历史仍可回查。' : 'GitHub 仓库已绑定。');
    }}>
      <label>仓库所有者 <input value={owner} onChange={event => setOwner(event.target.value)} required maxLength={100} /></label>
      <label>仓库名 <input value={repository} onChange={event => setRepository(event.target.value)} required maxLength={100} /></label>
      <button className="button button-primary" type="submit" disabled={busy || !owner.trim() || !repository.trim() || sameRepository}>
        {binding ? '绑定新仓库' : '绑定仓库'}
      </button>
      {binding && active && <button className="button" type="button" disabled={busy}
        onClick={() => void run(() => adapter.setGitHubProjectStatus({ bindingId: binding.binding_id, status: 'disabled' }), '已停用 GitHub 取数。')}>
        停用
      </button>}
      {binding && binding.status === 'disabled' && <button className="button" type="button" disabled={busy}
        onClick={() => void run(async () => {
          await adapter.bindGitHubProject({ projectId, cardId, owner: binding.repository_owner, repository: binding.repository_name });
          await adapter.refreshGitHubProject({ bindingId: binding.binding_id, includeTraffic: hasTraffic });
        }, '已沿原仓库重连并刷新。')}>
        重连
      </button>}
    </form>
    {binding && <>
      <div className="project-progress-actions">
        <button className="button" type="button" disabled={busy || binding.status === 'disabled'}
          onClick={() => void run(() => adapter.refreshGitHubProject({ bindingId: binding.binding_id, includeTraffic: hasTraffic }), 'GitHub 数据已刷新。')}>
          {binding.status === 'disconnected' ? '重连并刷新' : '刷新数据'}
        </button>
        {moduleVersion >= 2 && <><span>流量权限 · {hasTraffic ? '已明确启用' : '未启用'}</span>
        <button className="button" type="button" disabled={busy || !active || hasTraffic}
          onClick={() => void run(() => adapter.setGitHubTrafficPermission({ bindingId: binding.binding_id, enabled: true }), '已启用流量读取权限。')}>
          启用流量读取
        </button>
        {hasTraffic && <button className="button" type="button" disabled={busy}
          onClick={() => void run(() => adapter.setGitHubTrafficPermission({ bindingId: binding.binding_id, enabled: false }), '已撤销流量读取权限。')}>
          撤销流量权限
        </button>}</>}
      </div>
      {moduleVersion >= 2 && <p>流量读取使用本机已登录的 GitHub CLI，在你启用权限并刷新时执行。</p>}
      <p>最近成功读取：{displayDate(observations?.lastSuccessAt, formatDate)}</p>
      <div className="github-project-metrics">
        {Object.entries(METRIC_LABELS).filter(([metric]) => moduleVersion >= 2 || metric === 'releases').map(([metric, label]) => {
          const value = metrics[metric];
          return <article key={metric} className="github-upgrade-release">
            <div className="project-progress-actions"><b>{label}</b><span>{displayDate(value?.capturedAt, formatDate)}</span></div>
            <MetricValue metric={metric} data={value?.data} formatDate={formatDate} />
          </article>;
        })}
      </div>
      <details>
        <summary>历史来源</summary>
        <label>来源 <select value={historySource} onChange={event => setHistorySource(event.target.value)}>
          {sources.map(item => <option key={sourceKey(item)} value={sourceKey(item)}>{sourceKey(item)}</option>)}
        </select></label>
        {history.length === 0 ? <p>该来源暂无历史观察。</p> : <ul>{history.map(item => <li key={item.id}><details>
          <summary>{METRIC_LABELS[item.metric]} · {displayDate(item.capturedAt, formatDate)} · {item.repository}</summary>
          <MetricValue metric={item.metric} data={item.data} formatDate={formatDate} />
        </details></li>)}</ul>}
      </details>
      <details onToggle={event => { if (event.currentTarget.open && !suggestionBasis) seedSuggestion(); }}>
        <summary>根据观察拟一条交办建议</summary>
        <label>标题 <input value={suggestionTitle} onChange={event => setSuggestionTitle(event.target.value)} maxLength={160} /></label>
        <label>建议与依据 <textarea value={suggestionBody} onChange={event => setSuggestionBody(event.target.value)} rows={5} maxLength={4000} /></label>
        {(!suggestionBasis || suggestionSourceChanged) && <div className="project-progress-actions">
          {suggestionSourceChanged && <span role="status">仓库或数据权限已变化，请重新核对建议依据。</span>}
          <button className="button" type="button" disabled={busy || !observationsMatchSource} onClick={seedSuggestion}>按当前数据拟建议</button>
        </div>}
        <button className="button button-primary" type="button"
          disabled={busy || !suggestionBasis || suggestionSourceChanged || !suggestionTitle.trim() || !suggestionBody.trim() || !onOpenSuggestionHandoff}
          onClick={openSuggestionHandoff}>打开项目交办</button>
      </details>
    </>}
  </section>;
}
