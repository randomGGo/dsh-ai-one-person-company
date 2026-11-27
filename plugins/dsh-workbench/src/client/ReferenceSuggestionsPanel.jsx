import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { REFERENCE_SUGGESTION_PAGE_SIZE as PAGE_SIZE, REFERENCE_SUGGESTION_STATUSES as STATUSES } from '../shared/reference-suggestions.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { cardSelectionContexts } from './workspace-navigation.mjs';

const ERROR_LABELS = {
  'reference-suggestion-invalid': '请核对标题、证据和反馈是否完整。',
  'reference-suggestion-source-invalid': '请核对公开 HTTPS 链接或当前档案中可查看的 Markdown 文件路径。链接可带章节锚点，请去除查询参数。',
  'reference-suggestion-archive-changed': '档案绑定已变化，请核对当前档案位置后再保存。',
  'reference-suggestion-card-archived': '这张卡片已归档。填写内容已保留，请选择在用卡片，或恢复原卡片后再保存。',
  'reference-suggestion-card-unavailable': '业务卡片已不可用。',
  'reference-suggestion-not-found': '参考建议已不可用。',
  'reference-suggestions-owner-required': '只有工作台负责人可以登记参考建议和反馈。',
  'reference-suggestion-version-changed': '这条建议已有新反馈，请核对最新记录后再保存。',
};

export function ReferenceSuggestionsPanel(props) {
  const [visited, setVisited] = useState(false);
  return <details className="todo-handoff-fold" onToggle={(event) => {
    if (event.target === event.currentTarget && event.currentTarget.open) setVisited(true);
  }}>
    <summary>参考建议与采纳反馈</summary>
    {visited && <ReferenceSuggestionsBody {...props} />}
  </details>;
}

