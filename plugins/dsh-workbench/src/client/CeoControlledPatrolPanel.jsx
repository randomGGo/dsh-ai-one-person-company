import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import './CeoControlledPatrolPanel.css';
import { CeoControlledRecoveryActions } from './CeoControlledRecoveryActions.jsx';
import { LocalDateTime } from './LocalDateTime.jsx';
import { readWithDeadline } from './workspace-read.mjs';
import { cardSelectionContexts, taskGoalPreview } from './workspace-navigation.mjs';
import { MAX_CEO_PATROL_GRANT_DAYS } from '../shared/contracts.mjs';
import { formatLocalDateTime } from '../shared/local-dates.mjs';

const MAX_COUNT = 1000;
const EMPTY_CARDS = Object.freeze([]);
const EMPTY_PATROL = { grants: [], occurrences: [] };
const toPositiveInteger = (value, minimum = 1) => {
  if (value === '') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= minimum && number <= MAX_COUNT ? number : null;
};

function validScheduleTimeZone(value) {
  const timeZone = value.trim();
  if (!timeZone || timeZone.length > 80) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone }); return true; }
  catch { return false; }
}

export function ceoPatrolGrantInput(cardId, fields) {
  return { cardId, allowArchiveExcerpts: fields.allowArchiveExcerpts === true,
    expiresAt: Date.parse(fields.expiresAt), maxPatrols: Number(fields.maxPatrols),
    maxDispatches: Number(fields.maxDispatches), maxModelRequests: Number(fields.maxModelRequests) };
}

export function ceoPatrolScheduleInput(grantId, cadence, fields) {
  const selector = cadence === 'daily'
    ? { daily: { time: fields.dailyTime.length === 5 ? `${fields.dailyTime}:00` : fields.dailyTime,
      time_zone: fields.timeZone.trim() } }
    : { every_seconds: Number(fields.everySeconds) };
  return { selector, maxOccurrences: Number(fields.maxOccurrences), grantId };
}

export async function previewCeoPatrolGrant(adapter, input) {
  const frozenInput = Object.freeze({ ...input });
  const result = await adapter.previewCeoControlledPatrolGrant(frozenInput);
  if (typeof result?.previewDigest !== 'string' || !result.modelRoute) throw new Error('授权预览缺少摘要或模型路线');
  return Object.freeze({ input: frozenInput, previewDigest: result.previewDigest, result });
}

export function ceoPatrolPreviewMatches(reviewed, currentInput) {
  return Boolean(reviewed && currentInput && Object.keys(currentInput).every((key) => reviewed.input?.[key] === currentInput[key])
    && Object.keys(reviewed.input ?? {}).length === Object.keys(currentInput).length);
}

export function issueCeoPatrolGrant(adapter, reviewed) {
  return adapter.issueCeoControlledPatrolGrant({ ...reviewed.input, expectedPreviewDigest: reviewed.previewDigest });
}

export function revokeCeoPatrolGrant(adapter, grant) {
  return adapter.revokeCeoControlledPatrolGrant({ grantId: grant.grantId });
}

export function createCeoPatrolSchedule(adapter, grantId, cadence, fields) {
  return adapter.createCeoControlledSchedule(ceoPatrolScheduleInput(grantId, cadence, fields));
}

export function configureCeoLifecyclePatrol(adapter, enabled, intervalMinutes, grantId) {
  return adapter.configureCeoLifecyclePatrol({ enabled, intervalMinutes: Number(intervalMinutes), grantId: grantId || null });
}

const adapterReady = (adapter) => ['getCeoControlledPatrolState', 'previewCeoControlledPatrolGrant',
  'issueCeoControlledPatrolGrant', 'revokeCeoControlledPatrolGrant', 'createCeoControlledSchedule',
  'disableCeoSchedule'].every((method) => typeof adapter?.[method] === 'function');

const occurrenceLabel = (status) => ({ reserved: '已登记，等待处理', queued: '已排队', running: '正在运行',
  blocked: '已阻止', outcome_unknown: '结果未知', completed: '已完成', cancelled: '已取消' }[status] ?? `状态未知：${status ?? '未提供'}`);
const checkLabel = (status) => ({ queued: '已创建受控分析任务', duplicate: '已有记录，未重复创建',
  outcome_unknown: '结果待人工核对', unchanged: '业务状态未变化', skipped: '跳过本次检查', blocked: '检查条件未满足',
  failed: '检查失败', accepted_change: '收到变化并登记任务', accepted_unchanged: '已接收，业务状态未变',
  denied: '接收未通过' }[status] ?? '状态待核对');
const checkReason = (reason) => ({
  'lifecycle-patrol-in-flight': '上一轮检查仍在进行',
  'ceo-lifecycle-authorization-or-budget-unavailable': '巡查授权或额度不可用',
  'ceo-lifecycle-business-fingerprint-unavailable': '无法确认当前业务状态',
  'ceo-lifecycle-patrol-failed': '检查过程失败，需人工核对',
  'ceo-lifecycle-business-state-changed': '确认时业务状态已变化，等待下一次检查',
  'schedule-business-state-changed': '确认时业务状态已变化，等待下一次计划收件',
  'ceo-controlled-change-already-claimed': '另一巡查入口已登记这次变化',
  'ceo-controlled-shared-outcome-unknown': '另一巡查入口的结果待人工核对',
  'ceo-controlled-project-busy': '该项目已有未结案的受控任务',
  'controlled-grant-or-scope-unavailable': '计划授权或工作范围不可用',
  'schedule-enqueue-outcome-unknown': '任务是否入队需人工核对',
  'business-change-in-progress': '同一变化已在处理中',
}[reason] ?? reason);
const KNOWN_OCCURRENCE_STATUSES = new Set(['reserved', 'queued', 'running', 'blocked', 'outcome_unknown', 'completed', 'cancelled']);
export const ceoOccurrenceNeedsOwnerReview = (occurrence) => occurrence?.status === 'blocked'
  || occurrence?.status === 'outcome_unknown' || !KNOWN_OCCURRENCE_STATUSES.has(occurrence?.status);
