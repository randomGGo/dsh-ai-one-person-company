import React, { useEffect, useId, useRef, useState } from 'react';
import { formatLocalDateTime } from '../shared/local-dates.mjs';
import { CardRunHistory } from './CardRunHistory.jsx';
import { readWithDeadline } from './workspace-read.mjs';
import { canAssignCardAgent, cardSelectionContexts, cardsForSearch } from './workspace-navigation.mjs';

const ARCHIVE_BLOCKER_LABELS = new Map([
  ['unfinished-handoff', '未结束的交办'],
  ['pending-target', '待归属目标'],
  ['pending-acceptance', '待复核或待验收的任务'],
  ['active-workflow', '进行中的目标工作流'],
  ['active-workflow-task', '进行中的目标工作流'],
  ['pending-delivery-acceptance', '待验收的工作流交付'],
  ['pending-workflow-decision', '待你确认的工作流事项'],
  ['workflow-state-unreadable', '需要核对状态的目标工作流'],
]);

export function cardArchiveBlockedMessage(reasons) {
  const labels = [...new Set((Array.isArray(reasons) ? reasons : []).map(reason => ARCHIVE_BLOCKER_LABELS.get(reason)).filter(Boolean))];
  return labels.length
    ? `这张卡片还有待处理工作：${labels.join('、')}。处理完后可在这张卡片重试。`
    : '这张卡片还有待处理工作。请在待办处理完后再归档。';
}

export function CardArchiveControl({ card, locked, onArchive }) {
  const headingId = useId();
  const copyId = useId();
  const dialog = useRef(null);
  const trigger = useRef(null);
  const cancel = useRef(null);
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const needsCheck = feedback?.needsCheck === true;
  const close = () => {
    if (submitting.current) return;
    dialog.current?.close();
    trigger.current?.focus();
  };

  return <>
    <button ref={trigger} className="button" type="button" aria-haspopup="dialog" disabled={locked} onClick={() => {
      setFeedback(previous => previous?.needsCheck ? previous : null);
      dialog.current?.showModal();
      cancel.current?.focus();
    }}>归档卡片</button>
    <dialog ref={dialog} className="card-delete-dialog" aria-labelledby={headingId} aria-describedby={copyId}
      onCancel={event => { event.preventDefault(); close(); }}>
      <h3 id={headingId}>归档业务卡片？</h3>
      <p id={copyId}>「{card.title}」会从总览和新交办中收起。资料、指标、关联和历史任务会保留，可在「卡片列表 → 已归档卡片」恢复。</p>
      {feedback?.message && <p className="card-delete-failure" role="alert">{feedback.message}</p>}
      <div className="card-delete-dialog-actions">
        <button ref={cancel} className="button" type="button" aria-disabled={saving || undefined} onClick={close}>{needsCheck ? '关闭' : '取消'}</button>
        <button className="button button-primary" type="button" disabled={locked || saving} onClick={async () => {
          if (submitting.current) return;
          submitting.current = true;
          setSaving(true);
          setFeedback(needsCheck ? { needsCheck } : null);
          try {
            const report = (message, needsCheck) => setFeedback({ message, needsCheck });
            if (await onArchive(card, report, needsCheck)) dialog.current?.close();
          } finally {
            submitting.current = false;
            setSaving(false);
          }
        }}>{needsCheck ? (saving ? '正在核对…' : '核对卡片状态') : (saving ? '正在归档…' : '确认归档卡片')}</button>
      </div>
    </dialog>
  </>;
}

