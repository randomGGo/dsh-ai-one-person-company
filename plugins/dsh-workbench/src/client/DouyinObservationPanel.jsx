import React, { useEffect, useMemo, useRef, useState } from 'react';
import { DouyinObservationImport } from './DouyinObservationImport.jsx';
import { cardSelectionContexts } from './workspace-navigation.mjs';
import { formatLocalDateTime as formatDate } from '../shared/local-dates.mjs';
import { DOUYIN_AUDIENCE_METRICS, DOUYIN_WORK_METRICS, douyinDraftSources, douyinDraftUsesSample, douyinSourceKind } from '../shared/douyin-observation.mjs';

const STATUS_TEXT = {
  not_synced: '尚未同步',
  account_ready: '账号已核对，可手动同步',
  account_probe_in_progress: '账号核对中',
  reading: '读取中',
  ok: '读取成功',
  partial: '数据部分缺失',
  partial_data: '数据部分缺失',
  login_required: '需要登录',
  login_window_open: '请先关闭登录窗口',
  verification_required: '需要人工完成验证',
  unknown_page: '页面位置变化',
  layout_changed: '页面布局变化',
  account_changed: '账号与绑定不一致',
  account_identity_unknown: '无法确认当前账号',
  selected_work_not_found: '当前加载列表未找到指定作品',
  selected_work_ambiguous: '作品标识有歧义',
  audience_period_unconfirmed: '统计周期未确认',
  audience_metrics_missing: '统计项缺失',
  observation_time_invalid: '观察时间无效',
  work_coverage_unknown: '作品覆盖范围未确认',
  publication_order_unconfirmed: '同日作品发布顺序未确认',
  already_attempted_today: '今天已自动同步',
  backoff: '同步暂缓',
  automatic_paused: '自动观察已暂停，请完成登录并手动核对',
  tracking_disabled: '每日跟踪未启用',
  account_unbound: '尚未绑定账号',
  read_error: '读取失败',
  invalid_observation: '读取结果格式异常',
  local_import: '本机观察记录',
  import_saved: '来源、指标和观察时间已保存。',
  already_imported: '这份快照已导入，已打开原记录。',
  'douyin-import-card-required': '请选择仍由负责人管理的业务卡片。',
  'douyin-import-binding-changed': '卡片的账号绑定已变化，请核对后再保存。',
  'douyin-import-separate-sample-card': '演练样例和实际数据请使用不同卡片。',
  'douyin-import-source-invalid': '请填写一行不超过 120 字的来源说明。',
  'douyin-import-time-invalid': '请填写有效且已发生的北京时间。',
  'douyin-import-period-invalid': '统计日期首尾应共 7 天，截止日不可晚于观察日。',
  'douyin-import-metric-required': '至少填写一项账号或作品指标。',
  'douyin-import-metric-invalid': '作品及账号计数使用非负整数，粉丝净增可为负数，百分比填 0 到 100。',
  'douyin-import-works-invalid': '请核对作品标题、可选作品 ID 和发布日。发布日不可晚于观察日。',
  'douyin-import-works-duplicate': '作品重复。如同一天出现同名作品，请提供各自的作品 ID。',
  'douyin-trial-source-mismatch': '请选择相同来源类型的基线与试验快照。',
  'douyin-video-draft-version-changed': '服务端已有新版草稿，请核对最新版本后再保存或交办。',
};

