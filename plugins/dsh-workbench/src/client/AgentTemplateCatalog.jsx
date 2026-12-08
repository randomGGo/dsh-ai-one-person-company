import React, { useEffect, useRef, useState } from 'react';
import { BUILTIN_AGENT_PRESETS } from '../shared/agent-preset-catalog.mjs';
import { validateAgentPreset } from '../shared/agent-preset.mjs';
import { readWithDeadline } from './workspace-read.mjs';

const readFailure = (action, error) => error?.name === 'TimeoutError'
  ? `${action}超过 15 秒，已有内容已保留。可以在原处重试。`
  : `${action}失败，未改变已有预览或查询结果。${templateError(error)}`;

const templateError = (error) => ({
  'agent-template-version-conflict': '这个版本已有不同内容。请增加版本号，旧模板不会被覆盖。',
  'agent-template-version-must-increase': '请使用比已保存版本更大的版本号。',
  'agent-template-preview-stale': '模板内容已变化，请刷新目录后重新选择。',
  'agent-template-version-not-found': '找不到这个模板版本，请刷新目录后重新选择。',
  'agent-template-owner-required': '仅用户本人可以管理本机模板；没有授予人事 Agent 自动创建权限。',
  'agent-template-registry-full': '本机模板版本已达到当前容量上限，未覆盖或删除已有模板。',
}[error?.message] || error?.message || '模板操作失败。');

const rejectedSaves = new Set(['agent-template-version-conflict', 'agent-template-version-must-increase',
  'agent-template-owner-required', 'agent-template-registry-full', 'agent-template-invalid-input',
  'agent-template-invalid-reference', 'agent-template-builtin-read-only', 'agent-template-invalid-v1-package']);
const templateVersion = ({ templateId, version }) => `${templateId} v${version}`;

const fallbackTemplates = BUILTIN_AGENT_PRESETS.map(({ key, version, preset }) => ({
  templateId: `builtin:${key}`, version, name: preset.profile.name,
  description: preset.profile.description, source: { kind: 'builtin' }, preset,
}));

