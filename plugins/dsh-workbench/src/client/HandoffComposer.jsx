import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cardSelectionContexts, cardsForSearch, describeCardAssignee } from './workspace-navigation.mjs';

export function HandoffCardSearch({ query, onQueryChange, matchCount, disabled, children }) {
  const search = useRef(null);
  return <div className="handoff-card-search">
    <label>筛选卡片选项<input ref={search} type="search" value={query} disabled={disabled}
      placeholder="名称、项目、分组、负责人或卡片编号" onChange={event => onQueryChange(event.target.value)} /></label>
    {query && <button type="button" className="text-link" disabled={disabled} onClick={() => {
      onQueryChange('');
      search.current?.focus();
    }}>清除卡片筛选</button>}
    {children}
    {query.trim() && <small role="status">{matchCount ? `找到 ${matchCount} 张可选卡片` : '没有匹配的卡片。可调整关键词或清除筛选。'}</small>}
  </div>;
}

export function HandoffCardSelect({ cards, matches, value, onChange, label = '关联业务卡片', placeholder, optionLabel, disabled }) {
  const selectionHintId = useId();
  const selected = value ? cards.find(card => card.id === value) : null;
  const unavailable = Boolean(value && !selected);
  const selectedOutside = selected && !matches.some(card => card.id === value) ? selected : null;
  return <label>关联业务卡片<select aria-label={label} aria-invalid={unavailable || undefined}
    aria-describedby={unavailable || selectedOutside ? selectionHintId : undefined}
    disabled={disabled} value={value} onChange={event => onChange(event.target.value)}>
    <option value="">{placeholder}</option>
    {unavailable && <option value={value} disabled>原选卡片已不可用</option>}
    {selectedOutside && <option value={selectedOutside.id}>{optionLabel(selectedOutside)}（当前选择，筛选外）</option>}
    {matches.map(card => <option key={card.id} value={card.id}>{optionLabel(card)}</option>)}
  </select>{unavailable ? <small id={selectionHintId}>请选择其他卡片，或清除当前选择。</small>
    : selectedOutside && <small id={selectionHintId}>当前选择未更改。保存仍使用已选卡片。</small>}</label>;
}

export function suggestHandoffIntent(goal) {
  const text = typeof goal === 'string' ? goal : '';
  const matches = [
    /想法|记(?:下来|录)|灵感/.test(text),
    /调研|研究|查(?:一下|资料)|了解/.test(text),
    /安排|执行|处理|完成|落实/.test(text),
  ];
  const detected = matches.flatMap((matched, index) => matched ? [index] : []);
  return detected.length === 1 ? ['记想法', '做调研', '安排执行'][detected[0]] : '待判断';
}