function ReferenceSuggestionsBody({ adapter, cards, archiveBindingId, busy, onOpenArchive, formatDate }) {
  const [filterCardId, setFilterCardId] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [offset, setOffset] = useState(0);
  const [pagingUsed, setPagingUsed] = useState(false);
  const [reload, setReload] = useState(0);
  const [list, setList] = useState({ loading: true, items: [], hasMore: false, error: '' });
  const [selected, setSelected] = useState(null);
  const [feedbackNeedsRefresh, setFeedbackNeedsRefresh] = useState(false);
  const [feedbackRecovery, setFeedbackRecovery] = useState(null);
  const [feedbackError, setFeedbackError] = useState('');
  const [sourceKind, setSourceKind] = useState('public');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const detailTitle = useRef(null);
  const feedbackButton = useRef(null);
  const locked = busy || saving;
  const availableCards = useMemo(() => cards.filter((card) => !card.deletedAt && !card.archivedAt), [cards]);
  const cardContexts = useMemo(() => cardSelectionContexts(availableCards, { showProject: true }), [availableCards]);
  const optionLabel = (card) => [cardContexts.get(card.id), card.title].filter(Boolean).join(' · ');
  const canGoBack = !locked && !list.loading && offset > 0;
  const canGoForward = !locked && !list.loading && list.hasMore;

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    setList({ loading: true, items: [], hasMore: false, error: '' });
    void readWithDeadline(() => adapter.listReferenceSuggestions({ cardId: filterCardId || null, status: filterStatus || null, offset }), controller)
      .then((page) => { if (current) setList({ ...page, loading: false, error: '' }); })
      .catch((reason) => {
        if (current) setList({ loading: false, items: [], hasMore: false, error: readErrorLabel(reason, '参考建议') });
      });
    return () => { current = false; controller.abort(); };
  }, [adapter, filterCardId, filterStatus, offset, reload]);

  useEffect(() => { detailTitle.current?.focus(); }, [selected?.id]);
  useEffect(() => {
    if (feedbackRecovery && !locked && feedbackButton.current?.ownerDocument.activeElement === feedbackButton.current?.ownerDocument.body) {
      feedbackButton.current?.focus();
    }
  }, [feedbackRecovery, locked]);

  function changePage(nextOffset) {
    setPagingUsed(true);
    setList((old) => ({ ...old, loading: true, error: '' }));
    setOffset(nextOffset);
  }

  async function readSuggestion(id) {
    const latest = await readWithDeadline(() => adapter.listReferenceSuggestions({ id }));
    if (latest.items.length !== 1 || latest.items[0].id !== id) throw new Error('reference-suggestion-not-found');
    return latest.items[0];
  }

  async function refreshSelectedSuggestion(id) {
    setSelected(await readSuggestion(id));
    setFeedbackNeedsRefresh(false);
  }

  async function refreshSuggestions() {
    setReload((value) => value + 1);
    if (!selected || feedbackRecovery) return;
    setSaving(true); setError(''); setNotice('');
    try { await refreshSelectedSuggestion(selected.id); setFeedbackError(''); }
    catch (reason) { setFeedbackNeedsRefresh(true); setError(readErrorLabel(reason, '当前建议')); }
    finally { setSaving(false); }
  }

  async function saveSuggestion(event) {
    event.preventDefault();
    if (locked) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    setSaving(true); setError(''); setNotice('');
    try {
      const { suggestion, duplicate } = await readWithDeadline(() => adapter.createReferenceSuggestion({
        cardId: values.get('cardId'), title: values.get('title'),
        source: { kind: sourceKind, location: values.get('source'), ...(sourceKind === 'archive' ? { bindingId: archiveBindingId } : {}) },
        rationale: values.get('rationale'), evidence: values.get('evidence'), verificationCost: values.get('verificationCost'),
      }));
      setSelected(suggestion);
      setFeedbackNeedsRefresh(false);
      if (suggestion.id !== selected?.id) { setFeedbackRecovery(null); setFeedbackError(''); }
      setFilterCardId(suggestion.cardId); setFilterStatus(''); setOffset(0); setPagingUsed(false);
      setReload((value) => value + 1);
      setNotice(duplicate ? '已打开该卡片下的原建议。原证据和反馈保留。' : '参考建议已保存，等待评估。');
      if (!duplicate) form.reset();
    } catch (reason) {
      setError(reason?.name === 'TimeoutError' || !Object.hasOwn(ERROR_LABELS, reason?.message)
        ? '建议保存尚未确认。填写内容已保留，按原卡片、标题和来源再次保存会回到同一条建议。'
        : errorLabel(reason));
    }
    finally { setSaving(false); }
  }

  function finishFeedback(result, input, form, checked = false) {
    setSelected(result);
    setFeedbackRecovery(null);
    setOffset(0);
    setReload(value => value + 1);
    setNotice(result.revision > input.expectedRevision + 1
      ? `原反馈已登记。此后更新为${STATUSES[result.status]}，可在反馈历史中核对。`
      : `${checked ? '已核对原反馈' : '反馈已保存'} · ${STATUSES[result.status]}`);
    form.reset();
  }

  async function checkFeedback(input, form) {
    const latest = await readSuggestion(input.id);
    if (latest.revision === input.expectedRevision) {
      if (latest.status === input.status && latest.latestFeedback === input.note) {
        finishFeedback(latest, input, form, true);
      } else {
        setFeedbackRecovery({ input, retry: true });
        setFeedbackError('尚未查到原反馈。可按同一决定和理由重试。');
      }
      return;
    }
    if (!Number.isSafeInteger(latest.revision) || latest.revision < input.expectedRevision) throw new Error('reference-feedback-read-unconfirmed');
    const revision = input.expectedRevision + 1;
    const history = await readWithDeadline(() => adapter.listReferenceSuggestionFeedback({ id: input.id, beforeRevision: revision + 1 }));
    const receipt = history.items.find(item => item.revision === revision);
    if (!receipt) throw new Error('reference-feedback-read-unconfirmed');
    if (receipt.status === input.status && receipt.note === input.note) {
      finishFeedback(latest, input, form, true);
    } else {
      setSelected(latest);
      setFeedbackRecovery(null);
      setReload(value => value + 1);
      setFeedbackError('原版次已登记其他反馈。已读回最新状态，你填写的理由仍在，请重新核对处理决定。');
    }
  }

  async function saveFeedback(event) {
    event.preventDefault();
    if (locked || feedbackNeedsRefresh || !selected?.cardAvailable) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const input = feedbackRecovery?.input ?? {
      id: selected.id, expectedRevision: selected.revision, status: values.get('status'), note: String(values.get('note') ?? '').trim(),
    };
    const rechecking = feedbackRecovery && !feedbackRecovery.retry;
    setSaving(true); setFeedbackError(''); setError(''); setNotice('');
    try {
      if (rechecking) await checkFeedback(input, form);
      else {
        const result = await readWithDeadline(() => adapter.recordReferenceSuggestionFeedback(input));
        if (result?.id !== input.id || !Number.isSafeInteger(result.revision) || result.revision < input.expectedRevision
          || (result.revision <= input.expectedRevision + 1 && (result.status !== input.status || result.latestFeedback !== input.note))) {
          throw new Error('reference-feedback-unconfirmed');
        }
        finishFeedback(result, input, form);
      }
    } catch (reason) {
      if (rechecking || reason?.name === 'TimeoutError' || !Object.hasOwn(ERROR_LABELS, reason?.message)) {
        setFeedbackRecovery({ input, retry: false });
        setFeedbackError(rechecking ? '原反馈暂时无法核对，请重试读取。' : '反馈保存尚未确认，请先核对原反馈。');
        return;
      }
      setFeedbackRecovery(null);
      setFeedbackError(errorLabel(reason));
      setReload((value) => value + 1);
      if (reason?.message === 'reference-suggestion-version-changed') {
        setFeedbackNeedsRefresh(true);
        try {
          await refreshSelectedSuggestion(selected.id);
          setFeedbackError('这条建议已有新反馈。已读回最新状态，你填写的理由仍在，请重新核对处理决定。');
        } catch { setFeedbackError('这条建议已有新反馈。请刷新建议并核对最新状态后再保存。'); }
      }
    } finally { setSaving(false); }
  }

  return <div className="handoff-box reference-suggestions-panel">
    <details className="team-workflow-details">
      <summary>记录新建议</summary>
      <form onSubmit={saveSuggestion}>
        <fieldset disabled={locked || !availableCards.length}>
          <legend>建议来源和用途</legend>
          <label>关联业务卡片<select name="cardId" defaultValue="" required>
            <option value="" disabled>选择卡片</option>{availableCards.map((card) => <option key={card.id} value={card.id}>{optionLabel(card)}</option>)}
          </select></label>
          <label>建议标题<input name="title" required maxLength={160} placeholder="例如：为返工保留两轮文件差异" /></label>
          <label>证据来源类型<select value={sourceKind} onChange={(event) => setSourceKind(event.target.value)}>
            <option value="public">公开链接</option><option value="archive" disabled={!archiveBindingId}>已绑定协作档案</option>
          </select></label>
          {sourceKind === 'public'
            ? <label>公开 HTTPS 链接<input key="public" name="source" type="url" required maxLength={1000} /></label>
            : <label>档案内 Markdown 相对路径<input key="archive" name="source" required maxLength={1000} /></label>}
          <label>借鉴理由<textarea name="rationale" required maxLength={1000} rows={2} /></label>
          <label>证据与适用限制<textarea name="evidence" required maxLength={1600} rows={3} placeholder="写明相关章节、看到了什么，以及什么仍需验证" /></label>
          <label>预计验证成本<input name="verificationCost" required maxLength={300} placeholder="例如：半小时，使用本机样例" /></label>
          <p className="note">同一卡片下，同标题且同来源的建议沿用原记录。GitHub 仓库首页和仓库内文档按同一来源处理。</p>
          <button className="button button-primary" type="submit" disabled={sourceKind === 'archive' && !archiveBindingId}>保存建议</button>
        </fieldset>
      </form>
      {!availableCards.length && <p className="note">创建业务卡片后可登记建议。</p>}
    </details>
    <div className="button-row">
      <label>业务卡片筛选<select value={filterCardId} disabled={locked} onChange={(event) => { setFilterCardId(event.target.value); setOffset(0); setPagingUsed(false); }}>
        <option value="">全部卡片</option>
        {filterCardId && !availableCards.some((card) => card.id === filterCardId) && <option value={filterCardId}>原业务卡片</option>}
        {availableCards.map((card) => <option key={card.id} value={card.id}>{optionLabel(card)}</option>)}
      </select></label>
      <label>建议状态筛选<select value={filterStatus} disabled={locked} onChange={(event) => { setFilterStatus(event.target.value); setOffset(0); setPagingUsed(false); }}>
        <option value="">全部状态</option>{Object.entries(STATUSES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <button className="button" type="button" aria-disabled={locked || list.loading || undefined}
        onClick={() => { if (!locked && !list.loading) void refreshSuggestions(); }}>{list.error ? '重试读取建议' : '刷新建议'}</button>
    </div>
    <div role="status">{list.loading && <p>正在读取参考建议…</p>}</div>
    {!list.loading && (list.error ? <p role="alert">{list.error}</p>
        : list.items.length ? <ul className="handoff-list">{list.items.map((suggestion) => <li key={suggestion.id} className="handoff-row">
          <button className="button" type="button" disabled={locked} aria-pressed={selected?.id === suggestion.id}
            onClick={() => {
              if (feedbackRecovery && selected?.id === suggestion.id) return;
              setSelected(suggestion); setFeedbackRecovery(null); setFeedbackNeedsRefresh(false); setFeedbackError(''); setError(''); setNotice('');
            }}>{suggestion.title}</button>
          <p>{STATUSES[suggestion.status]} · {cardLabel(suggestion, cardContexts)} · {formatDate(suggestion.updatedAt)}</p>
        </li>)}</ul> : <p className="empty">当前筛选没有参考建议。</p>)}
    {(pagingUsed || offset > 0 || list.hasMore) && <div className="button-row" role="group" aria-label="参考建议翻页">
      <button className="button" type="button" aria-disabled={!canGoBack || undefined}
        onClick={() => { if (canGoBack) changePage(offset - PAGE_SIZE); }}>上一页</button>
      <span role="status">{!list.loading && !list.error && `第 ${Math.floor(offset / PAGE_SIZE) + 1} 页`}</span>
      <button className="button" type="button" aria-disabled={!canGoForward || undefined}
        onClick={() => { if (canGoForward) changePage(offset + PAGE_SIZE); }}>下一页</button>
    </div>}
    {selected && <section className="team-workflow-details" aria-label="参考建议详情">
      <h4 ref={detailTitle} tabIndex={-1}>{selected.title}</h4>
      <p>{cardLabel(selected, cardContexts)} · {STATUSES[selected.status]}</p>
      <p><b>来源</b> · {selected.source.kind === 'public'
        ? <a href={selected.source.location} target="_blank" rel="noreferrer">{selected.source.location}</a>
        : <><span>{selected.source.location}</span>{' '}
          <button className="button" type="button" disabled={locked || selected.source.bindingId !== archiveBindingId}
            onClick={() => onOpenArchive(selected.source.location, null, selected.source.bindingId)}>查看档案来源</button>
          {selected.source.bindingId !== archiveBindingId && <span> 当前档案绑定与记录不同。</span>}</>}</p>
      <p><b>借鉴理由</b> · {selected.rationale}</p>
      <p><b>证据与限制</b> · {selected.evidence}</p>
      <p><b>预计验证成本</b> · {selected.verificationCost}</p>
      {selected.latestFeedback && <p><b>最近反馈</b> · {selected.latestFeedback}</p>}
      {selected.cardAvailable && <form key={`feedback-form-${selected.id}`} onSubmit={saveFeedback}>
        <fieldset disabled={locked}>
          <legend>登记采纳反馈</legend>
          <label>处理决定<select key={selected.revision} name="status" defaultValue={selected.status} disabled={Boolean(feedbackRecovery)}>
            {Object.entries(STATUSES).map(([key, label]) => <option key={key} value={key}>{key === 'pending' && selected.status !== 'pending' ? '重新评估' : label}</option>)}
          </select></label>
          <label>反馈理由<textarea name="note" required maxLength={800} rows={2} readOnly={Boolean(feedbackRecovery)} /></label>
          {feedbackError && <p role="alert">{feedbackError}</p>}
          <button ref={feedbackButton} className="button" type="submit" disabled={feedbackNeedsRefresh}>{feedbackRecovery
            ? feedbackRecovery.retry ? '重试原反馈' : '核对原反馈' : '保存反馈'}</button>
        </fieldset>
      </form>}
      {selected.revision > 0 && <ReferenceFeedbackHistory key={`feedback-history-${selected.id}`} adapter={adapter} id={selected.id}
        revision={selected.revision} formatDate={formatDate} />}
    </section>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function ReferenceFeedbackHistory({ adapter, id, revision, formatDate }) {
  const [viewed, setViewed] = useState(false);
  return <details className="team-workflow-details" onToggle={(event) => {
    if (event.currentTarget.open) setViewed(true);
  }}>
    <summary>反馈历史</summary>
    {viewed && <ReferenceFeedbackPages key={revision} adapter={adapter} id={id} revision={revision} formatDate={formatDate} />}
  </details>;
}

function ReferenceFeedbackPages({ adapter, id, revision, formatDate }) {
  const [page, setPage] = useState({ items: [], nextBeforeRevision: null });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [actionUsed, setActionUsed] = useState(false);
  const activeRead = useRef(null);
  const firstBeforeRevision = revision + 1;
  const finished = !busy && !error && page.nextBeforeRevision === null;

  const load = useCallback(async (beforeRevision, append = false) => {
    if (activeRead.current) return;
    const controller = new AbortController();
    activeRead.current = controller;
    setBusy(true); setError('');
    if (!append) setPage({ items: [], nextBeforeRevision: null });
    try {
      const next = await readWithDeadline(() => adapter.listReferenceSuggestionFeedback({ id, beforeRevision }), controller);
      if (activeRead.current === controller) {
        setPage((old) => ({ ...next, items: append ? [...old.items, ...next.items] : next.items }));
      }
    } catch (reason) {
      if (activeRead.current === controller) setError(readErrorLabel(reason, '反馈历史'));
    } finally {
      if (activeRead.current === controller) {
        activeRead.current = null;
        setBusy(false);
      }
    }
  }, [adapter, id]);
  useEffect(() => {
    void load(firstBeforeRevision);
    return () => {
      const controller = activeRead.current;
      activeRead.current = null;
      controller?.abort();
    };
  }, [firstBeforeRevision, load]);

  return <>
    <p>显示至第 {revision} 版。刷新建议可读取更新的反馈。</p>
    <ol>{page.items.map((entry) => <li key={entry.revision}>{formatDate(entry.recordedAt)} · {STATUSES[entry.status]} · {entry.note}</li>)}</ol>
    {(actionUsed || error || page.nextBeforeRevision !== null) && <button className="button" type="button"
      aria-disabled={busy || finished || undefined} tabIndex={finished ? -1 : undefined} onClick={() => {
        if (busy || finished) return;
        setActionUsed(true);
        void load(page.nextBeforeRevision ?? firstBeforeRevision, page.nextBeforeRevision !== null);
      }}>
      {error ? '重试读取反馈' : finished ? '已显示全部反馈' : '查看更多反馈'}
    </button>}
    <div role="status">{busy && <p>正在读取反馈…</p>}</div>
    {error && <p role="alert">{error}</p>}
  </>;
}

function cardLabel(suggestion, cardContexts) {
  const context = cardContexts.get(suggestion.cardId) || suggestion.projectName;
  const status = suggestion.cardArchived ? '（卡片已归档）' : suggestion.cardAvailable ? '' : '（卡片已移除）';
  return `${context ? `${context} · ` : ''}${suggestion.cardTitle}${status}`;
}

function errorLabel(error) {
  const code = error instanceof Error ? error.message : '';
  return ERROR_LABELS[code] ?? '参考建议操作失败，请刷新后再试。';
}

function readErrorLabel(error, subject) {
  return error?.name === 'TimeoutError' ? `读取${subject}超过 15 秒，请在原处重试。` : errorLabel(error);
}