export function buildVideoTeamHandoffMarkdown(draft) {
  const text = (value) => typeof value === 'string' ? value : '';
  const lines = (value) => Array.isArray(value) ? value.filter((line) => typeof line === 'string' && line.trim()) : [];
  const missingSharedMetric = draft?.evidence?.comparisonReason === 'missing_shared_metric';
  const quality = missingSharedMetric ? '两份快照没有共同的作品指标，当前不可比较。' : ({ insufficient_baseline: '证据不足：缺少基线，单次快照不能判断趋势或原因。', comparable: '发布后观察时长已对齐；只能描述观察到的差异，不能据此推断因果。', not_aligned: '发布后观察时长未对齐，当前不可比较。', baseline_missing: '缺少基线，当前不可比较。' })[draft?.evidenceQuality] ?? '证据质量待核验。';
  const comparability = missingSharedMetric ? '补齐同一作品指标后再比较。' : ({ comparable: '发布后观察时长已对齐，可对照同类观察范围；不代表因果。', not_aligned: '发布后观察时长未对齐，不作效果比较。', baseline_missing: '缺少基线，不作效果比较。', insufficient_baseline: '当前只有单次快照，尚不能判断变化。' })[draft?.evidence?.comparability ?? draft?.evidenceQuality] ?? '可比性待核验，不据此判断因果。';
  const facts = Array.isArray(draft?.facts) ? draft.facts : [];
  const scopes = [...new Set(facts.map((fact) => fact?.scope).filter((scope) => ['video', 'account_7_day'].includes(scope)))];
  const scopeLabels = scopes.map((scope) => scope === 'video' ? '作品维度' : '账号近 7 天维度');
  const observationTimes = [...new Set([
    draft?.evidence?.observedAt,
    draft?.evidence?.baselineObservedAt,
    draft?.evidence?.trialObservedAt,
  ].filter((value) => typeof value === 'string' && !Number.isNaN(Date.parse(value))).map((value) => new Date(value).toISOString()))];
  const imported = douyinDraftSources(draft?.evidence);
  const periodLines = [
    ['粉丝统计周期', draft?.evidence?.audiencePeriod],
    ['试验粉丝统计周期', draft?.evidence?.trialAudiencePeriod],
    ['基线粉丝统计周期', draft?.evidence?.baselineAudiencePeriod],
  ].filter(([, value]) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2} 至 \d{4}-\d{2}-\d{2}$/.test(value));
  const evidenceLines = [
    ...(imported.length ? imported.map(([label, source]) => `- ${label}：${douyinSourceKind(source)}。原始记录在工作台复盘草稿中核对。`)
      : ['- 来源：工作台内用户已核对的抖音创作者页面快照；系统不会从快照附带账号、作品或快照标识。']),
    `- 快照观察时间：${observationTimes.length ? observationTimes.join('；') : '未记录'}`,
    ...(imported.length ? periodLines.map(([label, value]) => `- ${label}：${value}`) : []),
    `- 事实范围：${scopeLabels.length ? scopeLabels.join('、') : '未记录'}`,
    '- 数据数值仍在工作台快照中核对；系统不会附带快照指标数值。',
  ];
  const acceptance = lines(draft?.acceptance);
  return [
    '# 视频团队交接单',
    '',
    '> 包含当前编辑框中的草稿文本。未点击“保存编辑”的修改不会写回工作台；下载不会创建交办、修改数据库或对外发送。编辑框文字会原样导出，分享前请核对填写内容。',
    '',
    '## 试做目标与结构方向',
    text(draft?.goal) || '待填写',
    '',
    '## 待验证假设',
    ...(lines(draft?.hypotheses).length ? lines(draft.hypotheses).map((line) => `- ${line}`) : ['- 待填写']),
    '',
    '## 交付物',
    text(draft?.deliverable) || '待填写',
    '',
    ...(typeof draft?.script === 'string' ? ['## 试做脚本', draft.script || '待填写', ''] : []),
    '## 验收标准',
    ...(acceptance.length ? acceptance.map((line) => `- ${line}`) : ['- 待填写']),
    '',
    '## 证据质量与事实范围',
    quality,
    ...evidenceLines,
    '',
    '## 试验可比性与结论边界',
    comparability,
    '- 若观察时长、作品范围或统计周期不一致，标记为不可比较；差异不能单独作为内容调整有效的因果证据。',
    '',
    '## 导出范围与隐私',
    '- 导出可编辑的交接文字，以及来源类型、统计周期、观察时间、证据质量和事实范围。',
    '- 系统不会从快照附带账号标识、作品/快照 ID、内部路径、令牌或指标数值；编辑框文字原样保留，可能包含用户自行粘贴的信息。',
    '',
  ].join('\n');
}

export function downloadVideoTeamHandoffMarkdown(draft, { documentRef = document, urlApi = URL, now = new Date() } = {}) {
  const content = buildVideoTeamHandoffMarkdown(draft);
  const filename = `视频团队交接单-${now.toISOString().slice(0, 10)}.md`;
  const url = urlApi.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
  const link = documentRef.createElement('a');
  link.href = url;
  link.download = filename;
  documentRef.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => urlApi.revokeObjectURL(url), 0);
  return { filename, content };
}

