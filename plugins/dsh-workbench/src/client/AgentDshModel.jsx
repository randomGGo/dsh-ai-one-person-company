import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { readWithDeadline } from './workspace-read.mjs';

const pairKey = (value) => value ? JSON.stringify([value.provider, value.model]) : '';
const pairLabel = (group, model) => `${group.name} · ${model.name}`;

const readError = (error) => ({
  'dsh-model-catalog-unavailable': 'DSH 模型目录暂不可用。',
  'agent-model-selection-unavailable': '无法读取此 Agent 已保存的模型选择。',
  'agent-unavailable': '此 Agent 已停用或删除，无法读取模型设置。',
}[error?.message] || '无法读取 DSH 模型设置。');

const readLabels = {
  open: '读取 DSH 模型设置',
  retry: '读取 DSH 模型设置',
  refresh: '刷新 DSH 模型列表',
  reload: '重新载入已保存选择',
};

export function AgentDshModel({ adapter, agentId, agentName, busy, onDraftStatusChange }) {
  const [catalog, setCatalog] = useState(null);
  const [savedSelection, setSavedSelection] = useState(null);
  const [draftKey, setDraftKey] = useState('');
  const [search, setSearch] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [focusedOptionKey, setFocusedOptionKey] = useState(null);
  const pickerId = useId();
  const triggerRef = useRef(null);
  const pickerRef = useRef(null);
  const searchRef = useRef(null);
  const readController = useRef(null);
  const restoreReadFocus = useRef(false);
  const [readAction, setReadAction] = useState('open');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [readIssue, setReadIssue] = useState('');
  const [selectionConflict, setSelectionConflict] = useState(false);
  const dirty = draftKey !== pairKey(savedSelection);
  const draftStatus = saving ? 'saving' : dirty ? 'dirty' : null;
  useLayoutEffect(() => { onDraftStatusChange?.('dsh', draftStatus); }, [onDraftStatusChange, draftStatus]);
  useLayoutEffect(() => () => { onDraftStatusChange?.('dsh', null); }, [onDraftStatusChange]);

  const readSettings = useCallback(async (action, expectedSelection) => {
    if (!agentId || readController.current) return;
    const controller = new AbortController();
    readController.current = controller;
    setReadAction(action);
    setReadIssue('');
    setNotice('');
    try {
      const [available, assigned] = await readWithDeadline(
        () => Promise.all([adapter.listDshAgentModels(), adapter.getDshAgentModel(agentId)]), controller,
      );
      if (readController.current !== controller) return;
      const selection = assigned?.selection ?? null;
      setCatalog((current) => available.available || !current ? available : {
        ...available, default: current.default, groups: current.groups, retained: current.available || current.retained,
      });
      if (action === 'refresh') {
        if (pairKey(selection) !== pairKey(expectedSelection)) {
          setSelectionConflict(true);
          setNotice('此 Agent 的已保存选择已在其他位置更新。草稿已保留，重新载入后才能继续保存。');
        } else if (available.available) {
          setNotice('DSH 模型列表已刷新。');
        }
      } else if (action !== 'reload' || available.available) {
        setSavedSelection(selection);
        setDraftKey(pairKey(selection));
        setSelectionConflict(false);
      }
    } catch (error) {
      if (readController.current === controller) {
        setReadIssue(error?.name === 'TimeoutError' ? `${readLabels[action]}超过 15 秒，请在原处重试。` : readError(error));
      }
    } finally {
      if (readController.current === controller) {
        readController.current = null;
        setReadAction('');
      }
    }
  }, [adapter, agentId]);

  useEffect(() => {
    setCatalog(null);
    setPickerOpen(false);
    restoreReadFocus.current = false;
    void readSettings('open');
    return () => {
      const pending = readController.current;
      readController.current = null;
      pending?.abort();
    };
  }, [readSettings]);

  useEffect(() => {
    if (readAction || !restoreReadFocus.current) return;
    restoreReadFocus.current = false;
    if (document.activeElement === document.body) triggerRef.current?.focus();
  }, [readAction]);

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
  const firstResultKey = searchTerms.length ? matchingKeys.values().next().value : undefined;
  const tabbableOptionKey = focusedOptionKey ?? (matchingKeys.has(draftKey) ? draftKey : (firstResultKey ?? ''));
  const draftModel = models.find(({ key }) => key === draftKey);
  const draftLabel = draftModel ? pairLabel(draftModel.group, draftModel.model)
    : draftKey ? `${JSON.parse(draftKey).join('/')}（${catalog?.available ? '当前不可用' : '暂未核对'}）` : '跟随 DSH 默认';
  const savedModel = models.find(({ key }) => key === pairKey(savedSelection));
  const savedModelLabel = savedSelection
    ? savedModel ? pairLabel(savedModel.group, savedModel.model)
      : `${savedSelection.provider}/${savedSelection.model}（${catalog?.available ? '当前不可用' : '暂未核对'}）`
    : '跟随 DSH 默认';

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
    const scrolled = (event) => {
      if (popup.contains(event.target)) return;
      const anchor = triggerRef.current.getBoundingClientRect();
      if (anchor.top !== trigger.top || anchor.left !== trigger.left) close();
    };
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
    if (event.nativeEvent.isComposing) return;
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

  const readBlocked = busy || saving || Boolean(readAction);
  const runRead = (action, event) => {
    if (readBlocked || readController.current) return;
    restoreReadFocus.current = document.activeElement === event.currentTarget;
    void readSettings(action, savedSelection);
  };

  const save = async () => {
    setSaving(true);
    setReadIssue('');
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
      if (error?.message === 'agent-model-selection-conflict') setSelectionConflict(true);
      const messages = {
        'dsh-model-catalog-unavailable': 'DSH 模型目录暂不可用；请刷新列表后重试。',
        'dsh-model-selection-unavailable': '此模型已不在 DSH 列表中，请刷新并选择可用模型。',
        'agent-model-selection-conflict': '此 Agent 的模型设置已在其他位置更新。草稿已保留，请重新载入已保存选择。',
        'agent-unavailable': '此 Agent 已停用或删除，无法更改模型设置。',
      };
      setNotice(messages[error?.message] || '保存失败，请刷新列表后重试。');
    } finally { setSaving(false); }
  };

  if (!agentId) return null;
  const staleSelection = catalog?.available && savedSelection && !selectedAvailable;
  return <section className="agent-local-text-model" aria-label={`${agentName} 的 DSH 模型设置`}>
    <h4>DSH 大模型</h4>
    <p className="note">更改仅用于后续任务；已有会话沿用原配置。</p>
    {!catalog ? (readAction !== 'open' && <button type="button" className="button" aria-disabled={readBlocked}
      onClick={(event) => runRead('retry', event)}>重试读取模型设置</button>) : <>
      <p>DSH 默认：<span title={catalog?.default ? `${catalog.default.provider}/${catalog.default.model}` : undefined}>{catalog.available ? defaultLabel : catalog.retained ? `${defaultLabel}（上次读取）` : '暂不可核对'}</span></p>
      {!readIssue && !readAction && <p className="agent-model-connection-status">此 Agent 已选择：<span title={savedSelection ? `${savedSelection.provider}/${savedSelection.model}` : undefined}>{savedModelLabel}</span>。工作台暂无连接检查记录。</p>}
      {!catalog.available && <p role="alert">{catalog.error || 'DSH 模型目录暂不可用。'}{catalog.retained && ' 上次读取的列表仍可查看，刷新成功后才能保存指定模型。'}</p>}
      {catalog?.available && models.length === 0 && <p>DSH 当前没有可选模型。</p>}
      {catalog.available && !draftKey && !catalog.default && <p role="status">DSH 默认模型尚未设置。{models.length > 0
        ? '可为此 Agent 选择列表中的模型，或到 DSH 模型设置配置默认模型后，回来刷新列表。'
        : '可以先保存成员资料。需要执行任务时，请到 DSH 模型设置配置模型，再回来刷新列表。'}</p>}
      <div className="agent-model-selection"><span>此 Agent 使用</span>
        <button ref={triggerRef} className="button agent-model-trigger" type="button" disabled={readBlocked}
          aria-label={`此 Agent 使用：${draftLabel}`} aria-haspopup="dialog" aria-expanded={pickerOpen} aria-controls={pickerId}
          onClick={() => { setSearch(''); setPickerOpen(!pickerOpen); }}>
          <span>{draftLabel}</span><span aria-hidden="true">⌄</span>
        </button>
      </div>
      <div ref={pickerRef} id={pickerId} popover="auto" role="dialog" aria-label="选择 DSH 大模型" className="agent-model-popup" onKeyDown={navigatePicker}
        onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPickerOpen(false);
        }}>
        <input ref={searchRef} className="agent-model-search" type="search" aria-label="搜索大模型" placeholder="搜索模型…"
          value={search} onFocus={() => setFocusedOptionKey(null)} onChange={(event) => setSearch(event.target.value)} />
        <p className="agent-model-search-status" role="status">{searchTerms.length > 0 && (matchingKeys.size
          ? `找到 ${matchingKeys.size} 个匹配模型。` : '没有匹配的模型，请换个名称或清空搜索。')}</p>
        <div className="agent-model-options" role="listbox" aria-label="DSH 大模型">
          <button type="button" role="option" aria-selected={!draftKey} tabIndex={tabbableOptionKey === '' ? 0 : -1}
            onFocus={() => setFocusedOptionKey('')} onClick={() => choose('')}>
            <span>跟随 DSH 默认</span><span aria-hidden="true">{!draftKey ? '✓' : ''}</span>
          </button>
          {matchingGroups.map((group) => <div role="group" aria-label={group.name} key={group.id}>
            <div className="agent-model-provider">{group.name}</div>
            {group.models.map((model) => {
              const value = pairKey({ provider: group.id, model: model.id });
              return <button key={value} type="button" role="option" data-model-option="" aria-selected={value === draftKey}
                tabIndex={tabbableOptionKey === value ? 0 : -1} title={`${group.id}/${model.id}`}
                onFocus={() => setFocusedOptionKey(value)} onClick={() => choose(value)}>
                <span>{model.name}</span><span aria-hidden="true">{value === draftKey ? '✓' : ''}</span>
              </button>;
            })}
          </div>)}
        </div>
      </div>
      {staleSelection && <p role="alert">已保存的模型已不在 DSH 当前目录中。请重新选择可用模型，或改为跟随 DSH 默认。</p>}
      {catalog.available && dirty && draftKey && !draftModel && <p role="alert">草稿中的模型已不在 DSH 当前目录中。请选择可用模型，或放弃本次模型更改。</p>}
      {dirty && <p>有未保存的更改。</p>}
      <div className="button-row"><button className="button button-primary" type="button" disabled={readBlocked || selectionConflict || (draftKey && (!catalog?.available || !models.some(({ key }) => key === draftKey))) || !dirty} onClick={save}>保存模型偏好</button>
      {selectionConflict && <button className="button" type="button" aria-disabled={readBlocked}
        onClick={(event) => runRead('reload', event)}>重新载入已保存选择</button>}
      <button className="button" type="button" aria-disabled={readBlocked}
        onClick={(event) => runRead('refresh', event)}>刷新 DSH 模型列表</button>
      {dirty && <button className="button" type="button" disabled={readBlocked} onClick={() => {
        setDraftKey(pairKey(savedSelection));
        triggerRef.current?.focus();
      }}>放弃模型更改</button>}</div>
    </>}
    {readIssue && <p className="notice notice-error" role="alert">{readIssue}</p>}
    <p className="agent-model-read-status" role="status">{readAction ? `正在${readLabels[readAction]}…` : saving ? '正在保存模型偏好…' : notice}</p>
  </section>;
}