export function HandoffComposer({ cards, starterCardIds, agents, selectedCardId, goal, onGoalChange, onIntentChange = () => {}, busy, canSubmit = true, deliveryPlanningAvailable = false, onCardChange, onSubmit, saveRecovery = null, onCheckSave, onRetrySave, onDirectQuery, directQuestionAgentId = '', onDirectQuestionAgentChange = () => {}, onDirectQuestion, queryReceipt = null, onSaveUnassigned, onCreateCard, onOpenCard, onCancelDraft, temporaryAgentId = '', temporaryReason = '', onTemporaryChange = () => {}, compact = false, fixedCard = false, preview = false, persistentPreview = false, goalIntakeEnabled = persistentPreview }) {
  const [intentOverride, setIntentOverride] = useState(null);
  const [saveError, setSaveError] = useState('');
  const [cardQuery, setCardQuery] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const saveHintId = useId();
  const saveErrorId = useId();
  const discardPromptId = useId();
  const goalField = useRef(null);
  const cardControls = useRef(null);
  const createCardControl = useRef(null);
  const focusCardChoice = useRef(false);
  const keepDraftButton = useRef(null);
  const recoveryButton = useRef(null);
  const recoveryFocusOrigin = useRef(null);
  const hasDraft = Boolean(goal.trim() || temporaryAgentId || temporaryReason);
  const fieldsLocked = busy || Boolean(saveRecovery);
  const recoveryReady = saveRecovery?.phase === 'unconfirmed';
  const recoveringTarget = saveRecovery?.attempt?.kind === 'target';
  const recoveringQuestion = saveRecovery?.attempt?.input?.query === true;
  useLayoutEffect(() => {
    if (!focusCardChoice.current || fixedCard || fieldsLocked) return;
    focusCardChoice.current = false;
    const choice = cardControls.current?.querySelector('input[type="search"], select') ?? createCardControl.current;
    (choice ?? goalField.current)?.focus();
  }, [fixedCard, fieldsLocked]);
  useEffect(() => {
    if (!hasDraft) { setConfirmDiscard(false); setCardQuery(''); }
  }, [hasDraft]);
  useEffect(() => {
    if (confirmDiscard) keepDraftButton.current?.focus();
  }, [confirmDiscard]);
  useEffect(() => {
    const origin = recoveryFocusOrigin.current;
    if (!origin || busy || confirmDiscard || (saveRecovery && !recoveryReady)) return;
    recoveryFocusOrigin.current = null;
    const document = origin.ownerDocument;
    if (recoveryReady && (document.activeElement === origin || document.activeElement === document.body)) {
      recoveryButton.current?.focus();
    }
  }, [saveRecovery, recoveryReady, busy, confirmDiscard]);
  useEffect(() => {
    if (!goal.trim()) { setIntentOverride(null); setSaveError(''); onIntentChange(null); }
  }, [goal, onIntentChange]);
  const card = cards.find((item) => item.id === selectedCardId);
  const cardUnavailable = Boolean(selectedCardId && !card);
  const cardContexts = useMemo(() => cardSelectionContexts(cards, { showProject: true }), [cards]);
  const cardMatches = useMemo(() => cardQuery.trim() ? cardsForSearch(cards, agents, cardQuery) : cards, [cards, agents, cardQuery]);
  const cardOptionLabel = item => [item.title, cardContexts.get(item.id), starterCardIds?.has(item.id) && '预置卡片'].filter(Boolean).join(' · ');
  const singleMatch = cardQuery.trim() && cardMatches.length === 1 && cardMatches[0].id !== selectedCardId ? cardMatches[0] : null;
  const fixedCardContext = card && cards.some((item) => item.id !== card.id && item.title === card.title)
    ? cardContexts.get(card.id) : '';
  const globalAgents = agents.filter((item) => item.status === 'enabled' && item.projectName == null);
  const directQuestionAgent = globalAgents.find((item) => item.id === directQuestionAgentId);
  const titleMatches = goalIntakeEnabled && !selectedCardId
    ? cards.filter((item) => item.title === goal.trim())
    : [];
  const suggestedIntent = intentOverride ?? suggestHandoffIntent(goal);
  const assignedAgent = agents.find((item) => item.id === card?.responsibleAgentId);
  const assignee = card ? describeCardAssignee(card, assignedAgent) : null;
  const responsibleAgent = assignee?.state === 'assigned' ? assignedAgent : null;
  const hasNamedProject = typeof card?.projectName === 'string' && Boolean(card.projectName.trim());
  const temporaryCandidates = hasNamedProject
    ? agents.filter((item) => item.status === 'enabled' && item.projectName === card.projectName && item.id !== card.responsibleAgentId)
    : [];
  const temporaryAgent = temporaryCandidates.find((item) => item.id === temporaryAgentId);
  const temporaryAgentUnavailable = Boolean(temporaryAgentId && !temporaryAgent);
  const ready = Boolean(card && goal.trim() && (temporaryAgentId ? temporaryAgent && temporaryReason.trim() : responsibleAgent));
  const canAskDirectly = !cardUnavailable && typeof (card ? onDirectQuery : onDirectQuestion) === 'function';
  let saveHint;
  if (cardUnavailable) saveHint = temporaryAgentId || temporaryReason
    ? '原选卡片已不可用。重新选择时会清除原卡片的临时改派，交办目标会保留。'
    : '原选卡片已不可用，交办目标已保留。重新选择卡片后可继续保存。';
  else if (card) saveHint = temporaryAgent
    ? '保存临时指派记录。此类任务暂不能启动。'
    : deliveryPlanningAvailable
      ? '保存为待启动任务。保存后可在详情选择「设置交付与验收」，填写步骤、验收标准和必交文件。'
      : '保存交办仅创建待启动任务，可在待办查看并按需启动。';
  else if (goalIntakeEnabled) saveHint = '保存目标不会启动任务。可在待办查看目标及归属建议。';
  else if (preview) saveHint = '可在待办查看已保存目标，之后手动选择归属。';
  else saveHint = '标题完全相同且唯一时自动关联已有卡片，否则请明确选择归属。保存后仍需交办。';
  return <section className={`handoff-composer${compact ? ' is-compact' : ''}`} aria-label="新建交办">
    <label>交办目标<textarea ref={goalField} required readOnly={Boolean(saveRecovery)} disabled={busy} maxLength={500} rows={compact ? 2 : 3} value={goal} onChange={(event) => onGoalChange(event.target.value)} placeholder="描述希望负责 Agent 处理的目标" /></label>
    {hasDraft && <p className="note">收起表单会保留草稿。重新载入或关闭工作台会清除草稿。</p>}
    <div className="handoff-composer-controls" ref={cardControls}>
      {(compact || fixedCard) ? <p className="handoff-composer-card">业务卡片：{card?.title ?? (cardUnavailable ? '原选卡片已不可用' : '当前卡片')}{fixedCardContext && ` · ${fixedCardContext}`}{starterCardIds?.has(card?.id) && '（预置卡片）'}{fixedCard && !compact && <button className="text-link" type="button" disabled={fieldsLocked} onClick={() => {
        focusCardChoice.current = true;
        if (onCardChange('') === false) focusCardChoice.current = false;
      }}>{cardUnavailable ? '重新选择卡片' : '更换卡片'}</button>}</p> : <>
        {cards.length > 1 && <HandoffCardSearch query={cardQuery} onQueryChange={setCardQuery} matchCount={cardMatches.length} disabled={fieldsLocked}>
          {singleMatch && (cardUnavailable || (!temporaryAgentId && !temporaryReason)) && <button className="button handoff-card-match" type="button" disabled={fieldsLocked}
            onClick={() => { if (onCardChange(singleMatch.id) !== false) cardControls.current?.querySelector('select')?.focus(); }}>
            选择 {cardOptionLabel(singleMatch)}
          </button>}
        </HandoffCardSearch>}
        {(cards.length > 0 || cardUnavailable) && <HandoffCardSelect cards={cards} matches={cardMatches} disabled={fieldsLocked} value={selectedCardId}
          onChange={onCardChange} placeholder="选择已有卡片" optionLabel={cardOptionLabel} />}
      </>}
      {assignee && <p className="handoff-composer-agent">卡片默认负责人：{assignee.label}</p>}
      {!compact && !fixedCard && !card && cards.length > 0 && typeof onCreateCard === 'function' && <button className="text-link handoff-new-card-link" type="button" disabled={fieldsLocked} onClick={onCreateCard}>新建归属卡片</button>}
    </div>
    {goalIntakeEnabled && <div className="handoff-composer-preview-guidance">
      <label>意图提示（可修改）<select disabled={fieldsLocked} value={suggestedIntent} onChange={(event) => {
        const value = event.target.value;
        setIntentOverride(value);
        onIntentChange({ value, source: 'owner' });
      }}>
        {['待判断', '记想法', '做调研', '安排执行'].map((item) => <option key={item} value={item}>{item}</option>)}
      </select></label>
      <small>此提示随目标保存，仅作辅助说明；不会授予权限、读取素材或启动任务。</small>
      <details className="handoff-help"><summary>自动岗位配置适用范围</summary><small>混合或不明确时请手动判断。仅识别明确的软件开发目标，或具名项目的视频脚本/分镜、已有素材剪辑目标；调研、想法、方案、条件式或无项目名视频目标也需手动判断。</small></details>
      {!selectedCardId && goal.trim() && <small>{titleMatches.length === 1
        ? `完整标题唯一匹配「${titleMatches[0].title}」；保存后将按标题规则自动关联。`
        : titleMatches.length > 1
          ? `完整标题匹配到 ${titleMatches.length} 张同名卡片；请手动选择归属。`
          : '未发现完整标题匹配；明确的软件开发目标或有项目名的视频制作目标会建立项目卡并配置岗位，归属有歧义时会保持待确认。'}</small>}
    </div>}
    {card && <details className="handoff-composer-temporary" open={Boolean(temporaryAgentId)}>
      <summary>本次临时改派（可选）</summary>
      {temporaryAgentUnavailable && <div className="handoff-composer-shortcuts"><span>上次选择的临时执行者已不可用。清除后会保留交办目标。</span><button className="button" disabled={fieldsLocked} type="button" onClick={() => {
        onTemporaryChange({ agentId: '', reason: '' });
        goalField.current?.focus();
      }}>清除临时改派</button></div>}
      {hasNamedProject ? temporaryCandidates.length ? <>
        <label>临时执行者<select disabled={fieldsLocked} value={temporaryAgent?.id ?? ''} onChange={(event) => onTemporaryChange({ agentId: event.target.value, reason: event.target.value ? temporaryReason : '' })}>
          <option value="">使用卡片默认负责人</option>
          {temporaryCandidates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select><small>只影响本次任务，不会修改卡片负责人。</small></label>
        {temporaryAgent && <>
          <p className="handoff-composer-agent">本次执行者：{temporaryAgent.name} · {card.projectName}</p>
          <label>临时职责 / 原因<textarea disabled={fieldsLocked} maxLength={240} rows={compact ? 2 : 3} value={temporaryReason} onChange={(event) => onTemporaryChange({ agentId: temporaryAgentId, reason: event.target.value })} placeholder="说明这次任务为何临时交给该 Agent" /></label>
        </>}
      </> : <p className="note">项目“{card.projectName}”没有可选的其他已启用 Agent。</p>
        : <p className="note">未归属具名项目，不能指定临时执行者。</p>}
    </details>}
    {cards.length === 0 && !cardUnavailable ? <div className="handoff-composer-shortcuts"><span>还没有业务卡片；可先保存为待归属，或新建卡片后交办。</span><button ref={createCardControl} className="button" type="button" disabled={fieldsLocked} onClick={onCreateCard}>新建业务卡片</button></div>
      : card && !responsibleAgent && !temporaryAgent ? <div className="handoff-composer-shortcuts"><span>这张卡片没有可用负责人。设置卡片负责人后可继续交办，已填目标会保留。</span><button className="button" type="button" disabled={fieldsLocked} onClick={() => onOpenCard(card)}>设置卡片负责人</button></div>
        : null}
    <div className="handoff-composer-actions">
      <p className="notice task-save-feedback" role="status" aria-atomic="true">
        {saveRecovery && !recoveryReady && (saveRecovery.phase === 'checking' ? '正在核对保存结果…'
          : recoveringTarget ? '正在保存目标…' : recoveringQuestion ? '正在保存问题…' : '正在保存交办…')}
      </p>
      <p className="notice notice-error task-save-feedback" role="alert" id={saveErrorId}>
        {recoveryReady ? saveRecovery.message : saveError && !saveRecovery ? `交办草稿已保留。${saveError}` : null}
      </p>
      <div className="button-row">
        {!saveRecovery && <button className="button button-primary" type="button" aria-describedby={saveError ? `${saveHintId} ${saveErrorId}` : saveHintId}
          disabled={busy || !canSubmit || cardUnavailable || (card ? !ready : !goal.trim())} onClick={event => {
            setSaveError('');
            recoveryFocusOrigin.current = event.currentTarget;
            (card ? onSubmit : onSaveUnassigned)?.(setSaveError);
          }}>
          {card || cardUnavailable ? '保存交办' : goalIntakeEnabled ? '保存目标' : '保存为待归属'}
        </button>}
        {recoveryReady && onCheckSave && <button className="button button-primary" type="button" data-handoff-save-recovery
          ref={recoveryButton} disabled={busy || confirmDiscard} onClick={event => { recoveryFocusOrigin.current = event.currentTarget; onCheckSave(); }}>核对保存结果</button>}
        {recoveryReady && <button className={onCheckSave ? 'button' : 'button button-primary'} type="button" data-handoff-save-recovery
          ref={onCheckSave ? undefined : recoveryButton} disabled={busy || confirmDiscard} onClick={event => { recoveryFocusOrigin.current = event.currentTarget; onRetrySave(setSaveError); }}>重试原保存</button>}
        {hasDraft && <button className="button" type="button" disabled={busy} aria-expanded={confirmDiscard} aria-controls={confirmDiscard ? discardPromptId : undefined} onClick={() => setConfirmDiscard(true)}>取消交办草稿</button>}
      </div>
      {!saveRecovery && <span id={saveHintId}>{saveHint}</span>}
      {hasDraft && confirmDiscard && <div className="notice" role="group" aria-label="确认放弃交办草稿" id={discardPromptId}>
        <p>{saveRecovery ? '放弃草稿会结束核对。先前提交仍可能已保存，可在待办按原目标搜索。' : '放弃后会清除本次填写的目标和临时改派。'}</p>
        <div className="button-row">
          <button className="button" type="button" ref={keepDraftButton} disabled={busy} onClick={event => {
            if (saveRecovery) recoveryFocusOrigin.current = event.currentTarget;
            else goalField.current?.focus();
            setConfirmDiscard(false);
          }}>{saveRecovery ? '保留草稿' : '继续编辑'}</button>
          <button className="button button-danger" type="button" disabled={busy} onClick={() => { setConfirmDiscard(false); onCancelDraft(); }}>放弃交办草稿</button>
        </div>
      </div>}
    </div>
    {queryReceipt && <p className="handoff-query-receipt" role="status">当前问答记录：{queryReceipt.goal} · {queryReceipt.status}{queryReceipt.summary ? ` · ${queryReceipt.summary}` : ''}</p>}
    {canAskDirectly && <details className="handoff-composer-query handoff-help">
      <summary>向 Agent 提问</summary>
      <div className="handoff-composer-controls">
        {card ? <p className="handoff-composer-agent">{responsibleAgent ? `上方输入将作为问题，交给此卡片的默认负责人：${responsibleAgent.name}。` : '设置可用负责人后，即可把上方输入作为问题提交。'}</p> : globalAgents.length ? <>
          <label>回答问题的 Agent<select disabled={fieldsLocked} value={directQuestionAgent?.id ?? ''} onChange={(event) => onDirectQuestionAgentChange(event.target.value)}>
            <option value="">选择已启用的全局 Agent</option>
            {globalAgents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <p className="handoff-composer-agent">上方输入将作为问题。回答只使用本问题和所选 Agent 的岗位配置，不读取业务卡片、指标或档案。</p>
        </> : <p className="note">独立提问需要已启用的全局 Agent。你也可以选择有可用负责人的业务卡片提问。</p>}
        <p>保存后可在任务详情查看问答范围。只有你明确授权并启动后，Agent 才会回答。</p>
        <div className="button-row"><button className="button" type="button"
          disabled={fieldsLocked || !canSubmit || (card ? !ready || Boolean(temporaryAgentId) : !goal.trim() || !directQuestionAgent)}
          aria-describedby={saveError ? saveErrorId : undefined} onClick={event => {
            setSaveError('');
            recoveryFocusOrigin.current = event.currentTarget;
            (card ? onDirectQuery : onDirectQuestion)?.(setSaveError);
          }}>
          保存问题
        </button></div>
      </div>
    </details>}
  </section>;
}