export function DouyinObservationPanel({ adapter, cards = [], refreshToken = 0, onCreateHandoffDraft, onViewLinkedHandoff, projectScope = false, onObservationChanged }) {
  const [state, setState] = useState(null);
  const availableCards = useMemo(() => cards.filter((card) => card.responsibleAgentId && !card.deletedAt), [cards]);
  const [selectedCardId, setSelectedCardId] = useState(() => availableCards[0]?.id ?? '');
  const cardContexts = useMemo(() => cardSelectionContexts(availableCards, { showProject: true }), [availableCards]);
  const [legacyClaimIdentity, setLegacyClaimIdentity] = useState('');
  const [snapshots, setSnapshots] = useState([]);
  const [viewedSnapshot, setViewedSnapshot] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [draftEdits, setDraftEdits] = useState(() => new Map());
  const [selectedDraftId, setSelectedDraftId] = useState('');
  const [accountConfirmed, setAccountConfirmed] = useState(false);
  const [trackingConfirmed, setTrackingConfirmed] = useState(false);
  const [clearConfirmed, setClearConfirmed] = useState(false);
  const [selectedWorkDraft, setSelectedWorkDraft] = useState({ workId: '', title: '', releaseDate: '' });
  const [baselineDraft, setBaselineDraft] = useState({ snapshotId: '', workKey: '', publishedAt: '' });
  const [trialDraft, setTrialDraft] = useState({ snapshotId: '', workKey: '', publishedAt: '' });
  const [trialConfirmed, setTrialConfirmed] = useState(false);
  const [trials, setTrials] = useState([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const refreshSequence = useRef(0);
  const operationSequence = useRef(0);
  const mounted = useRef(true);
  const viewScope = useRef({ adapter: null, cardId: null, epoch: 0 });
  const selectedBinding = state?.accounts?.find((item) => item.cardId === selectedCardId) ?? null;
  const accountIdentity = selectedBinding?.accountIdentity ?? null;
  if (viewScope.current.adapter !== adapter || viewScope.current.cardId !== selectedCardId) {
    viewScope.current = { adapter, cardId: selectedCardId, epoch: viewScope.current.epoch + 1 };
    refreshSequence.current++;
    operationSequence.current++;
  }

  const renderedViewScope = { ...viewScope.current };
  const captureViewScope = () => renderedViewScope;
  const isCurrentView = (scope) => scope.epoch === viewScope.current.epoch
    && scope.adapter === viewScope.current.adapter && scope.cardId === viewScope.current.cardId && mounted.current;
  const invalidateViewScope = (cardId = selectedCardId) => {
    viewScope.current = { adapter, cardId, epoch: viewScope.current.epoch + 1 };
    refreshSequence.current++;
    operationSequence.current++;
  };

  const refresh = async (scope = captureViewScope()) => {
    const sequence = ++refreshSequence.current;
    const nextState = await adapter.getDouyinObservationState(selectedCardId || undefined);
    if (!isCurrentView(scope) || sequence !== refreshSequence.current) return;
    const selectedIdentity = nextState.binding?.accountIdentity ?? null;
    const [nextSnapshots, nextDrafts, nextTrials] = selectedIdentity
      ? await Promise.all([adapter.listDouyinObservationSnapshots(selectedIdentity), adapter.listDouyinObservationDrafts(selectedIdentity), adapter.listDouyinTrialRecords(selectedIdentity)])
      : [[], [], []];
    if (!isCurrentView(scope) || sequence !== refreshSequence.current) return;
    setState(nextState); setSnapshots(nextSnapshots); setDrafts(nextDrafts); setTrials(nextTrials);
    setSelectedWorkDraft({ workId: nextState.binding?.selectedWork?.workId ?? '', title: nextState.binding?.selectedWork?.title ?? '', releaseDate: nextState.binding?.selectedWork?.releaseDate ?? '' });
    setSelectedDraftId((current) => nextDrafts.some((item) => item.id === current) ? current : nextDrafts[0]?.id ?? '');
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      refreshSequence.current++;
      operationSequence.current++;
    };
  }, []);

  useEffect(() => {
    const scope = captureViewScope();
    const request = refresh(scope);
    const sequence = refreshSequence.current;
    request.catch((reason) => { if (isCurrentView(scope) && sequence === refreshSequence.current) setError(statusMessage(reason)); });
    return () => { if (sequence === refreshSequence.current) refreshSequence.current++; };
  }, [adapter, refreshToken, selectedCardId]);

  useEffect(() => {
    setState(null); setSnapshots([]); setViewedSnapshot(null); setDrafts([]); setTrials([]); setSelectedDraftId('');
    setDraftEdits(new Map());
    setSelectedWorkDraft({ workId: '', title: '', releaseDate: '' });
    setLegacyClaimIdentity(''); setAccountConfirmed(false); setTrackingConfirmed(false); setClearConfirmed(false); setTrialConfirmed(false);
    setBaselineDraft({ snapshotId: '', workKey: '', publishedAt: '' }); setTrialDraft({ snapshotId: '', workKey: '', publishedAt: '' });
    setBusy(false); setNotice(''); setError('');
  }, [adapter, selectedCardId]);

  useEffect(() => {
    if (!selectedCardId && availableCards.length) setSelectedCardId(availableCards[0].id);
  }, [availableCards, selectedCardId]);

  const savedDraft = drafts.find((item) => item.id === selectedDraftId) ?? null;
  const localEdit = draftEdits.get(selectedDraftId);
  const draftBase = savedDraft ? savedDraft.editVersion ?? JSON.stringify(editableDraftFields(savedDraft)) : null;
  const draftConflict = Boolean(savedDraft && localEdit && (savedDraft.linkedHandoffId || localEdit.base !== draftBase));
  const selectedDraft = savedDraft && localEdit && !savedDraft.linkedHandoffId ? { ...savedDraft, ...localEdit.changes } : savedDraft;
  const latestSnapshot = state?.latestSnapshot ?? snapshots[0] ?? null;
  const snapshot = viewedSnapshot?.accountIdentity === accountIdentity ? viewedSnapshot : latestSnapshot;
  const localBinding = ['manual-import', 'sample-import'].includes(selectedBinding?.readerScope);

  const perform = async (action, successText, refreshAfter = true) => {
    const scope = captureViewScope();
    if (!isCurrentView(scope)) return null;
    const operation = ++operationSequence.current;
    const isCurrentOperation = () => isCurrentView(scope) && operationSequence.current === operation;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await action({ isCurrent: isCurrentOperation });
      if (!isCurrentOperation()) return null;
      setNotice(successText ?? (result?.message ? `${result.message}；未保存作品或粉丝数据` : STATUS_TEXT[result?.status] ?? '已更新'));
      if (refreshAfter) await refresh(scope);
      return result;
    } catch (reason) {
      if (!isCurrentOperation()) return null;
      setError(statusMessage(reason));
      if (refreshAfter) await refresh(scope).catch(() => {});
      return null;
    } finally { if (isCurrentOperation()) setBusy(false); }
  };

  const probe = () => perform(async () => {
    const result = await adapter.probeDouyinAccount({ cardId: selectedCardId });
    return { ...result, message: result.accountIdentity ? `${STATUS_TEXT[result.status] ?? result.status}：${result.accountIdentity}` : `${STATUS_TEXT[result.status] ?? result.status}${result.accountDisplayName ? `（当前可见名称：${result.accountDisplayName}；还缺稳定抖音号）` : ''}` };
  });
  const importObservation = (kind, data) => perform(async ({ isCurrent }) => {
    const result = await adapter.importDouyinObservation({ cardId: selectedCardId, accountIdentity, kind, ...(data ? { data } : {}) });
    if (isCurrent()) {
      setViewedSnapshot(result.snapshot);
      void onObservationChanged?.().catch(() => {});
    }
    return { ...result, status: result.duplicate ? 'already_imported' : 'import_saved' };
  });

  const saveSelection = () => perform(() => adapter.setDouyinSelectedWork({ accountIdentity, selection:
    selectedWorkDraft.workId.trim()
      ? { workId: selectedWorkDraft.workId.trim(), ...(selectedWorkDraft.title.trim() && selectedWorkDraft.releaseDate ? { title: selectedWorkDraft.title.trim(), releaseDate: selectedWorkDraft.releaseDate } : {}) }
      : selectedWorkDraft.title.trim() && selectedWorkDraft.releaseDate
        ? { title: selectedWorkDraft.title.trim(), releaseDate: selectedWorkDraft.releaseDate }
        : null,
  }), '作品选择已保存');

  const createDraft = (snapshot, work) => perform(async ({ isCurrent }) => {
    const draft = await adapter.createDouyinVideoHandoffDraft({ snapshotId: snapshot.id, work, accountIdentity });
    if (isCurrent()) setSelectedDraftId(draft.id);
    return draft;
  }, '已生成可编辑复盘草稿；当前基线不足以判断趋势');

  const persistDraft = async (isCurrent) => {
    const saved = await adapter.updateDouyinVideoHandoffDraft({ draftId: selectedDraft.id, changes: editableDraftFields(selectedDraft), accountIdentity,
      ...(savedDraft.editVersion ? { expectedEditVersion: savedDraft.editVersion } : {}) });
    if (isCurrent()) {
      setDrafts((old) => old.map((item) => item.id === saved.id ? saved : item));
      discardDraftEdit(saved.id);
    }
    return saved;
  };
  const saveDraft = () => perform(({ isCurrent }) => persistDraft(isCurrent), '复盘草稿已保存');
  const saveTrial = () => perform(async ({ isCurrent }) => {
    const trialSnapshot = snapshots.find((item) => item.id === trialDraft.snapshotId);
    const trialWork = parseWorkKey(trialDraft.workKey, trialSnapshot);
    const baselineSnapshot = snapshots.find((item) => item.id === baselineDraft.snapshotId);
    const baselineWork = parseWorkKey(baselineDraft.workKey, baselineSnapshot);
    const record = await adapter.createDouyinVideoTrialRecord({
      trialSnapshotId: trialSnapshot?.id, trialWork, trialPublishedAt: shanghaiTimestamp(trialDraft.publishedAt), confirmedPublished: true, accountIdentity,
      ...(baselineSnapshot && baselineWork ? { baselineSnapshotId: baselineSnapshot.id, baselineWork, baselinePublishedAt: shanghaiTimestamp(baselineDraft.publishedAt) } : {}),
    });
    if (isCurrent()) setSelectedDraftId(record.draft.id);
    return record;
  }, '已保存用户确认的新作品对照草稿；结果不作因果推断');

  const handoffDraft = () => perform(async ({ isCurrent }) => {
    const saved = await persistDraft(isCurrent);
    if (!isCurrent()) return null;
    await onCreateHandoffDraft({ ...saved, accountIdentity, cardId: selectedCardId });
    if (!isCurrent()) return null;
    return { status: 'draft_sent' };
  }, '已放入普通交办编辑器；提交后由工作台关联草稿');
  const openLinkedHandoff = () => perform(async ({ isCurrent }) => {
    const linkedId = savedDraft?.linkedHandoffId;
    const handoff = await adapter.getHandoff(linkedId);
    if (!isCurrent()) return null;
    if (!linkedId || handoff?.id !== linkedId || handoff.cardId !== selectedCardId) {
      throw new Error('关联交办与当前草稿或业务卡片不匹配，请刷新后重试。');
    }
    if (!onViewLinkedHandoff(handoff)) throw new Error('请先保存或放弃其他编辑，再打开关联交办。');
    return handoff;
  }, '已打开关联交办。', false);
  const trialSnapshot = snapshots.find((item) => item.id === trialDraft.snapshotId) ?? null;
  const baselineSnapshot = snapshots.find((item) => item.id === baselineDraft.snapshotId) ?? null;
  const baselineWork = parseWorkKey(baselineDraft.workKey, baselineSnapshot);
  const eligibleBaselines = snapshots.filter((item) => item.id !== trialDraft.snapshotId
    && (!trialSnapshot || item.source?.kind === trialSnapshot.source?.kind));

  return <section className="handoff-box douyin-observation-panel" aria-label="抖音数据观察">
    <div className="section-title"><h3>抖音创作者数据</h3></div>
    <p className="note">选择业务卡片后，可查看对应观察快照、拟订选题和脚本，再提交给项目负责人。</p>
      <label>业务卡片<select disabled={busy} value={selectedCardId} onChange={(event) => { const cardId = event.target.value; if (cardId === selectedCardId) return; invalidateViewScope(cardId); setSelectedCardId(cardId); setLegacyClaimIdentity(''); setState(null); setSnapshots([]); setDrafts([]); setTrials([]); setSelectedDraftId(''); setSelectedWorkDraft({ workId: '', title: '', releaseDate: '' }); setBusy(false); setNotice(''); setError(''); setAccountConfirmed(false); setTrackingConfirmed(false); setClearConfirmed(false); setTrialConfirmed(false); setBaselineDraft({ snapshotId: '', workKey: '', publishedAt: '' }); setTrialDraft({ snapshotId: '', workKey: '', publishedAt: '' }); }}><option value="">选择已负责的业务卡片</option>{availableCards.map((card) => <option key={card.id} value={card.id}>{[card.title, cardContexts.get(card.id)].filter(Boolean).join(' · ')}</option>)}</select></label>
    {state && selectedCardId && typeof adapter.importDouyinObservation === 'function' && <DouyinObservationImport key={selectedCardId} binding={selectedBinding} busy={busy} onImport={importObservation} />}
    {!localBinding && <div className="button-row"><button className="button" type="button" disabled={busy || !selectedCardId} onClick={() => perform(() => adapter.openDouyinLogin(selectedCardId), '已打开该卡片专用登录窗口；登录后关闭窗口再核对账号')}>打开抖音登录窗口</button>
      <button className="button" type="button" disabled={busy || !selectedCardId} onClick={probe}>核对当前账号</button>
      {!projectScope && state?.binding && <button className="button button-primary" type="button" disabled={busy} onClick={() => perform(() => adapter.syncDouyinObservation(accountIdentity))}>手动同步</button>}
    </div>}
    {!localBinding && state?.probe && <p role="status">最近账号核对：{STATUS_TEXT[state.probe.status] ?? state.probe.status}{state.probe.accountIdentity ? ` · ${state.probe.accountIdentity}` : state.probe.accountDisplayName ? ` · 可见名称“${state.probe.accountDisplayName}”，缺少稳定抖音号/账号 ID` : ''} · {formatDate(state.probe.observedAt)}。核对不会保存统计数据。</p>}
    {!state?.binding ? <div className="douyin-observation-binding">
      {state?.accounts?.some((item) => !item.cardId && item.readerScope === 'legacy') && <div><p>检测到旧单账号记录。可以明确绑定到所选业务卡片；此操作保留旧账号标识与历史观察，不会打开浏览器或重新读取账号。</p><label>待认领的旧账号<select disabled={busy} value={legacyClaimIdentity} onChange={(event) => { setLegacyClaimIdentity(event.target.value); setAccountConfirmed(false); }}><option value="">选择待认领的旧账号</option>{state.accounts.filter((item) => !item.cardId && item.readerScope === 'legacy').map((item) => <option key={item.accountIdentity} value={item.accountIdentity}>{item.accountIdentity}</option>)}</select></label><label><input type="checkbox" disabled={busy || !legacyClaimIdentity || !selectedCardId} checked={accountConfirmed} onChange={(event) => setAccountConfirmed(event.target.checked)} />我确认将旧账号 {legacyClaimIdentity || '（未选择）'} 绑定到此业务卡片</label><button className="button button-primary" type="button" disabled={busy || !selectedCardId || !legacyClaimIdentity || !accountConfirmed} onClick={() => perform(() => adapter.bindDouyinAccount({ accountIdentity: legacyClaimIdentity, cardId: selectedCardId, claimExisting: true, confirmed: true }), '旧账号历史已绑定到业务卡片；未读取账号数据')}>确认绑定旧账号</button></div>}
      <p>请先打开专用登录窗口并登录，然后关闭窗口、核对当前账号。绑定只接受最近核对到的账号标识。</p>
      <label><input type="checkbox" disabled={busy || state?.probe?.status !== 'ok'} checked={accountConfirmed} onChange={(event) => setAccountConfirmed(event.target.checked)} />我确认绑定账号 {state?.probe?.accountIdentity || '（尚未核对）'}，之后只读取该账号</label>
      <button className="button button-primary" type="button" disabled={busy || !selectedCardId || !accountConfirmed || state?.probe?.status !== 'ok' || !state?.probe?.accountIdentity} onClick={() => perform(() => adapter.bindDouyinAccount({ accountIdentity: state.probe.accountIdentity, cardId: selectedCardId, confirmed: true }), '账号已绑定到业务卡片；每日跟踪仍关闭')}>确认绑定观察账号</button>
    </div> : <div className="douyin-observation-binding">
      {localBinding ? <p className="note">此卡片使用本机观察记录。</p> : <>
      <p><b>当前绑定账号：</b>{state.binding.accountIdentity}</p>
      <p><b>最近状态：</b>{STATUS_TEXT[state.binding.lastStatus] ?? state.binding.lastStatus}{state.binding.lastAttemptDay ? ` · ${state.binding.lastAttemptDay}` : ''}</p>
      {state.binding.lastSuccessAt && <p><b>最近成功观察：</b>{formatDate(state.binding.lastSuccessAt)} · 快照 {state.binding.lastSnapshotId}</p>}
      {state.binding.nextAllowedAt && <p><b>自动同步暂缓至：</b>{formatDate(state.binding.nextAllowedAt)}</p>}
      {!projectScope && (!state.binding.trackingEnabled ? <><label><input type="checkbox" disabled={busy} checked={trackingConfirmed} onChange={(event) => setTrackingConfirmed(event.target.checked)} />启用该账号每天至多一次的只读自动观察</label><button className="button" type="button" disabled={busy || !trackingConfirmed} onClick={() => perform(() => adapter.enableDouyinTracking({ accountIdentity, confirmed: true }), '每日观察已启用')}>启用每日观察</button></> : <button className="button" type="button" disabled={busy} onClick={() => perform(() => adapter.disableDouyinTracking(accountIdentity), '每日观察已关闭')}>关闭每日观察</button>)}
      </>}
      <label><input type="checkbox" disabled={busy} checked={clearConfirmed} onChange={(event) => setClearConfirmed(event.target.checked)} />确认解除此卡片的账号绑定（历史快照和交接单保留）</label><button className="button" type="button" disabled={busy || !clearConfirmed} onClick={() => perform(() => adapter.clearDouyinAccountBinding({ accountIdentity, confirmed: true }), '卡片账号绑定已解除')}>解除绑定</button>
    </div>}
    {!projectScope && state?.binding && !localBinding && <div className="douyin-observation-selection">
      <h4>指定旧作品（可选）</h4>
      <p className="note">默认读取近 30 天已发布作品。旧作品需使用作品 ID，或同时提供完全匹配的标题和发布日期。</p>
      <label>作品 ID<input disabled={busy} value={selectedWorkDraft.workId} onChange={(event) => setSelectedWorkDraft((old) => ({ ...old, workId: event.target.value }))} /></label>
      <label>作品标题<input disabled={busy} value={selectedWorkDraft.title} onChange={(event) => setSelectedWorkDraft((old) => ({ ...old, title: event.target.value }))} /></label>
      <label>发布日期<input disabled={busy} type="date" value={selectedWorkDraft.releaseDate} onChange={(event) => setSelectedWorkDraft((old) => ({ ...old, releaseDate: event.target.value }))} /></label>
      <div className="button-row"><button className="button" type="button" disabled={busy || (!selectedWorkDraft.workId.trim() && (!selectedWorkDraft.title.trim() || !selectedWorkDraft.releaseDate))} onClick={saveSelection}>保存作品选择</button><button className="button" type="button" disabled={busy || !state.binding.selectedWork} onClick={() => { setSelectedWorkDraft({ workId: '', title: '', releaseDate: '' }); perform(() => adapter.setDouyinSelectedWork({ accountIdentity, selection: null }), '已恢复默认近 30 天范围'); }}>清除选择</button></div>
    </div>}
    {state?.binding && !snapshot && <p className="empty">尚无观察快照。</p>}
    {snapshot && <section aria-label="观察数据快照">
      <h4>{snapshot.id === latestSnapshot?.id ? '最近观察快照' : '所选观察快照'}</h4>
      {snapshot.id !== latestSnapshot?.id && <button className="button" type="button" onClick={() => setViewedSnapshot(null)}>返回最近观察</button>}
      <p>{douyinSourceKind(snapshot.source)}{snapshot.source ? ` · ${snapshot.source.label} · 录入于 ${formatDate(snapshot.source.importedAt)}` : ''}</p>
      <p>观察时间：{formatDate(snapshot.observedAt)} · 粉丝统计周期：{snapshot.audiencePeriod} · 来源快照：{snapshot.id}</p>
      <p className="note">{snapshot.source ? '作品范围仅含该次录入的条目。' : '作品范围仅含当时已加载页面中确认公开发布的作品。'}</p>
      {snapshot.quality !== 'complete' && <p className="note">账号未提供：{Object.keys(DOUYIN_AUDIENCE_METRICS).filter((key) => !Object.hasOwn(snapshot.audience, key)).map((key) => DOUYIN_AUDIENCE_METRICS[key]).join('、') || '其他统计项'}</p>}
      <ul>{Object.entries(snapshot.audience).map(([key, value]) => <li key={key}>{DOUYIN_AUDIENCE_METRICS[key] ?? key}：{value}</li>)}</ul>
      {snapshot.works.length === 0 && <p className="note">这份快照没有作品条目。</p>}
      <div className="handoff-list">{snapshot.works.map((work) => <article key={workKey(work)} className="handoff-row">
        <b>{work.title}</b><p>{work.releaseDate} · {snapshot.source?.kind === 'sample' ? '演练作品' : snapshot.source ? '用户录入的公开作品' : work.visibility === 'published' ? '已发布' : '未公开'}</p>
        {Object.keys(work.metrics).length ? <ul>{Object.entries(work.metrics).map(([key, value]) => <li key={key}>{DOUYIN_WORK_METRICS[key] ?? key}：{value}</li>)}</ul> : <p className="note">该作品快照未提供统计项。</p>}
        <button className="button" type="button" disabled={busy} onClick={() => createDraft(snapshot, work)}>{snapshot.source ? '生成选题与脚本草稿' : '生成复盘草稿'}</button>
      </article>)}</div>
    </section>}
    {snapshots.length > 1 && <details><summary>历史观察快照</summary><ul>{snapshots.filter((item) => item.id !== latestSnapshot?.id).map((item) => <li key={item.id}>
      <button className="button" type="button" disabled={busy || snapshot?.id === item.id} onClick={() => setViewedSnapshot(item)}>查看快照</button>
      {' '}{douyinSourceKind(item.source)} · {formatDate(item.observedAt)} · {item.audiencePeriod} · {item.works.length} 条作品 · {item.id}
    </li>)}</ul></details>}
    {state?.binding && <div className="douyin-observation-drafts"><h4>复盘草稿</h4>{drafts.length === 0 ? <p className="empty">尚无草稿；用户可从成功快照中的公开作品手动生成。</p> : <>
      <label>选择草稿<select disabled={busy} value={selectedDraft?.id ?? ''} onChange={(event) => setSelectedDraftId(event.target.value)}>{drafts.map((draft) => <option key={draft.id} value={draft.id}>{draft.title} · {formatDate(draft.updatedAt)}</option>)}</select></label>
      {selectedDraft && <>
        <p><b>证据状态：</b>{selectedDraft.evidenceQuality === 'insufficient_baseline' ? '数据不足：当前只有单次快照，尚不能判断趋势或原因。' : trialComparabilityLabel(selectedDraft.evidenceQuality, selectedDraft.evidence.comparisonReason)}</p>
        <p><b>来源：</b>{selectedDraft.kind === 'douyin_video_trial_review'
          ? `账号 ${selectedDraft.evidence.accountIdentity} · 基线快照 ${selectedDraft.evidence.baselineSnapshotId || '缺失'} · 试验快照 ${selectedDraft.evidence.trialSnapshotId} · 试验发布时间（用户确认 UTC+8）${formatDate(selectedDraft.evidence.trialPublishedAt)} · 试验发布后 ${selectedDraft.evidence.trialHoursSincePublish} 小时 · 账号统计周期 ${selectedDraft.evidence.trialAudiencePeriod}`
          : `账号 ${selectedDraft.evidence.accountIdentity} · 作品 ${selectedDraft.evidence.workId || `${selectedDraft.evidence.title} / ${selectedDraft.evidence.releaseDate}`} · 快照 ${selectedDraft.evidence.snapshotId} · ${formatDate(selectedDraft.evidence.observedAt)} · 统计周期 ${selectedDraft.evidence.audiencePeriod}`}</p>
        {douyinDraftSources(selectedDraft.evidence).map(([label, source]) => <p key={label}>{label} {douyinSourceKind(source)} · {source.label} · 录入于 {formatDate(source.importedAt)}</p>)}
        <ul><li><b>{douyinDraftSources(selectedDraft.evidence).length ? '快照所载指标' : '已观察事实'}</b>{selectedDraft.facts.map((fact, index) => <p key={index}>{(fact.scope ?? (fact.period ? 'account_7_day' : 'video')) === 'account_7_day' ? '账号近 7 天' : '作品'}{fact.side ? ` / ${fact.side === 'baseline' ? '基线' : '试验'}` : ''} · {metricLabel(fact.metric, fact.scope)}：{fact.value}{fact.period ? ` · ${fact.period}` : ''}{fact.hoursSincePublish != null ? ` · 发布后 ${fact.hoursSincePublish} 小时` : ''} · 快照 {fact.sourceSnapshotId}</p>)}</li></ul>
        <label>交办目标<input disabled={busy || Boolean(selectedDraft.linkedHandoffId)} maxLength={500} value={selectedDraft.goal} onChange={(event) => updateDraftLocal({ goal: event.target.value })} /></label>
        <label>待验证假设（每行一项）<textarea disabled={busy || Boolean(selectedDraft.linkedHandoffId)} rows={3} value={selectedDraft.hypotheses.join('\n')} onChange={(event) => updateDraftLocal({ hypotheses: splitLines(event.target.value) })} /></label>
        <label>交付物<textarea disabled={busy || Boolean(selectedDraft.linkedHandoffId)} rows={2} value={selectedDraft.deliverable} onChange={(event) => updateDraftLocal({ deliverable: event.target.value })} /></label>
        {typeof selectedDraft.script === 'string' && <label>试做脚本<textarea disabled={busy || Boolean(selectedDraft.linkedHandoffId)} rows={5} maxLength={6000} value={selectedDraft.script} onChange={(event) => updateDraftLocal({ script: event.target.value })} /></label>}
        <label>验收标准（每行一项）<textarea disabled={busy || Boolean(selectedDraft.linkedHandoffId)} rows={4} value={selectedDraft.acceptance.join('\n')} onChange={(event) => updateDraftLocal({ acceptance: splitLines(event.target.value) })} /></label>
        {selectedDraft.followUpAt && <p>24 小时可比跟进时间：{formatDate(selectedDraft.followUpAt)}。</p>}
        {localEdit && <p role="status">{draftConflict ? '已保存版本有变化。可下载当前编辑，或放弃编辑以使用最新版本。' : '当前草稿有未保存的编辑。'}
          <button className="text-link" type="button" disabled={busy} onClick={() => discardDraftEdit(selectedDraftId)}>放弃本次编辑</button></p>}
        <div className="button-row">
          {!selectedDraft.linkedHandoffId && <>
            <button className="button" type="button" disabled={busy || draftConflict} onClick={saveDraft}>保存编辑</button>
            {onCreateHandoffDraft && !douyinDraftUsesSample(selectedDraft) && <button className="button button-primary" type="button" disabled={busy || draftConflict} onClick={handoffDraft}>交给项目负责人创建普通交办</button>}
          </>}
          <button className="button" type="button" disabled={busy} onClick={() => downloadVideoTeamHandoffMarkdown(localEdit ? { ...selectedDraft, ...localEdit.changes } : selectedDraft)}>下载交接单 Markdown</button>
        </div>
        <p className="note">下载包含当前编辑框中的内容；尚未保存的修改只会进入本地文件，不会写回工作台。编辑框文字原样导出，分享前请核对填写内容；系统不会从快照附带指标数值或账号/作品/快照标识。</p>
        {selectedDraft.linkedHandoffId && <>
          <p>已关联工作台交办：{selectedDraft.linkedHandoffId}</p>
          {onViewLinkedHandoff && typeof adapter.getHandoff === 'function' && <button className="button" type="button"
            disabled={busy} onClick={openLinkedHandoff}>打开关联交办</button>}
        </>}
      </>}
    </>}</div>}
    {state?.binding && selectedBinding?.readerScope !== 'sample-import' && snapshots.length > 0 && <div className="douyin-observation-trials"><h4>新作品试验对照（可选）</h4>
      <p className="note">只记录用户已发布且有权观察的公开新作品。发布时间精确到分钟由用户确认（UTC+8）；若平台只显示日期，这不是平台验证的精确时刻。指标只对齐相同发布后时长，不代表因果。</p>
      <label>试验作品快照<select disabled={busy} value={trialDraft.snapshotId} onChange={(event) => {
        const nextId = event.target.value;
        const next = snapshots.find((item) => item.id === nextId);
        if (baselineSnapshot && (baselineSnapshot.id === nextId || baselineSnapshot.source?.kind !== next?.source?.kind)) {
          setBaselineDraft({ snapshotId: '', workKey: '', publishedAt: '' });
        }
        setTrialDraft({ snapshotId: nextId, workKey: '', publishedAt: '' });
      }}><option value="">选择成功快照</option>{snapshots.map((item) => <option key={item.id} value={item.id}>{douyinSourceKind(item.source)} · {formatDate(item.observedAt)} · {item.id}</option>)}</select></label>
      <label>试验公开作品<select disabled={busy || !trialSnapshot?.works.length} value={trialDraft.workKey} onChange={(event) => setTrialDraft((old) => ({ ...old, workKey: event.target.value }))}><option value="">选择作品</option>{trialSnapshot?.works.map((work) => <option key={workKey(work)} value={workKey(work)}>{work.title} · {work.releaseDate}</option>)}</select></label>
      <label>试验作品用户确认发布时间（UTC+8）<input disabled={busy} type="datetime-local" value={trialDraft.publishedAt} onChange={(event) => setTrialDraft((old) => ({ ...old, publishedAt: event.target.value }))} /></label>
      <label>基线快照（可选）<select disabled={busy} value={baselineDraft.snapshotId} onChange={(event) => setBaselineDraft({ snapshotId: event.target.value, workKey: '', publishedAt: '' })}><option value="">无基线</option>{eligibleBaselines.map((item) => <option key={item.id} value={item.id}>{douyinSourceKind(item.source)} · {formatDate(item.observedAt)} · {item.id}</option>)}</select></label>
      <label>基线公开作品<select disabled={busy || !baselineSnapshot?.works.length} value={baselineDraft.workKey} onChange={(event) => setBaselineDraft((old) => ({ ...old, workKey: event.target.value }))}><option value="">选择作品</option>{baselineSnapshot?.works.map((work) => <option key={workKey(work)} value={workKey(work)}>{work.title} · {work.releaseDate}</option>)}</select></label>
      {baselineSnapshot && <label>基线作品用户确认发布时间（UTC+8）<input disabled={busy} type="datetime-local" value={baselineDraft.publishedAt} onChange={(event) => setBaselineDraft((old) => ({ ...old, publishedAt: event.target.value }))} /></label>}
      <label><input type="checkbox" disabled={busy} checked={trialConfirmed} onChange={(event) => setTrialConfirmed(event.target.checked)} />我确认试验作品已经公开发布，且我有权观察该作品</label>
      <button className="button" type="button" disabled={busy || !trialConfirmed || !trialSnapshot || !trialDraft.workKey || !trialDraft.publishedAt || (baselineDraft.snapshotId && (!baselineWork || !baselineDraft.publishedAt))} onClick={saveTrial}>记录对照并生成草稿</button>
      {trials.length > 0 && <details><summary>已记录对照（{trials.length}）</summary><ul>{trials.map((trial) => <li key={trial.id}>{trial.baseline?.work.title ?? '无基线'} → {trial.trial.work.title} · {trialComparabilityLabel(trial.comparability, trial.comparisonReason)} · 草稿 {trial.draftId}</li>)}</ul></details>}
    </div>}
    {notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
  </section>;

  function updateDraftLocal(changes) {
    setDraftEdits((old) => {
      const previous = old.get(selectedDraftId);
      return new Map(old).set(selectedDraftId, {
        base: previous?.base ?? draftBase,
        changes: { ...previous?.changes, ...changes },
      });
    });
  }

  function discardDraftEdit(id) {
    setDraftEdits((old) => {
      if (!old.has(id)) return old;
      const next = new Map(old);
      next.delete(id);
      return next;
    });
  }

}