export function AgentTemplateCatalog({ api, profile, busy, onBusyChange, onPreview, application = false }) {
  const [items, setItems] = useState(() => typeof api?.listAgentTemplates === 'function' && typeof api?.previewAgentTemplate === 'function' ? [] : fallbackTemplates);
  const [nextAfterId, setNextAfterId] = useState(null);
  const [history, setHistory] = useState(null);
  const [pending, setPending] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  const [appliedFilter, setAppliedFilter] = useState({ query: '', source: 'all' });
  const openedOnce = useRef(false);
  const operationBusy = useRef(false);
  const focusSource = useRef(null);
  const restoreFocus = useRef(false);
  const [feedback, setFeedback] = useState(null);
  const [templateKey, setTemplateKey] = useState('');
  const [version, setVersion] = useState('1');
  const [saveRecovery, setSaveRecovery] = useState(null);
  const sequence = useRef(0);
  const available = typeof api?.listAgentTemplates === 'function' && typeof api?.previewAgentTemplate === 'function';
  useEffect(() => () => {
    sequence.current += 1;
    focusSource.current = null;
    restoreFocus.current = false;
    onBusyChange?.(false);
  }, [onBusyChange]);
  useEffect(() => {
    if (pending || busy || !focusSource.current) return;
    const source = focusSource.current;
    focusSource.current = null;
    const shouldRestore = restoreFocus.current;
    restoreFocus.current = false;
    if (shouldRestore && source.isConnected && !source.disabled && typeof document !== 'undefined'
      && (document.activeElement === document.body || document.activeElement === source)) {
      source.focus({ preventScroll: true });
    }
  }, [busy, pending]);
  const run = async (action, area, restoreOnSuccess = true) => {
    if (operationBusy.current || busy) return;
    operationBusy.current = true;
    const current = ++sequence.current;
    focusSource.current = typeof document === 'undefined' ? null : document.activeElement;
    restoreFocus.current = false;
    setPending(true); onBusyChange?.(true);
    setFeedback({ area, state: 'pending', text: '正在处理模板，请稍候…' });
    try {
      const result = await action(() => current === sequence.current);
      if (current === sequence.current) {
        restoreFocus.current = restoreOnSuccess;
        setFeedback(result ? { area, state: 'success', text: result } : null);
      }
    }
    catch (error) {
      if (current === sequence.current) {
        restoreFocus.current = true;
        setFeedback({ area, state: 'error', text: templateError(error) });
      }
    }
    finally { if (current === sequence.current) { operationBusy.current = false; setPending(false); onBusyChange?.(false); } }
  };
  const load = (append = false, filter = append ? appliedFilter : { query: query.trim(), source }) => run(async (active) => {
    let result;
    try { result = await readWithDeadline(() => api.listAgentTemplates({ afterId: append ? nextAfterId : '', limit: 50, ...filter })); }
    catch (error) { throw new Error(readFailure('读取模板', error)); }
    if (active()) {
      setItems((old) => append ? [...old, ...result.items] : result.items);
      setNextAfterId(result.nextAfterId); setAppliedFilter(filter); setLoaded(true);
    }
  }, append ? 'more' : 'directory');
  const clearFilter = () => {
    setQuery(''); setSource('all'); void load(false, { query: '', source: 'all' });
  };
  const templateArea = (templateId) => `template:${templateId}`;
  const select = (item) => run(async (active) => {
    const result = item.preset ? item : await readWithDeadline(() => api.previewAgentTemplate({
      templateId: item.templateId, version: item.version, expectedDigest: item.digest,
    })).catch((error) => { throw new Error(readFailure('读取模板预览', error)); });
    if (!item.preset && (result.templateId !== item.templateId || result.version !== item.version || result.digest !== item.digest)) {
      throw new Error('agent-template-preview-stale');
    }
    if (active()) onPreview(result.preset.profile, { kind: result.source?.kind ?? item.source?.kind,
      templateId: item.templateId, version: item.version, digest: result.digest ?? null });
  }, templateArea(item.templateId), false);
  const loadHistory = (templateId, beforeVersion) => run(async (active) => {
    let result;
    try { result = await readWithDeadline(() => api.listAgentTemplateVersions({ templateId, ...(beforeVersion ? { beforeVersion } : {}), limit: 20 })); }
    catch (error) { throw new Error(readFailure('读取模板版本记录', error)); }
    if (active()) setHistory((old) => ({ templateId,
      items: beforeVersion && old?.templateId === templateId ? [...old.items, ...result.items] : result.items,
      nextBeforeVersion: result.nextBeforeVersion }));
  }, templateArea(templateId));
  const register = (input) => run(async (active) => {
    let saved;
    try { saved = await readWithDeadline(() => api.registerAgentTemplate(input)); }
    catch (error) {
      if (!active()) return;
      if (rejectedSaves.has(error?.message)) { setSaveRecovery(null); throw error; }
      setSaveRecovery({ input, retry: typeof api.getAgentTemplate !== 'function' });
      throw new Error('未收到明确的模板保存回执。');
    }
    if (!active()) return;
    if (saved?.templateId !== input.templateId || saved?.version !== input.version) {
      setSaveRecovery({ input, retry: typeof api.getAgentTemplate !== 'function' });
      throw new Error('保存回执的模板编号或版本不一致。');
    }
    setSaveRecovery(null);
    return `已保存 ${templateVersion(input)}。可刷新目录查看。`;
  }, 'save');
  const confirmSave = (input) => run(async (active) => {
    const { templateId, version } = input;
    let saved;
    try { saved = await readWithDeadline(() => api.getAgentTemplate({ templateId, version })); }
    catch (error) {
      if (!active()) return;
      if (error?.message !== 'agent-template-version-not-found') throw new Error(readFailure('核对模板保存', error));
      setSaveRecovery({ input, retry: true });
      return `暂未查到 ${templateVersion(input)}。可以用原内容重试。`;
    }
    if (!active()) return;
    const actual = validateAgentPreset(saved?.preset);
    if (saved?.templateId !== templateId || saved?.version !== version || !actual.valid) {
      throw new Error('读回的版本无法核对，请重试核对。');
    }
    setSaveRecovery(null);
    if (JSON.stringify(actual.preset) !== JSON.stringify(input.preset)) throw new Error('agent-template-version-conflict');
    return `已核对 ${templateVersion(input)}，本次模板已保存。可刷新目录查看。`;
  }, 'save');
  const saveCurrentPreview = () => {
    const preset = validateAgentPreset({ schemaVersion: 1, type: 'agent-preset', profile });
    if (!preset.valid) {
      setFeedback({ area: 'save', state: 'error', text: '当前预览不符合 v1 配置包格式。' });
      return;
    }
    void register({ templateId: `local:${templateKey.trim()}`, version: Number(version), preset: preset.preset });
  };
  const feedbackFor = (area) => {
    if (feedback?.area !== area) return null;
    return <p role={feedback.state === 'error' ? 'alert' : 'status'}>{feedback.text}</p>;
  };
  return <details className="agent-skill-public-catalog agent-recommendation agent-template-catalog" aria-label="Agent 模板目录" onToggle={(event) => {
    if (event.currentTarget.open && available && !openedOnce.current && !busy && !operationBusy.current) {
      openedOnce.current = true; void load();
    }
  }}>
    <summary>{application ? '选择此 Agent 的模板版本' : '从模板创建 Agent'}</summary>
    {!application && <><p className="agent-template-intro">选一个模板，预览后可修改，再保存为 AI 成员。</p>
    <p className="agent-template-boundary">查看模板不会新增成员、授予权限或启动任务。</p></>}
    {available ? <button className="button" type="button" disabled={busy || pending} onClick={() => { void load(); }}>刷新模板列表</button>
      : <p>这里只显示内置模板。你可以导入 v1 配置包查看，但不能保存自定义模板。</p>}
    {available && <form className="agent-organization-catalog-editor agent-template-search" aria-label="查找 Agent 模板" onSubmit={(event) => { event.preventDefault(); void load(); }}>
      <label className="agent-template-query">模板名称或用途<input value={query} maxLength={120} disabled={busy || pending} placeholder="例如：审核、视觉测试" onChange={(event) => setQuery(event.target.value)} /></label>
      <label className="agent-template-source">模板来源<select value={source} disabled={busy || pending} onChange={(event) => setSource(event.target.value)}>
        <option value="all">全部来源</option><option value="builtin">内置模板</option><option value="local">我的模板</option>
      </select></label>
      <div className="agent-management-actions agent-template-search-actions"><button className="button button-primary" type="submit" disabled={busy || pending}>查找模板</button>
        <button className="button" type="button" disabled={busy || pending} onClick={clearFilter}>清空筛选</button></div>
    </form>}
    {feedbackFor('directory')}
    {available && loaded && <p aria-label="当前模板筛选">当前结果：{appliedFilter.query ? `“${appliedFilter.query}”` : '所有名称和用途'} · {{ all: '全部来源', builtin: '内置模板', local: '我的模板' }[appliedFilter.source]} · 已显示 {items.length} 个模板{nextAfterId ? '，还有更多' : ''}。</p>}
    {available && loaded && items.length === 0 && <p>没有找到匹配的模板。可以换个关键词或清空筛选；已选预览不会被清除。</p>}
    {available && !loaded && !pending && feedback?.state !== 'error' && <p>展开时读取本机模板，也可点击刷新；不会联网或调用模型。</p>}
    {items.map((item) => <div className="agent-organization-catalog-row agent-template-result" key={item.templateId}>
      <span><b>{item.name}</b><small>{item.description}</small><small>{item.source.kind === 'builtin' ? '内置' : '本机自定义'} · v{item.version}</small></span>
      <button className="button" type="button" aria-label={`预览模板：${item.name}`} disabled={busy || pending} onClick={() => { void select(item); }}>预览模板</button>
      {typeof api?.listAgentTemplateVersions === 'function' && <button className="button" type="button"
        aria-label={`版本记录：${item.name}`} aria-expanded={history?.templateId === item.templateId} disabled={busy || pending} onClick={() => {
          if (history?.templateId === item.templateId) setHistory(null);
          else void loadHistory(item.templateId);
        }}>版本记录</button>}
      {history?.templateId === item.templateId && <section className="agent-template-history" aria-label={`${item.name} 的版本记录`}>
        <p>依次预览同一模板的两个版本，可查看哪些字段有变化。</p>
        {history.items.length ? <ul>{history.items.map(version => <li key={version.version}>
          <button className="text-link" type="button" aria-label={`预览 v${version.version}：${item.name}`} disabled={busy || pending}
            onClick={() => { void select(version); }}>预览 v{version.version}</button>
        </li>)}</ul> : <p>没有可读取的版本记录。</p>}
        {history.nextBeforeVersion && <button className="button" type="button" disabled={busy || pending}
          onClick={() => { void loadHistory(item.templateId, history.nextBeforeVersion); }}>查看更早版本</button>}
      </section>}
      {feedback?.area === templateArea(item.templateId) && <div className="agent-template-feedback" style={{ flex: '1 0 100%', minWidth: 0 }}>
        {feedbackFor(templateArea(item.templateId))}
      </div>}
    </div>)}
    {nextAfterId && <button className="button" type="button" disabled={busy || pending} onClick={() => { void load(true); }}>加载更多模板</button>}
    {feedbackFor('more')}
    {(profile || saveRecovery) && typeof api?.registerAgentTemplate === 'function' && <details className="agent-template-save">
      <summary>保存为我的模板（可选）</summary>
      <fieldset className="agent-organization-catalog-editor">
      <legend>保存当前预览</legend>
      <p>“{saveRecovery?.input.preset.profile.name ?? profile.name}”的成员身份、模型、工作区和权限留在本机。同编号、同版本不可覆盖。</p>
      <label>模板编号（英文/数字）<input value={templateKey} maxLength={74} disabled={busy || pending || Boolean(saveRecovery)} placeholder="例如 software-review" onChange={(event) => setTemplateKey(event.target.value)} /></label>
      <label>模板版本<input type="number" min="1" max="1000000" step="1" value={version} disabled={busy || pending || Boolean(saveRecovery)} onChange={(event) => setVersion(event.target.value)} /></label>
      {saveRecovery && <p>{templateVersion(saveRecovery.input)} 的保存结果待核对。</p>}
      <button className="button" type="button" disabled={busy || pending || (!saveRecovery
        && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(templateKey.trim()) || !Number.isSafeInteger(Number(version)) || Number(version) < 1 || Number(version) > 1000000))}
      onClick={() => {
        if (!saveRecovery) saveCurrentPreview();
        else if (saveRecovery.retry) void register(saveRecovery.input);
        else void confirmSave(saveRecovery.input);
      }}>{saveRecovery ? (saveRecovery.retry ? '重试原保存' : '核对模板保存') : '保存到模板库'}</button>
      {feedbackFor('save')}
    </fieldset>
    </details>}
    {!application && typeof api?.registerAgentTemplate === 'function' && <p>想添加自己的模板？导入 Agent 配置包并预览，再点“保存为我的模板”。</p>}
  </details>;
}