export const ceoPatrolGrantCanBeRevoked = (grant) => Boolean(grant && !grant.revokedAt);

function grantLabel(grant) {
  if (grant.revokedAt || grant.status === 'revoked') return '已撤回';
  if (grant.status === 'expired') return '已过期';
  if (grant.status === 'exhausted') return '额度已用完';
  return '已签发';
}

export function CeoControlledPatrolSection({ visible = true, readFeedback, ...props }) {
  const [open, setOpen] = useState(null);
  return <><details className="ceo-controlled-overview wb-ui-surface" onToggle={(event) => {
    if (event.target !== event.currentTarget) return;
    if (event.currentTarget.open) setOpen(true);
    else setOpen((previous) => previous === null ? null : false);
  }}>
    <summary><span className="overview-support-copy"><b>CEO受控巡查与恢复</b><small>管理授权、计划和巡查记录</small></span></summary>
    {open !== null && <CeoControlledPatrolPanel {...props} active={open && visible} readFeedback={open ? readFeedback : null} />}
  </details>{!open && readFeedback?.content}</>;
}

export function CeoControlledPatrolPanel({ adapter, cards = EMPTY_CARDS, handoffs = EMPTY_CARDS, busy = false, active = true, onUpdated, onViewHandoff, readFeedback }) {
  const ready = adapterReady(adapter);
  const lifecycleReady = typeof adapter?.configureCeoLifecyclePatrol === 'function';
  const [patrolRead, setPatrolRead] = useState(null);
  const currentRead = patrolRead?.adapter === adapter ? patrolRead : null;
  const snapshot = currentRead?.snapshot;
  const state = snapshot ?? EMPTY_PATROL;
  const reading = !currentRead || currentRead.status === 'loading';
  const readReady = currentRead?.status === 'ready';
  const [projectName, setProjectName] = useState('');
  const [recordProjectOverride, setRecordProjectOverride] = useState('');
  const [cardId, setCardId] = useState('');
  const [allowArchiveExcerpts, setAllowArchiveExcerpts] = useState(false);
  const [expiresAt, setExpiresAt] = useState('');
  const [maxPatrols, setMaxPatrols] = useState('');
  const [maxDispatches, setMaxDispatches] = useState('');
  const [maxModelRequests, setMaxModelRequests] = useState('');
  const [reviewed, setReviewed] = useState(null);
  const [scheduleProjectOverride, setScheduleProjectOverride] = useState(null);
  const [scheduleGrantId, setScheduleGrantId] = useState('');
  const [lifecycleProjectOverride, setLifecycleProjectOverride] = useState(null);
  const [lifecycleEnabled, setLifecycleEnabled] = useState(false);
  const [lifecycleIntervalMinutes, setLifecycleIntervalMinutes] = useState(60);
  const [lifecycleGrantId, setLifecycleGrantId] = useState('');
  const lifecycleDraft = useRef(false);
  const readSequence = useRef(0);
  const [cadence, setCadence] = useState('');
  const [everySeconds, setEverySeconds] = useState('');
  const [dailyTime, setDailyTime] = useState('');
  const [timeZone, setTimeZone] = useState('');
  const [maxOccurrences, setMaxOccurrences] = useState('');
  const [working, setWorking] = useState(false);
  const [actionFeedback, setActionFeedback] = useState(null);
  const grantProjectControl = useRef(null);
  const recordsHeading = useRef(null);
  const grantFeedbackControl = useRef(null);
  const focusGrantReceipt = useRef(false);
  const grantHintId = useId();
  const scheduleHintId = useId();
  const cardsById = useMemo(() => new Map((Array.isArray(cards) ? cards : EMPTY_CARDS)
    .filter(card => typeof card?.id === 'string').map(card => [card.id, card])), [cards]);
  const cardContexts = useMemo(() => cardSelectionContexts([...cardsById.values()]), [cardsById]);
  const projectNames = useMemo(() => [...new Set((Array.isArray(cards) ? cards : [])
    .map((card) => card?.projectName).filter((name) => typeof name === 'string' && name.trim()))].sort(), [cards]);
  const projectCards = useMemo(() => (Array.isArray(cards) ? cards : [])
    .filter((card) => card?.projectName === projectName && typeof card.id === 'string'), [cards, projectName]);
  const scheduleProject = scheduleProjectOverride ?? projectName;
  const grantProjectAvailable = projectNames.includes(projectName);
  const scheduleProjectAvailable = projectNames.includes(scheduleProject);
  const lifecycleProject = lifecycleProjectOverride ?? projectName;
  const lifecycleProjectNames = lifecycleProject && !projectNames.includes(lifecycleProject)
    ? [...projectNames, lifecycleProject] : projectNames;
  const activeGrants = state.grants.filter(grant => !grant.revokedAt && grant.status === 'active');
  const scheduleGrants = activeGrants.filter(grant => grant.projectName === scheduleProject);
  const lifecycleGrants = activeGrants.filter(grant => grant.projectName === lifecycleProject);
  const recordProject = recordProjectOverride || projectName;
  const recordProjectNames = [...new Set([
    ...projectNames, ...state.grants.map(grant => grant.projectName),
    ...state.occurrences.map(occurrence => occurrence.projectName), recordProject,
  ].filter(name => typeof name === 'string' && name.trim()))].sort();
  const recordGrants = recordProject ? state.grants.filter(grant => grant.projectName === recordProject) : [];
  const recordOccurrences = recordProject ? state.occurrences.filter(occurrence => occurrence.projectName === recordProject) : [];
  const tasksById = useMemo(() => new Map(handoffs.map(task => [task.id, task])), [handoffs]);
  const selectedCard = projectCards.find((card) => card.id === cardId);
  const grantInput = ceoPatrolGrantInput(cardId, { allowArchiveExcerpts, expiresAt, maxPatrols, maxDispatches, maxModelRequests });
  const previewScopeChanged = Boolean(reviewed && (!selectedCard || reviewed.projectName !== projectName
    || !ceoPatrolPreviewMatches(reviewed, grantInput)));
  const scheduleBinding = state.scheduleBinding ?? { enabled: false };
  const scheduleSelector = scheduleBinding.selector;
  const scheduleGrant = scheduleGrants.find(grant => grant.grantId === scheduleGrantId);
  const boundScheduleGrant = state.grants.find(grant => grant.grantId === scheduleBinding.controlledGrantId);
  const labelForCard = (card) => [card.title?.trim() || card.id, cardContexts.get(card.id)].filter(Boolean).join(' · ');
  const grantCardTitle = (grant) => {
    const card = cardsById.get(grant.cardId);
    return card ? labelForCard(card) : grant.cardId ? `卡片 ${grant.cardId}` : '卡片未定位';
  };
  const grantOptionLabel = (grant) => `${grantCardTitle(grant)} · 到期 ${formatLocalDateTime(grant.expiresAt)} · ${grant.grantId.slice(-8)}`;
  const readHint = !reading && '请刷新巡查记录后继续。';
  const expiry = grantInput.expiresAt;
  const now = Date.now();
  const grantHint = readReady ? [
    projectName && !grantProjectAvailable && '原选授权项目已不可用，请重新选择项目。',
    !projectName && '请选择要授权的项目。',
    !selectedCard && (cardId ? '原选任务卡已不在此项目，请重新选择。' : '请选择该项目下的任务卡。'),
    !(expiry > now) && '请选择将来的授权到期时间。',
    expiry > now + MAX_CEO_PATROL_GRANT_DAYS * 86_400_000 && `授权到期时间不能超过 ${MAX_CEO_PATROL_GRANT_DAYS} 天。`,
    toPositiveInteger(maxPatrols) === null && `最多巡查次数请输入 1–${MAX_COUNT} 的整数。`,
    toPositiveInteger(maxDispatches, 0) === null && `最多派发次数请输入 0–${MAX_COUNT} 的整数。`,
    toPositiveInteger(maxModelRequests) === null && `最多模型请求次数请输入 1–${MAX_COUNT} 的整数。`,
  ].find(Boolean) : readHint;
  const intervalSeconds = Number(everySeconds);
  const zoneValid = useMemo(() => cadence === 'daily' && validScheduleTimeZone(timeZone), [cadence, timeZone]);
  const scheduleHint = readReady ? [
    !scheduleProject && '请选择计划项目。',
    !scheduleProjectAvailable && '原选计划项目已不可用，请重新选择项目。',
    !scheduleGrant && (scheduleGrantId ? '原选计划授权已不可用，请重新选择。'
      : scheduleGrants.length ? '请选择计划要使用的授权。' : '此项目暂无有效授权。请先签发授权。'),
    !cadence && '请选择计划频率。',
    cadence === 'interval' && (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 604800)
      && '间隔秒数请输入 60–604800 的整数。',
    cadence === 'daily' && !/^\d{2}:\d{2}$/u.test(dailyTime) && '请选择每日执行时间。',
    cadence === 'daily' && !zoneValid && '请输入有效时区，例如 Asia/Hong_Kong。',
    toPositiveInteger(maxOccurrences) === null && `最多计划次数请输入 1–${MAX_COUNT} 的整数。`,
  ].find(Boolean) : readHint;

  const refresh = async ({ controller, accept = () => true } = {}) => {
    const sequence = ++readSequence.current;
    const isCurrent = () => sequence === readSequence.current && accept();
    setPatrolRead(previous => ({ adapter, status: 'loading', snapshot: previous?.adapter === adapter ? previous.snapshot : null }));
    try {
      const next = await readWithDeadline(() => adapter.getCeoControlledPatrolState(), controller);
      if (!next || !Array.isArray(next.grants) || !Array.isArray(next.occurrences)) throw new Error('受控巡查状态读回无效');
      if (!isCurrent()) return next;
      setPatrolRead({ adapter, status: 'ready', snapshot: next });
      if (lifecycleDraft.current) return next;
      setLifecycleEnabled(next.lifecyclePatrol?.enabled === true);
      setLifecycleIntervalMinutes(next.lifecyclePatrol?.intervalMinutes === 30 ? 30 : 60);
      const grantId = next.lifecyclePatrol?.grantId ?? '';
      setLifecycleGrantId(grantId);
      setLifecycleProjectOverride(next.grants.find(grant => grant.grantId === grantId)?.projectName ?? null);
      return next;
    } catch (reason) {
      if (isCurrent()) setPatrolRead(previous => ({ ...previous, status: 'failed', timedOut: reason?.name === 'TimeoutError', detail: reason?.message }));
      throw reason;
    }
  };
  useEffect(() => {
    if (!ready || !active) return;
    const controller = new AbortController();
    let current = true;
    void refresh({ controller, accept: () => current }).catch(() => {});
    return () => { current = false; controller.abort(); };
  }, [adapter, cards, handoffs, ready, active]);

  useEffect(() => {
    if (!focusGrantReceipt.current || reviewed) return;
    focusGrantReceipt.current = false;
    if (active && document.activeElement === document.body) grantFeedbackControl.current?.focus();
  }, [active, reviewed]);

  useEffect(() => {
    if (!previewScopeChanged) return;
    setReviewed(null);
    setActionFeedback(current => current?.area === 'grant' ? null : current);
  }, [previewScopeChanged]);

  const invalidate = (setter, value) => {
    setter(value);
    setReviewed(null);
    setActionFeedback(current => current?.area === 'grant' ? null : current);
  };
  const showActionFeedback = (area) => actionFeedback?.area === area && <p role={actionFeedback.isError ? 'alert' : 'status'}
    ref={area === 'grant' ? grantFeedbackControl : undefined} tabIndex={area === 'grant' ? -1 : undefined}>{actionFeedback.message}</p>;
  const run = async (area, action, successMessage, { previewOnly = false } = {}) => {
    setWorking(true);
    setActionFeedback({ area, message: previewOnly ? '正在生成授权预览…' : '正在等待宿主操作回执…' });
    try {
      let result;
      try {
        result = await action();
      } catch (reason) {
        const detail = reason?.message ? ` ${reason.message}` : '';
        const message = previewOnly
          ? (reason?.name === 'TimeoutError' ? '授权预览读取超时。可在此处重新预览。' : `授权预览失败。请核对表单后重试。${detail}`)
          : `操作回执待确认。请先核对巡查记录中的实际状态。${detail}`;
        setActionFeedback({ area, message, isError: true });
        if (!previewOnly) await refresh().catch(() => {});
        return null;
      }
      setActionFeedback({ area, message: typeof successMessage === 'function' ? successMessage(result) : successMessage });
      if (!previewOnly && await refresh().catch(() => null)) onUpdated?.(result);
      return result;
    } finally { setWorking(false); }
  };
  const preview = () => run('grant', async () => {
    setReviewed(null);
    const input = grantInput;
    const card = cardsById.get(input.cardId);
    const cardLabel = card ? labelForCard(card) : input.cardId;
    const next = await readWithDeadline(() => previewCeoPatrolGrant(adapter, input));
    if (next.result.projectName !== projectName || next.result.cardId !== input.cardId) {
      throw new Error('宿主返回的项目或任务卡与当前选择不一致。请刷新工作台后再预览。');
    }
    setReviewed({ ...next, projectName, cardLabel: cardContexts.get(input.cardId) ? cardLabel : `${cardLabel} · ${projectName}` });
    return next.result;
  }, '已生成本次授权预览。', { previewOnly: true });
  const issue = (trigger) => {
    if (!reviewed || !readReady || working || grantHint || previewScopeChanged || Date.now() >= expiry) return;
    const frozen = reviewed;
    const triggerHadFocus = document.activeElement === trigger;
    return run('grant', async () => {
      const result = await issueCeoPatrolGrant(adapter, frozen);
      if (typeof result?.grantId !== 'string' || !result.grantId) throw new Error('签发回执缺少授权编号。');
      focusGrantReceipt.current = triggerHadFocus && (document.activeElement === trigger || document.activeElement === document.body);
      setReviewed(null);
      return result;
    }, (result) => `授权已签发 · 编号末尾 ${result.grantId.slice(-8)}。可在授权与任务记录中核对。`);
  };
  const revoke = (grant) => run('records', () => revokeCeoPatrolGrant(adapter, grant),
    '已提交撤回；请核对读回状态及仍在运行的任务。');
  const createSchedule = () => run('schedule', () => createCeoPatrolSchedule(adapter, scheduleGrantId, cadence,
    { everySeconds, dailyTime, timeZone, maxOccurrences }), (result) => result?.status === 'active'
    ? '受控计划已登记并读回为启用；尚无依据证明任务已运行。'
    : '受控计划结果为阻止或未知；请人工核对状态，不要重复创建。');
  const disableSchedule = () => run('schedule', () => adapter.disableCeoSchedule(), '已请求停用计划；请核对读回状态。');
  const lifecycleBinding = state.lifecyclePatrol ?? { enabled: false, intervalMinutes: 60, grantId: null, running: false };
  const lifecycleGrant = lifecycleGrants.find(grant => grant.grantId === lifecycleGrantId);
  const boundLifecycleGrant = state.grants.find(grant => grant.grantId === lifecycleBinding.grantId);
  const saveLifecyclePatrol = () => run('lifecycle', async () => {
    const result = await configureCeoLifecyclePatrol(adapter, lifecycleEnabled, lifecycleIntervalMinutes, lifecycleGrantId);
    lifecycleDraft.current = false;
    return result;
  }, (result) => result?.enabled
    ? `${result.running ? '已启用，间隔计时开始' : '已启用，插件运行后开始间隔计时'}；下次启动时先检查一次。变化可能创建受控分析任务并使用模型额度。`
    : '生命周期巡查已关闭并读回。');

  if (!ready) return null;
  return <><section className="ceo-controlled-patrol wb-ui-surface" aria-label="CEO 受控巡查">
    <header><div><h3>CEO 受控巡查</h3><p>默认关闭。授权、计划和任务运行分别确认；本面板不会自动启动巡查。</p></div>
      <div className="button-row ceo-patrol-header-actions">
        <button type="button" className="text-link" onClick={() => {
          recordsHeading.current?.focus();
          recordsHeading.current?.scrollIntoView({ block: 'nearest' });
        }}>查看授权与任务记录</button>
        <button type="button" className="button" aria-disabled={reading || working || undefined} onClick={() => {
          if (reading || working) return;
          void refresh().catch(() => {});
        }}>刷新巡查记录</button>
      </div>
    </header>
    {reading && <p role="status">正在读取巡查记录…{snapshot && '下方保留上次读取的记录。'}</p>}
    {currentRead?.status === 'failed' && <div className="notice notice-error">
      <p role="alert">巡查记录读取{currentRead.timedOut ? '超时' : '失败'}。{snapshot && '下方保留上次读取的记录。'}请刷新巡查记录后，再签发授权或启动计划。</p>
      {!currentRead.timedOut && currentRead.detail && <details><summary>查看读取错误</summary><p>{currentRead.detail}</p></details>}
    </div>}

    <div className="ceo-patrol-setup">
    <section className="ceo-patrol-card" aria-label="签发受控巡查授权">
      <h4>签发受控巡查授权</h4>
      <div className="ceo-patrol-fields">
        <label>项目<select ref={grantProjectControl} value={grantProjectAvailable ? projectName : ''} disabled={working} onChange={(event) => {
          invalidate(setProjectName, event.target.value); setCardId('');
        }}><option value="">先选择项目</option>{projectNames.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
        <label>项目任务卡<select value={selectedCard ? cardId : ''} disabled={!grantProjectAvailable || working} onChange={(event) => invalidate(setCardId, event.target.value)}>
          <option value="">选择此项目的任务卡</option>{projectCards.map((card) => <option key={card.id} value={card.id}>{labelForCard(card)}</option>)}
        </select></label>
        <label>授权到期时间<input type="datetime-local" value={expiresAt} disabled={!projectName || working}
          onChange={(event) => invalidate(setExpiresAt, event.target.value)} /></label>
        <label>最多巡查次数<input type="number" min="1" max={MAX_COUNT} step="1" value={maxPatrols} disabled={!projectName || working}
          onChange={(event) => invalidate(setMaxPatrols, event.target.value)} /></label>
        <label>最多派发次数<input type="number" min="0" max={MAX_COUNT} step="1" value={maxDispatches} disabled={!projectName || working}
          onChange={(event) => invalidate(setMaxDispatches, event.target.value)} /></label>
        <label>最多模型请求次数<input type="number" min="1" max={MAX_COUNT} step="1" value={maxModelRequests} disabled={!projectName || working}
          onChange={(event) => invalidate(setMaxModelRequests, event.target.value)} /></label>
      </div>
      <label className="ceo-patrol-check"><input type="checkbox" checked={allowArchiveExcerpts} disabled={!projectName || working}
        onChange={(event) => invalidate(setAllowArchiveExcerpts, event.target.checked)} />允许受限档案正文读取（默认关闭）</label>
      <p>次数只限制对应巡查、派发或模型请求数量，不是 Token 或金额硬上限。定时接收和状态回执的开销不含在母模型预算中。</p>
      {grantHint && <p id={grantHintId} className="ceo-patrol-form-hint" role={readReady ? 'status' : undefined}>{grantHint}</p>}
      <button type="button" className="button button-primary" disabled={!readReady || working || Boolean(grantHint)} aria-describedby={grantHint ? grantHintId : undefined}
        onClick={() => void preview()}>预览授权范围</button>
      {showActionFeedback('grant')}
      {reviewed && !previewScopeChanged && <div className="ceo-patrol-preview">
        <h5>本次冻结预览</h5>
        <p>授权卡片：{reviewed.cardLabel}</p>
        <p>期限 {new Date(reviewed.input.expiresAt).toLocaleString()} · 巡查 {reviewed.input.maxPatrols} 次 · 派发 {reviewed.input.maxDispatches} 次 · 模型请求 {reviewed.input.maxModelRequests} 次</p>
        <p>模型路线：{reviewed.result.modelRoute.provider} / {reviewed.result.modelRoute.model}</p>
        <p>档案正文：{reviewed.input.allowArchiveExcerpts ? '允许受限读取' : '不允许'}</p>
        <p>关联路径（卡片关联）：</p><PathList paths={reviewed.result.archiveScopeMetadata?.linkedPaths} empty="无" />
        <p>读取授权路径（当前授权范围）：</p><PathList paths={reviewed.result.archiveScopeMetadata?.readGrantPaths} empty="无" />
        <details><summary>查看授权摘要</summary><code>{reviewed.previewDigest}</code></details>
        <button type="button" className="button button-primary" disabled={!readReady || working || Boolean(grantHint)}
          onClick={(event) => void issue(event.currentTarget)}>签发授权（不启动计划）</button>
      </div>}
    </section>

    <section className="ceo-patrol-card" aria-label="受控计划">
      <h4>受控计划</h4>
      <p>计划频率由 Owner 明确指定；留空时不创建。不会自动补跑错过的时段，也不会因签发授权而启动。</p>
      <div className="ceo-patrol-fields">
        <label>计划项目<select value={scheduleProjectAvailable ? scheduleProject : ''} disabled={!projectNames.length || working} onChange={(event) => {
          setScheduleProjectOverride(event.target.value); setScheduleGrantId('');
        }}><option value="">先选择项目</option>{projectNames.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
        <label>授权<select value={scheduleGrant && scheduleProjectAvailable ? scheduleGrantId : ''} disabled={!scheduleProjectAvailable || working} onChange={(event) => {
          setScheduleProjectOverride(scheduleProject); setScheduleGrantId(event.target.value);
        }}>
          <option value="">选择此项目已签发且有效的授权</option>{scheduleGrants
            .map((grant) => <option key={grant.grantId} value={grant.grantId}>{grantOptionLabel(grant)}</option>)}
        </select></label>
        <label>频率<select value={cadence} disabled={working} onChange={(event) => setCadence(event.target.value)}>
          <option value="">选择频率</option><option value="interval">每隔一段时间</option><option value="daily">每天指定时间</option>
        </select></label>
        {cadence === 'interval' && <label>间隔秒数<input type="number" min="60" max="604800" step="1" value={everySeconds} disabled={working}
          onChange={(event) => setEverySeconds(event.target.value)} /></label>}
        {cadence === 'daily' && <><label>每日时间<input type="time" value={dailyTime} disabled={working} onChange={(event) => setDailyTime(event.target.value)} /></label>
          <label>时区<input type="text" value={timeZone} placeholder="例如 Asia/Hong_Kong" disabled={working}
            onChange={(event) => setTimeZone(event.target.value)} /></label></>}
        <label>最多计划次数<input type="number" min="1" max={MAX_COUNT} step="1" value={maxOccurrences} disabled={working}
          onChange={(event) => setMaxOccurrences(event.target.value)} /></label>
      </div>
      {scheduleProjectAvailable && scheduleGrant && <PatrolGrantSelection grant={scheduleGrant} cardTitle={grantCardTitle(scheduleGrant)} />}
      {scheduleHint && <p id={scheduleHintId} className="ceo-patrol-form-hint" role={readReady ? 'status' : undefined}>{scheduleHint}</p>}
      {readReady && scheduleProjectAvailable && !scheduleGrants.length && <button type="button" className="text-link" disabled={working}
        onClick={() => grantProjectControl.current?.focus()}>前往授权表单</button>}
      <button type="button" className="button button-primary" disabled={!readReady || working || Boolean(scheduleHint)} aria-describedby={scheduleHint ? scheduleHintId : undefined}
        onClick={() => void createSchedule()}>创建并启用受控计划</button>
      {showActionFeedback('schedule')}
      {scheduleBinding.enabled === true && typeof scheduleBinding.scheduleId === 'string' && scheduleBinding.scheduleId
        && <div className="ceo-patrol-binding">
        <p><b>{readReady ? '计划已登记为启用' : '上次读取时计划已启用'}</b>。任务运行情况见下方记录。</p>
        <p>当前计划项目 {scheduleBinding.controlledProjectName} · 最多 {scheduleBinding.maxOccurrences} 次</p>
        {scheduleSelector?.daily && <p>每天 {scheduleSelector.daily.time} · {scheduleSelector.daily.time_zone}</p>}
        {scheduleSelector?.every_seconds && <p>每隔 {scheduleSelector.every_seconds} 秒</p>}
        {boundScheduleGrant && <PatrolGrantSelection grant={boundScheduleGrant} cardTitle={grantCardTitle(boundScheduleGrant)} />}
        <details><summary>计划绑定详情</summary><p>计划编号 <code>{scheduleBinding.scheduleId}</code></p>
          <p>授权编号 <code>{scheduleBinding.controlledGrantId}</code></p></details>
        <button type="button" className="button" disabled={working} onClick={() => void disableSchedule()}>停用受控计划</button>
      </div>}
      {snapshot && <PatrolCheckHistory checks={scheduleBinding.recentIntakeReceipts} title="DSH 计划收件记录"
        empty={readReady ? '当前收件会话暂无可核对的回执。' : '上次读取时暂无回执。'} occurrences={state.occurrences} tasksById={tasksById} onViewHandoff={onViewHandoff}
        area="schedule" busy={busy || working} readFeedback={readFeedback?.area === 'schedule' ? readFeedback : null} />}
    </section>
    </div>

    {lifecycleReady && <section className="ceo-patrol-card">
      <h4>插件生命周期巡查</h4>
      {snapshot && <p>{readReady ? '状态' : '上次读取状态'}：{lifecycleBinding.enabled ? '已启用' : '关闭'} · {lifecycleBinding.intervalMinutes ?? 60} 分钟 · {lifecycleBinding.running ? '插件运行中' : '插件未运行'} · 上次检查 {lifecycleBinding.lastCheckAt
        ? <LocalDateTime value={lifecycleBinding.lastCheckAt} /> : '无'}</p>}
      {lifecycleBinding.enabled && boundLifecycleGrant && <PatrolGrantSelection grant={boundLifecycleGrant} cardTitle={grantCardTitle(boundLifecycleGrant)} />}
      {lifecycleBinding.lastOutcome && <p>上次结果：{checkLabel(lifecycleBinding.lastOutcome)}</p>}
      {lifecycleBinding.stoppedAt && <p>最近记录的停止时间 <LocalDateTime value={lifecycleBinding.stoppedAt} />。停止期间不做间隔巡查。</p>}
      {snapshot && <PatrolCheckHistory checks={lifecycleBinding.recentChecks} title="所选授权的近期启动与间隔检查"
        empty={readReady ? '此授权暂无可回查的触发来源。' : '上次读取时暂无触发记录。'} occurrences={state.occurrences} tasksById={tasksById} onViewHandoff={onViewHandoff}
        area="lifecycle" busy={busy || working} readFeedback={readFeedback?.area === 'lifecycle' ? readFeedback : null} />}
      <details className="ceo-lifecycle-settings">
        <summary>生命周期设置</summary>
        <p>默认关闭。启用后插件运行期间按间隔检查；下次插件启动时也检查一次。业务状态变化会尝试创建受控分析任务，可能消耗所选授权的巡查和模型额度，范围仍限于该授权。不创建 DSH Schedule。关闭插件时记录停止状态，不新启动任务。</p>
        <div className="ceo-patrol-fields">
        <label>生命周期项目<select value={lifecycleProject} disabled={!lifecycleProjectNames.length || working} onChange={(event) => {
          lifecycleDraft.current = true;
          setLifecycleProjectOverride(event.target.value); setLifecycleGrantId('');
        }}><option value="">先选择项目</option>{lifecycleProjectNames.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
        <label>生命周期巡查授权<select value={lifecycleGrant ? lifecycleGrantId : ''} disabled={!lifecycleProject || working}
          onChange={(event) => { lifecycleDraft.current = true; setLifecycleProjectOverride(lifecycleProject); setLifecycleGrantId(event.target.value); }}>
        <option value="">选择此项目已签发且有效的授权</option>{lifecycleGrants
          .map((grant) => <option key={grant.grantId} value={grant.grantId}>{grantOptionLabel(grant)}</option>)}
        </select></label>
        <label>运行间隔<select value={lifecycleIntervalMinutes} disabled={working}
        onChange={(event) => { lifecycleDraft.current = true; setLifecycleIntervalMinutes(Number(event.target.value)); }}>
        <option value={60}>60 分钟（默认）</option><option value={30}>30 分钟</option>
        </select></label>
        </div>
        {lifecycleGrant && <PatrolGrantSelection grant={lifecycleGrant} cardTitle={grantCardTitle(lifecycleGrant)} />}
        {readReady && lifecycleGrantId && !lifecycleGrant && <p role="status">原选生命周期授权已不可用，请重新选择。</p>}
        {lifecycleEnabled && !lifecycleGrantId && <p role="status">启用前请选择此项目的有效授权。</p>}
        <label className="ceo-patrol-check"><input type="checkbox" checked={lifecycleEnabled} disabled={working}
        onChange={(event) => { lifecycleDraft.current = true; setLifecycleEnabled(event.target.checked); }} />启用插件启动与运行间隔巡查</label>
        <button type="button" className="button button-primary" disabled={!snapshot || working || (lifecycleEnabled && (!readReady || !lifecycleGrant))}
        onClick={() => void saveLifecyclePatrol()}>{lifecycleEnabled ? '保存并启用生命周期巡查' : '关闭并保存生命周期巡查'}</button>
        {showActionFeedback('lifecycle')}
        {lifecycleBinding.lastReason && <details><summary>查看上次错误详情</summary><code>{lifecycleBinding.lastReason}</code></details>}
      </details>
    </section>}

    <section className="ceo-patrol-card" aria-label="授权与任务记录">
      <div className="ceo-patrol-records-heading">
        <h4 ref={recordsHeading} tabIndex={-1}>授权与任务记录</h4>
        <label>记录项目<select value={recordProjectOverride} disabled={!recordProjectNames.length}
          onChange={(event) => setRecordProjectOverride(event.target.value)}>
          <option value="">{projectName ? `跟随授权表单 · ${projectName}` : '选择项目'}</option>
          {recordProjectNames.map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
      </div>
      {showActionFeedback('records')}
      <p>若结果为阻止或未知，请由 Owner 人工核对来源和实际状态；本面板不会自动恢复、重试或关闭任务。</p>
      {readReady && !recordProjectNames.length && <p>暂无可查阅的项目。</p>}
      {recordProject && (recordGrants.length > 0 || recordOccurrences.length > 0
        ? <p role="status">{!readReady && '上次读取 · '}{recordGrants.length} 项授权 · {recordOccurrences.length} 条任务记录</p>
        : readReady && <p role="status">此项目暂无授权或任务记录。</p>)}
      {recordGrants.map((grant) => <article className="ceo-patrol-record" key={grant.grantId}>
        <div className="ceo-patrol-record-meta"><b>{grantCardTitle(grant)}</b><span>{grantLabel(grant)} · 到期 {formatLocalDateTime(grant.expiresAt)}</span></div>
        <p>巡查 {grant.patrols}/{grant.maxPatrols} · 派发 {grant.dispatches}/{grant.maxDispatches} · 模型请求 {grant.modelRequests}/{grant.maxModelRequests}</p>
        <details><summary>授权详情</summary><p>项目 {grant.projectName} · 卡片 {grant.cardId} · Agent {grant.agentId}</p>
          <p>模型 {grant.provider}/{grant.model} · 正文读取 {grant.dataScope?.allowArchiveExcerpts ? '允许受限范围' : '关闭'}</p>
          <code>{grant.grantId}</code></details>
        {ceoPatrolGrantCanBeRevoked(grant) && <button type="button" className="button" disabled={working}
          onClick={() => void revoke(grant)}>撤回授权</button>}
      </article>)}
      {readFeedback?.area === 'records' && !recordOccurrences.some(({ occurrenceId }) => occurrenceId === readFeedback.id) && readFeedback.content}
      {recordOccurrences.map((occurrence) => <article className="ceo-patrol-record" key={occurrence.occurrenceId}>
        <PatrolTask handoffId={occurrence.handoffId} tasksById={tasksById} onViewHandoff={onViewHandoff}
          busy={busy || working} location={{ area: 'records', id: occurrence.occurrenceId }} />
        {readFeedback?.area === 'records' && readFeedback.id === occurrence.occurrenceId && readFeedback.content}
        <div className="ceo-patrol-record-meta">
          <b>{occurrenceLabel(occurrence.status)}</b><span>{occurrence.triggerSource === 'plugin-lifecycle' ? '插件生命周期' : 'DSH Schedule'}</span>
          <span><LocalDateTime value={occurrence.scheduledAt} /></span>
        </div>
        {ceoOccurrenceNeedsOwnerReview(occurrence)
          && <p role="alert">需由 Owner 人工核对来源与实际结果。此处不会自动恢复、重试或关闭任务。</p>}
        <details><summary>任务记录详情</summary><p>巡查 {occurrence.occurrenceId} · 授权 {occurrence.grantId}</p>
          <p>原因 {occurrence.reason || '无'}</p>{tasksById.has(occurrence.handoffId) && <code>{occurrence.handoffId}</code>}</details>
      </article>)}
    </section>
  </section>
    <CeoControlledRecoveryActions adapter={adapter} occurrences={state.occurrences} handoffs={handoffs} busy={busy || working} canResume={readReady}
      onUpdated={async () => {
        await refresh();
        await onUpdated?.();
      }} />
  </>;
}

function PatrolGrantSelection({ grant, cardTitle }) {
  return <p className="ceo-patrol-grant-selection">
    <b>{cardTitle}</b>到期 {formatLocalDateTime(grant.expiresAt)} · 档案正文{grant.dataScope?.allowArchiveExcerpts ? '允许受限读取' : '关闭'} · 编号末尾 {grant.grantId.slice(-8)}
  </p>;
}

function PatrolTask({ handoffId, tasksById, onViewHandoff, busy, location }) {
  if (!handoffId) return <p>尚未关联任务。</p>;
  const handoff = tasksById.get(handoffId);
  if (!handoff) return <p>当前未读到关联任务 · <code>{handoffId}</code></p>;
  const goal = taskGoalPreview(handoff.goal?.trim() || `任务 ${handoffId}`);
  return <div className="ceo-patrol-task">
    <b>{goal}</b>
    {typeof onViewHandoff === 'function' && <button type="button" className="button" disabled={busy} aria-label={`查看关联任务：${goal} · 任务编号末尾 ${handoffId.slice(-8)}`}
      onClick={(event) => onViewHandoff(handoff, { preserveSameCardDraft: true, overviewTaskSource: 'patrol', trigger: event.currentTarget, ceoReadLocation: location })}>查看关联任务</button>}
  </div>;
}

function PatrolCheckHistory({ checks, title, empty, occurrences, tasksById, onViewHandoff, area, busy, readFeedback }) {
  const [open, setOpen] = useState(false);
  const feedbackInCheck = open && checks?.some(({ id }) => id === readFeedback?.id);
  return <><details onToggle={({ currentTarget }) => setOpen(currentTarget.open)}><summary>{title}</summary>
    {checks?.length ? <ul>{checks.map((check) => {
      const occurrence = occurrences.find((entry) => entry.occurrenceId === check.relatedOccurrenceId);
      const occurrenceStatus = check.occurrenceStatus ?? occurrence?.status;
      const handoffId = check.handoffId ?? occurrence?.handoffId;
      const source = check.trigger === 'startup' ? '插件启动' : check.trigger === 'interval' ? '运行期间定时' : 'DSH 计划收件';
      const unknown = check.admissionUnknown === 1 || check.reason === 'ceo-controlled-shared-outcome-unknown';
      return <li className="ceo-patrol-record" key={check.id}>
        <b>{source} · {unknown ? '结果待人工核对' : checkLabel(check.outcome)}</b> · <LocalDateTime value={check.checkedAt} />
        {check.currentSchedule === 0 && <p>此前的计划</p>}
        {check.reason && <p>{checkReason(check.reason)}</p>}
        {check.delayedIntervals > 0 && <p>本次定时回调延迟跨过 {check.delayedIntervals} 个间隔，未补跑。</p>}
        {occurrenceStatus && <p>关联任务现况 · {occurrenceLabel(occurrenceStatus)}</p>}
        {handoffId && <PatrolTask handoffId={handoffId} tasksById={tasksById} onViewHandoff={onViewHandoff}
          busy={busy} location={{ area, id: check.id }} />}
        {readFeedback?.id === check.id && feedbackInCheck && readFeedback.content}
      </li>;
    })}</ul> : <p>{empty}</p>}
  </details>{!feedbackInCheck && readFeedback?.content}</>;
}

function PathList({ paths, empty }) {
  const list = Array.isArray(paths) ? paths : [];
  return list.length ? <ul>{list.map((path) => <li key={path}><code>{path}</code></li>)}</ul> : <p>{empty}</p>;
}