function statusMessage(reason) {
  const code = reason instanceof Error ? reason.message : String(reason);
  return STATUS_TEXT[code] ?? code;
}

function metricLabel(key, scope) {
  return (scope === 'video' ? DOUYIN_WORK_METRICS[key] : DOUYIN_AUDIENCE_METRICS[key]) ?? DOUYIN_WORK_METRICS[key] ?? key;
}

function editableDraftFields({ goal, hypotheses, deliverable, acceptance, script }) {
  return { goal, hypotheses, deliverable, acceptance, ...(typeof script === 'string' ? { script } : {}) };
}

function trialComparabilityLabel(value, reason) {
  if (reason === 'missing_shared_metric') return '缺少共同作品指标，当前不可比较';
  return ({ comparable: '发布后观察时长已对齐（误差≤1小时）', not_aligned: '观察时长未对齐，当前不可比较', baseline_missing: '缺少基线，当前不可比较' })[value] ?? value;
}

function splitLines(value) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function workKey(work) {
  return work.workId || `${work.title}\n${work.releaseDate}`;
}

function parseWorkKey(key, snapshot) {
  if (!key || !snapshot) return null;
  const work = snapshot.works.find((item) => workKey(item) === key);
  return work ? (work.workId ? { workId: work.workId } : { title: work.title, releaseDate: work.releaseDate }) : null;
}

function shanghaiTimestamp(value) {
  return `${value}:00+08:00`;
}