export function ArchivedCardsPanel({ adapter, agents, searchAgents = agents, revision, busy, historyBusy, handoffs, displayGoals, unreadableHandoffs, describeExecution, onRestore, onViewTask, historyReadFeedback }) {
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(null);
  const [query, setQuery] = useState('');
  const [restoreFeedback, setRestoreFeedback] = useState(() => new Map());
  const summary = useRef(null);
  const current = read?.adapter === adapter && read.revision === revision && read.attempt === attempt ? read : null;
  const cards = current?.cards ?? [];
  const matches = cardsForSearch(cards, searchAgents, query);
  const contexts = cardSelectionContexts(cards);
  const feedbackInHistory = historyReadFeedback && open && expanded === historyReadFeedback.cardId
    && matches.some(card => card.id === expanded);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const key = { adapter, revision, attempt };
    readWithDeadline(() => adapter.listArchivedCards(), controller).then(cards => {
      if (!Array.isArray(cards)) throw new Error('invalid-archived-cards');
      if (!controller.signal.aborted) setRead({ ...key, cards });
    }).catch(reason => {
      if (controller.signal.reason?.name !== 'AbortError') {
        setRead({ ...key, error: reason?.name === 'TimeoutError' ? '归档卡片读取超时。' : '暂时无法读取归档卡片。' });
      }
    });
    return () => controller.abort();
  }, [adapter, revision, attempt, open]);

  return <><details className="overview-card-archives card-detail-fold" open={open}
    onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary ref={summary}>已归档卡片</summary>
    {open && <>
      {!current && <p role="status">正在读取归档卡片…</p>}
      {current?.error && <p role="alert">{current.error}</p>}
      {current && <button className="button" type="button" disabled={historyBusy} onClick={() => setAttempt(value => value + 1)}>刷新归档列表</button>}
      {current?.cards?.length === 0 && <p className="empty">暂无已归档的卡片。</p>}
      {(cards.length > 0 || query) && <label className="archive-list-search">查找已归档卡片
        <input type="search" placeholder="标题、项目、分组、负责人或卡片编号" value={query}
          onChange={event => setQuery(event.target.value)} />
      </label>}
      {cards.length > 0 && query.trim() && <p role="status">{matches.length
        ? `匹配 ${matches.length} 张归档卡片` : '没有匹配的归档卡片。'}</p>}
      {matches.map(card => {
        const prior = restoreFeedback.get(card.id);
        const feedback = prior?.updatedAt === card.updatedAt ? prior : null;
        const needsCheck = feedback?.needsCheck === true;
        const rejectedOwner = feedback?.rejectedRevision === revision ? feedback.rejectedOwner : null;
        const eligible = agents.filter(agent => agent.id !== rejectedOwner && canAssignCardAgent(agent, card.projectName));
        const ownerChoice = feedback?.ownerChoice ?? '';
        const chooseOwner = feedback?.needsOwner || Boolean(ownerChoice || (card.responsibleAgentId
          && !eligible.some(agent => agent.id === card.responsibleAgentId)));
        const validChoice = ownerChoice === 'unassigned' || eligible.some(agent => agent.id === ownerChoice);
        const action = needsCheck ? '核对卡片状态' : '恢复卡片';
        const identity = [card.title, contexts.get(card.id)].filter(Boolean).join(' · ');
        const updateFeedback = (changes) => setRestoreFeedback(previous => new Map(previous)
          .set(card.id, { ...feedback, ...changes, updatedAt: card.updatedAt }));
        return <section key={card.id} className="overview-archived-card" aria-label={identity}>
          <div className="button-row">
            <div><b>{card.title}</b><small>{contexts.get(card.id) || [card.projectName, card.groupName].filter(Boolean).join(' · ') || '未归属项目'}</small>
              {card.archivedAt && <small>归档于 <time dateTime={card.archivedAt}>{formatLocalDateTime(card.archivedAt)}</time></small>}
            </div>
            <button className="button" type="button" disabled={historyBusy} aria-expanded={expanded === card.id}
              onClick={() => setExpanded(expanded === card.id ? null : card.id)}>查看历史任务</button>
            <button className="button" type="button" disabled={busy || (!needsCheck && chooseOwner && !validChoice)}
              aria-label={`${action}：${identity}`}
              onClick={async () => {
                const restoreOwnerId = ownerChoice === 'unassigned' ? null : ownerChoice || undefined;
                const report = (message, check, needsOwner) => updateFeedback({
                  message, needsCheck: check, needsOwner: needsOwner || chooseOwner,
                  ...(needsOwner ? { ownerChoice: '', rejectedOwner: restoreOwnerId ?? card.responsibleAgentId, rejectedRevision: revision } : {}),
                });
                if (await onRestore(card, report, needsCheck, restoreOwnerId)) {
                  setRestoreFeedback(previous => {
                    if (!previous.has(card.id)) return previous;
                    const next = new Map(previous);
                    next.delete(card.id);
                    return next;
                  });
                  summary.current?.focus();
                }
              }}>{action}</button>
          </div>
          {chooseOwner && <label>恢复后负责人
            <select value={validChoice ? ownerChoice : ''} disabled={busy || needsCheck}
              onChange={event => updateFeedback({ ownerChoice: event.target.value, message: null })}>
              <option value="" disabled>原负责人不可用，请选择</option>
              <option value="unassigned">暂不指定</option>
              {eligible.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </label>}
          {feedback?.message && <p className="card-delete-failure" role="alert">{feedback.message}</p>}
          {expanded === card.id && <CardRunHistory cardId={card.id} handoffs={handoffs} displayGoals={displayGoals} unreadableHandoffs={unreadableHandoffs}
            readFeedback={feedbackInHistory ? historyReadFeedback : undefined}
            describeExecution={describeExecution} busy={historyBusy} onOpen={(task, trigger) => onViewTask(task, trigger, card)} />}
        </section>;
      })}
    </>}
  </details>{!feedbackInHistory && historyReadFeedback?.content}</>;
}
