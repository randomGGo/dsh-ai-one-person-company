import React, { useEffect, useId, useRef, useState } from 'react';

const pairKey = (value) => value ? JSON.stringify([value.provider, value.model]) : '';
const pairLabel = (group, model) => `${group.name} · ${model.name}`;

const readError = (error) => ({
  'dsh-model-catalog-unavailable': 'DSH 模型目录暂不可用。',
  'agent-model-selection-unavailable': '无法读取此 Agent 已保存的模型选择。',
  'agent-unavailable': '此 Agent 已停用或删除，无法读取模型设置。',
}[error?.message] || '无法读取 DSH 模型设置。');

export function AgentDshModel({ adapter, agentId, agentName, busy }) {
  const [catalog, setCatalog] = useState(null);
  const [savedSelection, setSavedSelection] = useState(null);
  const [draftKey, setDraftKey] = useState('');
  const [search, setSearch] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerId = useId();
  const triggerRef = useRef(null);
  const pickerRef = useRef(null);
  const searchRef = useRef(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState('');
  const [selectionConflict, setSelectionConflict] = useState(false);

  useEffect(() => {
    let current = true;
    setPickerOpen(false);
    setLoading(true);
    setLoadError('');
    setNotice('');
    Promise.all([adapter.listDshAgentModels(), adapter.getDshAgentModel(agentId)]).then(([available, assigned]) => {
      if (!current) return;
      const selection = assigned?.selection ?? null;
      setCatalog(available);
      setSavedSelection(selection);
      setDraftKey(pairKey(selection));
      setSearch('');
      setPickerOpen(false);
      setSelectionConflict(false);
    }).catch((error) => { if (current) setLoadError(readError(error)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [adapter, agentId]);

  const groups = Array.isArray(catalog?.groups) ? catalog.groups : [];
  const models = groups.flatMap((group) => group.models.map((model) => ({ group, model, key: pairKey({ provider: group.id, model: model.id }) })));
  const selectedAvailable = !savedSelection || models.some(({ key }) => key === pairKey(savedSelection));
  const defaultModel = catalog?.default && models.find(({ key }) => key === pairKey(catalog.default));
  const defaultLabel = defaultModel ? pairLabel(defaultModel.group, defaultModel.model) : catalog?.default ? '目录暂未列出' : '未设置';
  const searchTerms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matchingGroups = groups.map((group) => ({ ...group, models: group.models.filter((model) => {
    const name = `${model.name} ${model.id}`.toLowerCase();
    return searchTerms.every((term) => name.includes(term));
  }) })).filter((group) => group.models.length > 0);
  const matchingKeys = new Set(matchingGroups.flatMap((group) => group.models.map((model) => pairKey({ provider: group.id, model: model.id }))));
  const draftModel = models.find(({ key }) => key === draftKey);
  const draftLabel = draftModel ? pairLabel(draftModel.group, draftModel.model)
    : draftKey ? `${JSON.parse(draftKey).join('/')}（当前不可用）` : '跟随 DSH 默认';

  useEffect(() => {
    const popup = pickerRef.current;
    if (!popup || !pickerOpen) return;
    const trigger = triggerRef.current.getBoundingClientRect();
    const textSize = Number.parseFloat(window.getComputedStyle(popup).fontSize);
    const width = Math.min(Math.max(360, Math.round(textSize * 22)), window.innerWidth - 24);
    const below = window.innerHeight - trigger.bottom - 12;
    Object.assign(popup.style, { width: `${width}px`, left: `${Math.max(12, Math.min(trigger.left, window.innerWidth - width - 12))}px`,
      maxHeight: `${Math.min(420, Math.max(below, trigger.top - 12))}px`, top: '0px' });
    const close = () => setPickerOpen(false);
    const toggled = (event) => { if (event.newState === 'closed' && !popup.matches(':popover-open')) close(); };
    const scrolled = (event) => { if (!popup.contains(event.target)) close(); };
    popup.addEventListener('toggle', toggled);
    popup.showPopover();
    const height = popup.getBoundingClientRect().height;
    popup.style.top = `${below >= height ? trigger.bottom + 6 : Math.max(12, trigger.top - height - 6)}px`;
    const list = popup.querySelector('[role="listbox"]');
    const selected = list.querySelector('[aria-selected="true"]');
    if (selected) list.scrollTop += Math.max(0, selected.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom);
    searchRef.current?.focus({ preventScroll: true });
    window.addEventListener('resize', close);
    window.addEventListener('scroll', scrolled, true);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', scrolled, true);
      popup.removeEventListener('toggle', toggled);
      if (popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [pickerOpen]);

  const choose = (key) => {
    setDraftKey(key);
    setPickerOpen(false);
    triggerRef.current?.focus();
  };
  const navigatePicker = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setPickerOpen(false);
      triggerRef.current?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const rows = [...pickerRef.current.querySelectorAll('[role="option"]')];
      const current = rows.indexOf(document.activeElement);
      const next = current < 0 ? (event.key === 'ArrowDown' ? 0 : rows.length - 1)
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows[next]?.focus();
      rows[next]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && event.target === searchRef.current) {
      event.preventDefault();
      pickerRef.current.querySelector(searchTerms.length ? '[data-model-option]' : '[aria-selected="true"]')?.click();
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    setNotice('');
    try {
      const [available, assigned] = await Promise.all([adapter.listDshAgentModels(), adapter.getDshAgentModel(agentId)]);
      const latestSelection = assigned?.selection ?? null;
      setCatalog(available);
      if (pairKey(latestSelection) !== pairKey(savedSelection)) {
        setSelectionConflict(true);
        setNotice('此 Agent 的已保存选择已在其他位置更新。草稿已保留；重新载入后才能继续保存。');
      } else {
        setNotice('DSH 模型列表已刷新，未保存的草稿已保留。');
      }
    } catch (error) {
      setNotice(readError(error));
    } finally { setRefreshing(false); }
  };

  const reloadSelection = async () => {
    setLoading(true);
    setLoadError('');
    setNotice('');
    try {
      const [available, assigned] = await Promise.all([adapter.listDshAgentModels(), adapter.getDshAgentModel(agentId)]);
      const selection = assigned?.selection ?? null;
      setCatalog(available);
      setSavedSelection(selection);
      setDraftKey(pairKey(selection));
      setSelectionConflict(false);
    } catch (error) {
      setLoadError(readError(error));
    } finally { setLoading(false); }
  };

  const save = async () => {
    setSaving(true);
    setNotice('');
    const chosen = draftKey ? models.find(({ key }) => key === draftKey) : null;
    const selection = draftKey && chosen ? { provider: chosen.group.id, model: chosen.model.id } : null;
    try {
      const next = await adapter.setDshAgentModel({ agentId, expectedSelection: savedSelection, selection });
      setSavedSelection(next?.selection ?? null);
      setDraftKey(pairKey(next?.selection ?? null));
      setSelectionConflict(false);
      setNotice('DSH 模型偏好已保存。');
    } catch (error) {
      const messages = {
        'dsh-model-catalog-unavailable': 'DSH 模型目录暂不可用；请刷新列表后重试。',
        'dsh-model-selection-unavailable': '此模型已不在 DSH 列表中，请刷新并选择可用模型。',
        'agent-model-selection-conflict': '此 Agent 的模型设置已在其他位置更新；请重新载入已保存选择。',
        'agent-unavailable': '此 Agent 已停用或删除，无法更改模型设置。',
      };
      setNotice(messages[error?.message] || '保存失败，请刷新列表后重试。');
    } finally { setSaving(false); }
  };

  if (!agentId) return null;
  const staleSelection = savedSelection && !selectedAvailable;
  const dirty = draftKey !== pairKey(savedSelection);
  return <section className="agent-local-text-model" aria-label={`${agentName} 的 DSH 模型设置`}>
    <h4>DSH 大模型</h4>
    <p className="note">更改仅用于后续任务；已有会话沿用原配置。</p>
    {loading ? <p role="status">正在读取 DSH 模型设置…</p> : loadError ? <p role="alert">{loadError}</p> : <>
      <p>DSH 默认：<span title={catalog?.default ? `${catalog.default.provider}/${catalog.default.model}` : undefined}>{catalog?.available ? defaultLabel : '暂不可核对（目录不可用）'}</span> · 当前保存：{savedSelection ? <>指定 <span title={`${savedSelection.provider}/${savedSelection.model}`}>{models.find(({ key }) => key === pairKey(savedSelection)) ? pairLabel(models.find(({ key }) => key === pairKey(savedSelection)).group, models.find(({ key }) => key === pairKey(savedSelection)).model) : `${savedSelection.provider}/${savedSelection.model}`}</span></> : '跟随默认'}</p>
      {!catalog?.available && <p role="alert">{catalog?.error || 'DSH 模型目录暂不可用。'}</p>}
      {catalog?.available && models.length === 0 && <p>DSH 当前没有可选模型。</p>}
      <div className="agent-model-selection"><span>此 Agent 使用</span>
        <button ref={triggerRef} className="button agent-model-trigger" type="button" disabled={busy || saving || refreshing}
          aria-label={`此 Agent 使用：${draftLabel}`} aria-haspopup="dialog" aria-expanded={pickerOpen} aria-controls={pickerId}
          onClick={() => { setSearch(''); setPickerOpen(!pickerOpen); }}>
          <span>{draftLabel}</span><span aria-hidden="true">⌄</span>
        </button>
      </div>
      <div ref={pickerRef} id={pickerId} popover="auto" role="dialog" aria-label="选择 DSH 大模型" className="agent-model-popup" onKeyDown={navigatePicker}>
        <input ref={searchRef} className="agent-model-search" type="search" aria-label="搜索大模型" placeholder="搜索模型…"
          value={search} onChange={(event) => setSearch(event.target.value)} />
        <p className="agent-model-search-status" role="status">{searchTerms.length > 0 && (matchingKeys.size
          ? `找到 ${matchingKeys.size} 个匹配模型。` : '没有匹配的模型，请换个名称或清空搜索。')}</p>
        <div className="agent-model-options" role="listbox" aria-label="DSH 大模型">
          <button type="button" role="option" aria-selected={!draftKey} onClick={() => choose('')}>
            <span>跟随 DSH 默认</span><span aria-hidden="true">{!draftKey ? '✓' : ''}</span>
          </button>
          {matchingGroups.map((group) => <div role="group" aria-label={group.name} key={group.id}>
            <div className="agent-model-provider">{group.name}</div>
            {group.models.map((model) => {
              const value = pairKey({ provider: group.id, model: model.id });
              return <button key={value} type="button" role="option" data-model-option="" aria-selected={value === draftKey}
                title={`${group.id}/${model.id}`} onClick={() => choose(value)}>
                <span>{model.name}</span><span aria-hidden="true">{value === draftKey ? '✓' : ''}</span>
              </button>;
            })}
          </div>)}
        </div>
      </div>
      {staleSelection && <p role="alert">已保存的模型已不在 DSH 当前目录中。请重新选择可用模型，或改为跟随 DSH 默认。</p>}
      {dirty && <p>有未保存的更改。</p>}
      <div className="button-row"><button className="button button-primary" type="button" disabled={busy || saving || refreshing || loading || selectionConflict || (draftKey && (!catalog?.available || !models.some(({ key }) => key === draftKey))) || !dirty} onClick={save}>保存模型偏好</button>
      {selectionConflict && <button className="button" type="button" disabled={busy || saving || refreshing} onClick={reloadSelection}>重新载入已保存选择</button>}
      <button className="button" type="button" disabled={busy || saving || refreshing || loading} onClick={refresh}>{refreshing ? '正在刷新…' : '刷新 DSH 模型列表'}</button></div>
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
