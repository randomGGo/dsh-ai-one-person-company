import React, { useEffect, useRef, useState } from 'react';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { messageOf, nativeTextAuthorizationStatus, readableNativeSessionSettingsError } from './actions.mjs';
import { readWithDeadline } from './workspace-read.mjs';

export function permissionPresetLabel(option) {
  const value = typeof option === 'string' ? option : option?.value;
  const labels = { 'read-only': '仅可查看', 'workspace-write': '工作区内修改', 'danger-full-access': '完全权限', auto: '自动审查（实验）' };
  return labels[value] ?? (typeof option === 'string' ? value : option?.name ?? value);
}

export function nativeTextAuthorizationErrorMessage(error) {
  const code = typeof error === 'string' ? error : error?.message;
  const messages = {
    'target-attribution-scope-stale': '目标或候选卡范围已变化，请重新查看冻结摘要。',
    'target-attribution-scope-required': '当前授权缺少归属范围，请先撤回旧授权，再重新预览和签发。',
    'goal-target-attribution-scope-stale': '目标或候选卡范围已变化，请重新检查授权。',
    'goal-target-attribution-scope-required': '当前授权缺少归属范围，请先撤回旧授权，再重新预览和签发。',
    'goal-target-attribution-authorization-stale': '授权已撤回或过期，操作未写入。',
    'native-text-authorization-already-active': '当前已有有效授权，请先撤回后再签发新授权。',
    'native-text-authorization-preview-stale': '冻结摘要已变化，请重新查看后再签发。',
    'native-text-authorization-unavailable': '当前任务状态不支持此授权操作。',
    'archive-recovery-text-scope-required': '请为此恢复任务明确授权文字续作。',
    'archive-recovery-new-session-required': '请为此恢复任务选择新的会话。',
    'goal-workflow-continuation-file-recovery-scope-changed': '无法核实原 DSH 会话的文件工作区和权限。请先核对原会话与目录。',
    'ceo-controlled-interrupted-recovery-preview-stale': '受控续作的母授权或巡查绑定已变化，请重新查看后再签发。',
    'ceo-controlled-interrupted-recovery-authorization-stale': '母授权已撤回、过期、用尽或范围变化；请重新核对授权条件。',
  };
  return messages[code] ?? (code ? `操作失败：${code}` : '操作失败，请稍后重试。');
}

export function managedSessionChoiceBinding(handoff, authorization) {
  return JSON.stringify([handoff?.id, handoff?.execution?.status, authorization?.authorizationId, authorization?.status]);
}

export function supportsManagedSessionChoice(adapter) {
  return ['listManagedSessionReuseCandidates','previewManagedSessionReuse','issueManagedSessionHistoryGrant',
    'chooseManagedSessionForHandoff','getManagedSessionReuseChoice','revokeManagedSessionHistoryGrant']
    .every((name) => typeof adapter?.[name] === 'function');
}

export function ManagedSessionChoicePanel(props) {
  return <ManagedSessionChoice key={managedSessionChoiceBinding(props.handoff, props.authorization)} {...props} />;
}

export function OrdinaryExecutionPreparationPanel({
  adapter, handoff, authorization, allowNewAuthorization = true, allowConfiguration = true,
  busy, formatDate, onUpdated, refreshVersion = 0, startAction, authorizationReturn, sessionReturn, onContinueToSession, onChoiceUpdated,
}) {
  return <section className="ordinary-execution-preparation" aria-label="普通任务执行准备">
    <h3>执行准备</h3>
    <NativeTextAuthorizationPanel adapter={adapter} handoff={handoff} authorization={authorization}
      allowNewAuthorization={allowNewAuthorization} busy={busy} formatDate={formatDate} onUpdated={onUpdated}
      onReturnToOverview={authorizationReturn} onContinueToSession={onContinueToSession} />
    <ManagedSessionChoicePanel adapter={adapter} handoff={handoff} authorization={authorization}
      allowConfiguration={allowConfiguration} busy={busy} refreshVersion={refreshVersion} formatDate={formatDate}
      startAction={startAction} onReturnToOverview={sessionReturn} onChoiceUpdated={onChoiceUpdated} />
  </section>;
}

function boundNativeSettings(choice) {
  const saved = choice?.executionChoice?.nativeSessionSettings;
  return choice?.mode === 'new' && saved && saved.nativeAuthorizationId === choice.executionChoice.nativeAuthorizationId
    && choice.nativeSessionSettingsPathMatches !== false ? saved : null;
}

function sameNativeSelection(settings, workspaceId, permissionPreset) {
  return (settings?.workspaceId ?? '') === workspaceId && (settings?.permissionPreset ?? '') === permissionPreset;
}

function ManagedSessionChoice({ adapter, handoff, authorization, allowConfiguration = true, busy = false, refreshVersion = 0, formatDate = (value) => new Date(value).toLocaleString(), onChoiceUpdated = () => {}, onReturnToOverview, startAction }) {
  const [candidates, setCandidates] = useState(null);
  const [candidateReadFailed, setCandidateReadFailed] = useState(false);
  const [choice, setChoice] = useState(null);
  const [sessionId, setSessionId] = useState('');
  const [preview, setPreview] = useState(null);
  const [grantHours, setGrantHours] = useState('1');
  const [workspaceId, setWorkspaceId] = useState('');
  const [permissionPreset, setPermissionPreset] = useState('');
  const [pendingBinding, setPendingBinding] = useState(null);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const refreshScope = useRef(null);
  const bindingAttempt = useRef(null);
  const choiceUpdated = useRef(onChoiceUpdated);
  choiceUpdated.current = onChoiceUpdated;
  const supported = supportsManagedSessionChoice(adapter);
  const newSessionOnly = Boolean(handoff?.snapshot?.archiveRecovery);
  async function readCandidates() {
    const scope = refreshScope.current;
    if (!scope || scope.adapter !== adapter) return;
    const read = ++scope.candidateRead;
    const isCurrent = () => refreshScope.current === scope && read === scope.candidateRead;
    setCandidates(null); setCandidateReadFailed(false);
    try {
      const items = await adapter.listManagedSessionReuseCandidates(handoff.id);
      if (!Array.isArray(items)) throw new Error('managed-session-candidates-invalid');
      if (isCurrent()) setCandidates(items);
    } catch {
      if (isCurrent()) setCandidateReadFailed(true);
    }
  }
  async function refresh(expectedSettings) {
    const scope = refreshScope.current;
    if (!scope || scope.adapter !== adapter || !supported || handoff?.snapshot?.purpose === 'query') return;
    const attempt = bindingAttempt.current;
    if (attempt?.saving && attempt.adapter === adapter) return;
    expectedSettings ??= attempt?.settings;
    const read = ++scope.read;
    const isCurrent = () => refreshScope.current === scope && read === scope.read;
    setMessage('');
    setLoading(true);
    try {
      const current = await adapter.getManagedSessionReuseChoice(handoff.id);
      if (!isCurrent()) return;
      if (expectedSettings) {
        const saved = boundNativeSettings(current);
        if (saved?.nativeAuthorizationId !== authorization?.authorizationId
          || !sameNativeSelection(saved, expectedSettings.workspaceId, expectedSettings.permissionPreset)) {
          setMessage('尚未读回本次绑定的工作区和权限预设。请先重新核对。');
          return;
        }
      }
      setChoice(current ?? null);
      if (!expectedSettings) {
        setWorkspaceId(current?.executionChoice?.nativeSessionSettings?.workspaceId ?? '');
        setPermissionPreset(current?.executionChoice?.nativeSessionSettings?.permissionPreset ?? '');
      }
      bindingAttempt.current = null;
      setPendingBinding(null);
      const confirmedDraft = !expectedSettings || sameNativeSelection(expectedSettings, workspaceId, permissionPreset);
      choiceUpdated.current(handoff.id, confirmedDraft ? current?.mode ?? 'unselected' : 'unselected');
      if (current?.selection?.status === 'reserved') setSessionId(current.selection.sourceSessionId);
      if (allowConfiguration && !newSessionOnly && !expectedSettings && !current?.manualFileSession && handoff?.execution?.status === 'pending' && authorization?.status === 'active') {
        void readCandidates();
      }
      return true;
    } catch (error) {
      if (isCurrent()) {
        if (!expectedSettings) {
          setChoice(null);
          setPreview(null);
          choiceUpdated.current(handoff.id, 'unselected');
        }
        setMessage(readableNativeSessionSettingsError(error, '暂时无法读取会话选择状态。'));
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }
  useEffect(() => {
    refreshScope.current = { adapter, read: 0, candidateRead: 0 };
    void refresh();
    return () => { refreshScope.current = null; };
  }, [adapter, refreshVersion, allowConfiguration]);
  if (!supported || handoff?.snapshot?.purpose === 'query') return null;
  const grant = choice?.historyGrant;
  const selected = choice?.selection;
  const nativeReady = authorization?.status === 'active';
  const nativeOptions = choice?.nativeSessionSettingsOptions;
  const manualFileSession = choice?.manualFileSession;
  const savedNativeSettings = choice?.executionChoice?.nativeSessionSettings;
  const savedWorkspace = nativeOptions?.workspaces?.find((item) => item.id === savedNativeSettings?.workspaceId);
  const staleNativeSettings = choice?.nativeSessionSettingsPathMatches === false || choice?.executionChoice?.nativeSessionSettingsInvalid;
  const boundSettings = boundNativeSettings(choice);
  const settingsEdited = !sameNativeSelection(savedNativeSettings, workspaceId, permissionPreset);
  const nativeSelectionAvailable = Boolean(nativeOptions?.workspaces?.some((item) => item.id === workspaceId)
    && nativeOptions?.permissionPresets?.some((item) => item.value === permissionPreset));
  const editNativeSettings = (nextWorkspaceId, nextPreset) => {
    setWorkspaceId(nextWorkspaceId);
    setPermissionPreset(nextPreset);
    onChoiceUpdated(handoff.id, !pendingBinding && sameNativeSelection(savedNativeSettings, nextWorkspaceId, nextPreset)
      ? choice?.mode ?? 'unselected' : 'unselected');
  };
  const previewSessionId = preview?.sourceSessionId;
  const requestedHours = Number(grantHours);
  const requestedGrantExpiry = Number.isSafeInteger(requestedHours) && requestedHours >= 1 && requestedHours <= 720
    ? Date.now() + requestedHours * 60 * 60 * 1000 : null;
  const nativeGrantExpiry = Number.isSafeInteger(preview?.targetNativeExpiresAt) ? preview.targetNativeExpiresAt : null;
  const effectiveGrantExpiry = requestedGrantExpiry !== null && nativeGrantExpiry !== null
    ? Math.min(requestedGrantExpiry, nativeGrantExpiry) : null;
  const previewSession = async () => {
    setMessage(''); setPreview(null); setLoading(true);
    try { setPreview(await adapter.previewManagedSessionReuse({ handoffId: handoff.id, sessionId })); }
    catch (error) { setMessage(error?.message ?? '读取会话范围失败；未授权复用。'); }
    finally { setLoading(false); }
  };
  const issueGrant = async () => {
    if (!preview || previewSessionId !== sessionId) return;
    if (!Number.isSafeInteger(requestedHours) || requestedHours < 1 || requestedHours > 720) { setMessage('最长共享时长须为 1–720 小时。'); return; }
    const now = Date.now();
    if (nativeGrantExpiry === null || nativeGrantExpiry <= now) {
      setMessage('本任务的 Native 授权已过期；请先续签并重新预览。'); return;
    }
    const expiresAt = Math.min(now + requestedHours * 60 * 60 * 1000, nativeGrantExpiry);
    if (expiresAt <= now) { setMessage('本任务的 Native 授权已过期；请先续签并重新预览。'); return; }
    setLoading(true); setMessage('');
    try {
      const saved = await adapter.issueManagedSessionHistoryGrant({ handoffId: handoff.id, sessionId,
        expectedPreviewDigest: preview.previewDigest, expiresAt });
      setChoice((old) => ({ ...(old ?? {}), mode: old?.mode ?? 'new', historyGrant: saved }));
      setMessage('历史共享授权已签发；尚未选择复用，也未启动任务。');
      await refresh();
    } catch (error) { setMessage(error?.message ?? '授权失败；任务未启动。'); }
    finally { setLoading(false); }
  };
  const chooseReuse = async () => {
    if (!grant || grant.status !== 'active') return;
    const previousBinding = bindingAttempt.current;
    setLoading(true); setMessage('');
    try {
      await adapter.chooseManagedSessionForHandoff({ handoffId: handoff.id, mode: 'reuse', sessionId, grantId: grant.grantId });
      if (bindingAttempt.current === previousBinding) bindingAttempt.current = null;
      await refresh(); setMessage('已选择复用此受管 Session；仍需手动启动任务。');
    } catch (error) { setMessage(error?.message ?? '选择已失效；任务未启动。'); }
    finally { setLoading(false); }
  };
  const confirmBinding = async (settings) => {
    if (!await refresh(settings)) return false;
    setPreview(null);
    setMessage('会话设置已保存，任务待启动。');
    return true;
  };
  const chooseNew = async () => {
    if (!workspaceId || !permissionPreset || !nativeSelectionAvailable) {
      setMessage('请先选择当前DSH工作区和权限预设；无法核验时不启动任务。'); return;
    }
    const scope = refreshScope.current;
    if (!scope || scope.adapter !== adapter || bindingAttempt.current?.saving) return;
    scope.read += 1;
    const settings = { workspaceId, permissionPreset };
    const attempt = { adapter, settings, saving: true };
    bindingAttempt.current = attempt;
    onChoiceUpdated(handoff.id, 'unselected');
    setPendingBinding(settings);
    setLoading(true); setMessage('');
    let bindingError;
    try {
      await adapter.chooseManagedSessionForHandoff({ handoffId: handoff.id, mode: 'new', ...settings });
    } catch (error) { bindingError = error; }
    attempt.saving = false;
    const currentScope = refreshScope.current;
    if (bindingAttempt.current !== attempt || currentScope?.adapter !== adapter) return;
    if (!await confirmBinding(settings) && currentScope === refreshScope.current && bindingError) {
      setMessage(bindingError?.message?.startsWith('manual-workflow-file-') ? messageOf(bindingError)
        : readableNativeSessionSettingsError(bindingError, '本次绑定结果尚未确认，请先重新核对。'));
    }
  };
  const revokeGrant = async () => {
    if (!grant?.grantId || grant.revokedAt) return;
    setLoading(true); setMessage('');
    try { await adapter.revokeManagedSessionHistoryGrant({ grantId: grant.grantId }); await refresh(); setMessage('历史共享授权已撤回；任何未启动任务都不会自动改用新会话。'); }
    catch (error) { setMessage(error?.message ?? '撤回失败。'); }
    finally { setLoading(false); }
  };
  if (!allowConfiguration || handoff?.execution?.status === 'completed') {
    if (!grant && !selected && !message) return null;
    return <details className="team-workflow-details managed-session-choice">
      <summary>受管会话记录</summary>
      {selected && <p>选择的会话：{selected.sourceSessionId} · {selected.status}</p>}
      {grant && <p>历史共享授权：{grant.status} · 到期 {formatDate(grant.expiresAt)}</p>}
      {grant && !grant.revokedAt && <button className="button" type="button" disabled={busy || loading} onClick={revokeGrant}>撤回历史共享授权</button>}
      {message && <p role="status">{message}</p>}
    </details>;
  }
  if (handoff.execution?.status === 'pending' && !authorization && !manualFileSession && !grant && !selected && !message) {
    return <details id={`task-diagnostic-session-${handoff.id}`} className="team-workflow-details managed-session-choice">
      <summary>会话设置</summary>
      <p>{newSessionOnly ? '请先为本次文字续作授权，再绑定新会话。' : '要选择新建或复用会话，请先完成执行授权。'}</p>
    </details>;
  }
  return <section id={`task-diagnostic-session-${handoff.id}`} className="managed-session-choice" aria-label="受管会话选择">
    <div className={onReturnToOverview ? 'task-evidence-heading' : undefined}>
      <h3 tabIndex={-1}>会话与权限</h3>
      {onReturnToOverview && <button className="button" type="button" aria-label="从会话与权限回到任务概况"
        onClick={onReturnToOverview}>回到任务概况</button>}
    </div>
    {manualFileSession && <p>{manualFileSession.role === 'reviewer'
      ? '独立复核须在原执行任务的同一工作区新建 Session，并选择「仅可查看」。'
      : '此分步有必交文件。请先取得文件工具授权，再在目标工作区新建 Session，并选择「工作区内修改」。'}</p>}
    {!nativeReady && handoff?.execution?.status === 'pending' && <p>{manualFileSession
      ? '先为本任务签发有效 Native 授权，再绑定新 Session。' : '先完成执行授权，再选择会话。'}</p>}
    {nativeReady && handoff?.execution?.status === 'pending' && !choice && message &&
      <button type="button" className="button" disabled={busy || loading} onClick={() => refresh()}>重新读取会话选择</button>}
    {nativeReady && handoff?.execution?.status === 'pending' && choice && <>
      {choice?.mode === 'unselected' && choice?.executionChoice && <p>{manualFileSession?.issue
        ? messageOf(manualFileSession.issue) : staleNativeSettings
          ? '原生工作区或权限配置已变化，请重新绑定。'
          : '任务授权已更新，此前的会话选择已失效；请重新明确选择新建或复用 Session。'}</p>}
      <fieldset className="managed-session-choice-native-settings">
        <legend>新建会话</legend>
        {nativeOptions?.workspaces?.length > 0 && nativeOptions?.permissionPresets?.length > 0 ? <div className="managed-session-choice-fields">
          <label>工作区
            <select disabled={busy || loading} value={workspaceId} onChange={(event) => editNativeSettings(event.target.value, permissionPreset)}>
              <option value="">明确选择工作区</option>
              {nativeOptions.workspaces.map((item) => <option key={item.id} value={item.id} title={item.id}>{item.label ?? item.title}</option>)}
            </select>
          </label>
          <label>权限预设
            <select disabled={busy || loading} value={permissionPreset} onChange={(event) => editNativeSettings(workspaceId, event.target.value)}>
              <option value="">明确选择权限预设</option>
              {nativeOptions.permissionPresets.map((item) => <option key={item.value} value={item.value} title={item.value}>{permissionPresetLabel(item)}</option>)}
            </select>
          </label>
        </div> : <p>暂时无法读取 DSH 工作区或权限预设。</p>}
        {savedNativeSettings && <p>已选：{savedWorkspace?.label ?? savedWorkspace?.title ?? '工作区已变更'} · {permissionPresetLabel(nativeOptions?.permissionPresets?.find((item) => item.value === savedNativeSettings.permissionPreset) ?? savedNativeSettings.permissionPreset)}
          {choice.executionChoice.nativeSessionSettings.nativeAuthorizationId !== choice.executionChoice.nativeAuthorizationId && ' · 本次授权变化后需重新选择'}
        </p>}
        {choice?.mode === 'new' && !choice?.executionChoice?.nativeSessionSettings && <p>此为兼容的旧新建选择，将使用工作台原会话目录和DSH当前默认权限预设；如需指定工作区或权限，请在下方重新选择。</p>}
        {savedNativeSettings && settingsEdited && <p>工作区或权限有未保存的变更。</p>}
        {(!boundSettings || settingsEdited || pendingBinding) && <button className="button button-primary" type="button"
          disabled={busy || loading || !nativeSelectionAvailable} onClick={chooseNew}>
          {boundSettings ? '保存会话修改' : selected?.status === 'reserved' ? '改用新会话' : '确认新建会话'}
        </button>}
        {pendingBinding && sameNativeSelection(pendingBinding, workspaceId, permissionPreset) && <button className="button" type="button" disabled={busy || loading}
          onClick={() => confirmBinding(pendingBinding)}>重新核对本次绑定</button>}
        <details><summary>查看权限说明</summary>
          <p>设置仅用于本任务的新会话，权限由 DSH 应用。工具、模型请求次数和资料范围仍以本任务的授权为准。</p>
        </details>
      </fieldset>
      {!newSessionOnly && !manualFileSession && Boolean(candidates?.length || grant || selected) && <>
      <p>复用会话会向模型共享授权截止位置之前的完整历史。本任务仍需单独授权。</p>
      <label>可复用 Session
        <select disabled={busy || loading || !candidates?.length} value={sessionId} onChange={(event) => { setSessionId(event.target.value); setPreview(null); }}>
          <option value="">选择同员工、同项目的已完成会话</option>
          {(candidates ?? []).map((item) => <option key={item.sessionId} value={item.sessionId}>{item.sourceCardTitle} · {item.lineage.length} 项历史任务 · {item.sessionId}</option>)}
        </select>
      </label>
      <button className="button" type="button" disabled={busy || loading || !sessionId} onClick={previewSession}>预览完整历史范围</button>
      {preview && previewSessionId === sessionId && <div className="managed-session-choice-preview">
        <p>项目：{preview.targetProjectName}；路线：{preview.targetRoute.provider}/{preview.targetRoute.model}；截至游标 {preview.historyBoundary.lastSeq}，共 {preview.historyBoundary.eventCount} 个事件。</p>
        <p><b>会向模型共享的历史任务：</b></p>
        <ul>{preview.lineage.map((item) => <li key={item.taskId}>{item.cardTitle} · {item.taskId} · {item.status}</li>)}</ul>
        <label>最长历史共享时长（小时）
          <input type="number" min="1" max="720" step="1" value={grantHours} onChange={(event) => setGrantHours(event.target.value)} />
        </label>
        {effectiveGrantExpiry !== null && nativeGrantExpiry > Date.now() && <p>按当前输入预计到期：{formatDate(effectiveGrantExpiry)}。共享授权不会晚于本任务 Native 授权到期时间（{formatDate(nativeGrantExpiry)}），也不会延长它。</p>}
        {nativeGrantExpiry !== null && nativeGrantExpiry <= Date.now() && <p>本任务的 Native 授权已过期；请先续签并重新预览。</p>}
        <button className="button button-primary" type="button" disabled={busy || loading || effectiveGrantExpiry === null || nativeGrantExpiry <= Date.now()} onClick={issueGrant}>签发历史共享授权（不启动）</button>
      </div>}
      </>}
      {!manualFileSession && candidateReadFailed && <>
        <p role="status">暂时无法读取可复用会话。{nativeOptions?.workspaces?.length > 0 && nativeOptions?.permissionPresets?.length > 0
          && '仍可绑定新 Session。'}</p>
        <button className="button" type="button" disabled={busy || loading} onClick={readCandidates}>重新读取复用候选</button>
      </>}
      {grant && <div>
        <p>历史共享授权：{grant.status} · 到期 {formatDate(grant.expiresAt)}</p>
        {choice?.mode === 'reuse' && selected?.status === 'reserved' && <p>已选复用 {selected.sourceSessionId}；任务仍待手动启动。</p>}
        {!manualFileSession && grant.status === 'active' && <button className="button" type="button" disabled={busy || loading || !preview || previewSessionId !== grant.sourceSessionId} onClick={chooseReuse}>明确选择复用此 Session</button>}
        {!grant.revokedAt && <button className="button" type="button" disabled={busy || loading} onClick={revokeGrant}>撤回历史共享授权</button>}
      </div>}
      {boundSettings && !settingsEdited && !pendingBinding && !startAction && <p>本次会话设置已确认。请在任务详情启动。</p>}
    </>}
    {selected && handoff?.execution?.status !== 'pending' && <p>本任务选择的受管 Session：{selected.sourceSessionId} · {selected.status}。中断或结果未知时仍保留占用，不会自动重发。</p>}
    {grant && !grant.revokedAt && handoff?.execution?.status !== 'pending' && <button className="button" type="button" disabled={busy || loading} onClick={revokeGrant}>撤回历史共享授权</button>}
    {message && <p role="status">{message}</p>}
    {startAction && <div className="button-row">{startAction}</div>}
  </section>;
}

export function NativeTextAuthorizationPanel({ adapter, handoff, authorization: initialAuthorization = null, allowNewAuthorization = true, busy, formatDate, onUpdated = () => {}, onIssuedAndAnswer = null, canIssueAndAnswer = true, continuation = false, continuationSessionMode = 'same-session', autoPreview = false, targetAttribution = false, onReturnToOverview, onContinueToSession }) {
  const query = handoff.snapshot?.purpose === 'query';
  const directQuery = query && !continuation;
  const [authorization, setAuthorization] = useState(initialAuthorization);
  const [preview, setPreview] = useState(null);
  const [maximum, setMaximum] = useState('1');
  const [hours, setHours] = useState('1');
  const [minutes, setMinutes] = useState('10');
  const [allowArchiveExcerpts, setAllowArchiveExcerpts] = useState(false);
  const [allowDshFileTools, setAllowDshFileTools] = useState(false);
  const preserveDshFileTools = continuation && preview?.preserveDshFileTools === true;
  const selectedFileTools = preserveDshFileTools || allowDshFileTools;
  const [working, setWorking] = useState(false);
  const [authorizationRead, setAuthorizationRead] = useState('loading');
  const [authorizationRetry, setAuthorizationRetry] = useState(null);
  const [previewRead, setPreviewRead] = useState('idle');
  const previewReadController = useRef(null);
  const summaryRef = useRef(null);
  const continueToSessionRef = useRef(null);
  const focusAfterIssue = useRef(null);
  const retryAuthorizationRef = useRef(null);
  const reconcileRevocation = useRef(null);
  const [answerAttempted, setAnswerAttempted] = useState(false);
  const [error, setError] = useState('');
  const authorizationReady = authorizationRead === 'ready';
  const authorizationReadRetried = authorizationRetry && authorizationRetry.adapter === adapter && authorizationRetry.handoffId === handoff.id
    && authorizationRetry.phase === handoff.execution?.status;
  const controlsBlocked = busy || working || !authorizationReady || previewRead === 'loading';
  useEffect(() => {
    if (working || !focusAfterIssue.current) return;
    const control = focusAfterIssue.current;
    focusAfterIssue.current = null;
    const { activeElement, body } = control.ownerDocument;
    if (activeElement === control || activeElement === body) continueToSessionRef.current?.focus();
  }, [working]);
  useEffect(() => { setAuthorization(initialAuthorization ?? null); }, [initialAuthorization]);
  useEffect(() => { setAnswerAttempted(false); }, [handoff.execution]);
  useEffect(() => {
    setPreview(null); setPreviewRead('idle'); setError(''); setAllowDshFileTools(false);
    return () => {
      previewReadController.current?.abort();
      previewReadController.current = null;
    };
  }, [adapter, handoff.id, handoff.execution?.status]);
  useEffect(() => {
    if (typeof adapter?.getNativeTextAuthorization !== 'function') return;
    const controller = new AbortController();
    let active = true;
    setAuthorizationRead('loading');
    readWithDeadline(() => adapter.getNativeTextAuthorization(handoff.id), controller).then((value) => {
      if (!active) return;
      setAuthorization(value ?? null);
      if (retryAuthorizationRef.current && document.activeElement === retryAuthorizationRef.current) summaryRef.current?.focus();
      setAuthorizationRead('ready');
      if (reconcileRevocation.current?.handoffId === handoff.id && reconcileRevocation.current.adapter === adapter) {
        const publish = reconcileRevocation.current.onUpdated;
        reconcileRevocation.current = null;
        setError('');
        publish(value ?? null, 'revocation');
      }
    }).catch((cause) => {
      if (active) setAuthorizationRead(cause?.name === 'TimeoutError' ? 'timeout' : 'failed');
    });
    return () => { active = false; controller.abort(); };
  }, [adapter, handoff.id, handoff.execution?.status, authorizationRetry]);
  const loadPreview = async () => {
    if (controlsBlocked || previewReadController.current) return;
    const controller = new AbortController();
    previewReadController.current = controller;
    setPreview(null); setPreviewRead('loading'); setError('');
    try {
      const value = await readWithDeadline(() => adapter.getNativeTextAuthorizationPreview({
        handoffId: handoff.id, ...(continuation ? { forContinuation: true, continuationSessionMode } : {}),
      }), controller);
      if (previewReadController.current !== controller) return;
      setPreview(value);
      if (value.goalWorkflowRecovery?.fileTools) {
        setAllowDshFileTools(true);
        setAllowArchiveExcerpts(false);
        setMaximum(String(value.goalWorkflowRecovery.parentMaxModelRequests - value.goalWorkflowRecovery.parentModelRequests));
      }
      setPreviewRead('idle');
    } catch (cause) {
      if (previewReadController.current === controller) {
        const timedOut = cause?.name === 'TimeoutError';
        setPreviewRead(timedOut ? 'timeout' : 'failed');
        if (!timedOut) setError(nativeTextAuthorizationErrorMessage(cause));
      }
    } finally {
      if (previewReadController.current === controller) previewReadController.current = null;
    }
  };
  const issue = async (control) => {
    if (!preview) return;
    const restoreFocus = control.ownerDocument.activeElement === control;
    setWorking(true); setError('');
    try {
      const saved = await adapter.issueNativeTextAuthorization({ handoffId: handoff.id, ...(continuation ? { forContinuation: true, continuationSessionMode } : {}),
        expectedPreviewDigest: selectedFileTools
          ? allowArchiveExcerpts ? preview.previewDigestWithArchiveWithDshFileTools : preview.previewDigestWithoutArchiveWithDshFileTools
          : allowArchiveExcerpts ? preview.previewDigestWithArchive : preview.previewDigestWithoutArchive,
        ...(preview.controlledContinuationDigest ? { expectedControlledContinuationDigest: preview.controlledContinuationDigest } : {}),
        ...(preview.goalWorkflowRecoveryDigest ? { expectedGoalWorkflowRecoveryDigest: preview.goalWorkflowRecoveryDigest } : {}),
        ...(preview.managedSessionRecoveryDigest ? { expectedManagedSessionRecoveryDigest: preview.managedSessionRecoveryDigest } : {}),
        expiresAt: requestedExpiresAt,
        maxModelRequests: Number(maximum), allowArchiveExcerpts, allowDshFileTools: selectedFileTools });
      if (restoreFocus && nativeTextAuthorizationStatus(saved) === 'active') focusAfterIssue.current = control;
      setAuthorization(saved); setPreview(null); onUpdated(saved);
      if (directQuery && typeof onIssuedAndAnswer === 'function') {
        setAnswerAttempted(true);
        await onIssuedAndAnswer();
      }
    } catch (cause) { setError(nativeTextAuthorizationErrorMessage(cause)); }
    finally { setWorking(false); }
  };
  const revoke = async () => {
    if (!authorization?.authorizationId) return;
    if (!['active', 'exhausted'].includes(nativeTextAuthorizationStatus(authorization))) {
      setError('当前授权已失效，请核对授权状态。');
      return;
    }
    setWorking(true); setError('');
    try {
      const receipt = await adapter.revokeNativeTextAuthorization({ handoffId: handoff.id, authorizationId: authorization.authorizationId });
      if (typeof receipt?.revoked !== 'boolean' || receipt.authorization === undefined
        || receipt.authorization && receipt.authorization.handoffId !== handoff.id
        || receipt.revoked && (receipt.authorization?.authorizationId !== authorization.authorizationId || receipt.authorization.status !== 'revoked')) {
        throw new Error('invalid-native-authorization-revocation-receipt');
      }
      setAuthorization(receipt.authorization);
      setPreview(null);
      setPreviewRead('idle');
      onUpdated(receipt.authorization, 'revocation');
      if (!receipt.revoked) setError('原授权记录已变化，请核对当前范围。');
    } catch {
      reconcileRevocation.current = { adapter, handoffId: handoff.id, onUpdated };
      setPreview(null);
      setPreviewRead('idle');
      setAuthorizationRead('failed');
    }
    finally { setWorking(false); }
  };
  const answerWithCurrentAuthorization = async () => {
    if (answerAttempted || typeof onIssuedAndAnswer !== 'function') return;
    if (nativeTextAuthorizationStatus(authorization) !== 'active') {
      setError('当前授权已失效，请查看本次授权范围。');
      return;
    }
    setAnswerAttempted(true);
    await onIssuedAndAnswer();
  };
  const currentStatus = nativeTextAuthorizationStatus(authorization);
  const eligible = allowNewAuthorization && (continuation
    ? handoff.execution?.status === 'interrupted' && !handoff.execution?.result
    : handoff.execution?.status === 'pending' && !handoff.snapshot?.temporaryAssignment
      && !(directQuery && handoff.snapshot?.queryThread?.turnNumber > 1 && currentStatus === 'active'));
  useEffect(() => {
    if (autoPreview && continuation && eligible && !controlsBlocked && !preview && previewRead === 'idle'
      && currentStatus !== 'active' && currentStatus !== 'exhausted') void loadPreview();
  }, [autoPreview, continuation, eligible, controlsBlocked, preview, previewRead, currentStatus, loadPreview]);
  const controlledContinuation = Boolean(continuation && preview?.controlledContinuation);
  const fileRecovery = continuation && preview?.goalWorkflowRecovery?.fileTools ? preview.goalWorkflowRecovery : null;
  const useMinutes = controlledContinuation || Boolean(fileRecovery);
  const durationValue = Number(useMinutes ? minutes : hours);
  const proposedExpiresAt = Date.now() + durationValue * (useMinutes ? 60_000 : 60 * 60 * 1000);
  const requestedExpiresAt = fileRecovery ? Math.min(proposedExpiresAt, fileRecovery.parentExpiresAt) : proposedExpiresAt;
  const durationValid = Number.isSafeInteger(durationValue) && durationValue >= 1
    && durationValue <= (useMinutes ? 43_200 : 720);
  const withinControlledExpiry = !preview?.controlledContinuation || requestedExpiresAt <= preview.controlledContinuation.expiresAt;
  const withinFileRecoveryBudget = !fileRecovery || requestedExpiresAt > Date.now()
    && Number(maximum) <= fileRecovery.parentMaxModelRequests - fileRecovery.parentModelRequests;
  if (!adapter || typeof adapter.getNativeTextAuthorization !== 'function') return null;
  const authorizationReadFailed = ['timeout', 'failed'].includes(authorizationRead);
  if (!allowNewAuthorization && !authorization && !error && !authorizationReadFailed && !authorizationReadRetried) return null;
  const countedRequests = authorization && Number.isSafeInteger(authorization.modelRequests) && authorization.modelRequests >= 0
    && Number.isSafeInteger(authorization.maxModelRequests) && authorization.maxModelRequests >= authorization.modelRequests;
  const modelRouteKnown = Boolean(authorization?.provider && authorization?.model);
  const expiryKnown = Number.isSafeInteger(authorization?.expiresAt);
  const availableRequests = !countedRequests ? null : currentStatus === 'active' && expiryKnown
    ? authorization.maxModelRequests - authorization.modelRequests
    : ['expired', 'revoked', 'exhausted'].includes(currentStatus) ? 0 : null;
  const statusLabel = authorizationRead === 'loading' ? '正在核对' : authorizationReadFailed ? '状态待核对'
    : ({ active: '已授权', exhausted: '请求次数已用完', revoked: '已撤回', expired: '已过期' })[currentStatus] ?? '未授权';
  const ordinaryAuthorization = !continuation && !query && !targetAttribution && handoff.agentId !== DEFAULT_CEO_AGENT_ID;
  const scopeLabel = continuation ? '续作授权范围' : targetAttribution ? '本次归属范围'
    : directQuery || ordinaryAuthorization ? '本次授权范围' : '冻结授权摘要';
  const fileOptions = fileRecovery ? <section aria-label="原文件工作区">
    <h4>原文件工作区</h4>
    <p>{permissionPresetLabel(fileRecovery.fileTools.selection.permissionPreset)}</p>
    <p><code>{fileRecovery.fileTools.selection.workspaceCanonicalPath}</code></p>
    <p>续作沿用该目录的读、写、编辑权限。</p>
    <label><input type="checkbox" checked readOnly disabled />沿用原工作区读取、写入、编辑文本</label>
  </section> : preview && !directQuery && (!continuation || preview.dshFileToolsAvailable) && <section>
    <h4>本地文本文件工具</h4>
    {preserveDshFileTools ? <p>本次续作保留原文件授权的目录和权限上限。开始前仍要在原任务重选工作区和权限。</p>
    : preview.dshFileToolsAvailable ? <>
      <p>勾选后仅授权读取、写入、编辑（<code>read</code>、<code>write</code>、<code>edit</code>）。<code>glob</code> 和 <code>grep</code> 暂不开放，当前原生搜索工具无法证明链接边界。此预览尚未冻结工作区路径；任务首次明确选择 DSH 工作区后才绑定实际路径。读取内容与工具结果会发送给上方所选模型。</p>
      <p>路径检查只拒绝越出所选工作区的路径，不构成系统级隔离；检查后文件仍可能被并发修改。写入范围与升权审批沿用 DSH 当前权限预设和原生审批。</p>
      <label className="context-governance-confirm"><input type="checkbox" checked={allowDshFileTools} disabled={busy || working} onChange={(event) => setAllowDshFileTools(event.target.checked)} />允许本任务在随后明确选择并绑定的 DSH 工作区内读取、写入、编辑文本（read/write/edit）</label>
    </> : <p>本次任务不能授权本地文件工具；不开放 read、write、edit、glob 或 grep。</p>}
  </section>;
  const archivePaths = preview?.archiveDocumentPreview && <div><p>{continuation ? '本次可授权读取的档案' : '当前可选档案片段路径（只读元数据预览）：'}</p>
    {preview.archiveDocumentPreview.documents?.length
      ? <ul>{preview.archiveDocumentPreview.documents.map((item) => <li key={item.relativePath}><code>{item.relativePath}</code></li>)}</ul>
      : <small>{continuation ? '暂时没有同时关联到任务、且该 Agent 有权读取的档案。' : '当前没有符合员工读取授权与任务关联范围的 Markdown 路径。'}</small>}
    {preview.archiveDocumentPreview.truncated && <small>仅显示前 50 条；授权仍绑定全部当前已关联路径摘要。</small>}
  </div>;
  const archiveConsent = preview && <>
    <label className="context-governance-confirm"><input type="checkbox" checked={allowArchiveExcerpts} disabled={busy || working || !preview.archiveExcerptsAvailable} onChange={(event) => setAllowArchiveExcerpts(event.target.checked)} />{continuation ? '允许 Agent 读取上面列出的档案片段' : '允许读取此任务已关联且岗位明确授权的 Markdown 片段（不扩大路径范围）'}</label>
    {allowArchiveExcerpts && <small>{continuation ? '读取的片段将用于本次模型请求。档案位置、关联或读取权限改变后，需要重新授权。' : '档案绑定、已链接路径与员工读取授权会与本授权摘要绑定；其变化需要重新授权。'}</small>}
  </>;
  const requestLimits = <>
    <label>{ordinaryAuthorization || continuation ? '模型请求次数上限' : '最大 DSH 模型请求尝试'}<input type="number" min="1" max="100" value={maximum} disabled={busy || working} onChange={(event) => setMaximum(event.target.value)} /></label>
    <label>{useMinutes ? '本次续作授权有效分钟数' : ordinaryAuthorization ? '有效期（小时）' : '授权有效小时数'}<input type="number"
      min="1" max={useMinutes ? '43200' : '720'} value={useMinutes ? minutes : hours}
      disabled={busy || working} onChange={(event) => useMinutes
        ? setMinutes(event.target.value) : setHours(event.target.value)} /></label>
  </>;
  return <details id={continuation ? undefined : `task-diagnostic-authorization-${handoff.id}`} open={continuation || undefined}
    className="team-workflow-details native-text-authorization-panel">
    <summary ref={summaryRef}>{continuation ? '本次续作授权' : targetAttribution ? 'CEO 归属授权' : directQuery ? '问答授权' : '受控 DSH 文本执行授权'}：{statusLabel}</summary>
    {onReturnToOverview && <button className="button" type="button" aria-label="从授权回到任务概况"
      onClick={onReturnToOverview}>回到任务概况</button>}
    {authorizationRead === 'loading' && <p role="status">正在读取授权状态…</p>}
    {authorizationReadFailed && <p className="notice notice-error" role="alert">
      {reconcileRevocation.current?.handoffId === handoff.id && '撤回结果待核对。'}
      {authorizationRead === 'timeout' ? '读取授权状态超过 15 秒，请重试。' : '暂时无法读取授权状态，请重试。'}
    </p>}
    {(authorizationReadFailed || authorizationRead === 'loading' && authorizationReadRetried) &&
      <button ref={retryAuthorizationRef} className="button" type="button" disabled={busy || working}
        aria-disabled={authorizationRead === 'loading' || undefined}
        onClick={() => { if (authorizationReadFailed) setAuthorizationRetry({ adapter, handoffId: handoff.id, phase: handoff.execution?.status }); }}>重试读取授权状态</button>}
    {continuation && <p>核对本次使用的模型、资料和请求次数。保存授权后，仍需批准并点「开始续作」。</p>}
    {directQuery && !canIssueAndAnswer && <p className="notice">模型、工具或请求身份校验尚未就绪，暂时无法授权并启动回答。</p>}
    {!directQuery && !continuation && handoff.agentId === DEFAULT_CEO_AGENT_ID && (targetAttribution
      ? <p>CEO 可在授权范围内关联或新建业务卡片，也可请你确认。归属完成后，回到原目标继续交办。</p>
      : <p>CEO可在本次交办内保存分工计划；保存不会启动执行阶段。后续阶段的工作区、工具和模型预算仍需单独明确确认。</p>)}
    {ordinaryAuthorization ? <p>查看本次使用的模型、请求次数和有效期。确认授权后，仍需手动启动任务。</p>
      : !continuation && <p>{directQuery ? handoff.snapshot.card
      ? '回答需要本次问答授权。会发送冻结卡片说明和指标、本任务 Agent 职责与岗位/技能说明、岗位指令，以及查询问题；可单独授权读取下方列出的已关联档案片段。不会写入指标、创建子任务或调用业务工具。'
      : '回答需要本次问答授权。普通问题只使用问题文本和保存时的 Agent 岗位配置，不读取项目卡片、指标或档案正文。不会写入业务数据、创建子任务或调用业务工具。'
      : '该通道仅允许 DSH 模型和本工作台限定工具；本地文件工具需在下方另行明确授权，且只在随后选择并绑定的 DSH 工作区范围使用。不授予终端、PTY 或网络。任务范围与逐项 OS 隔离仍不支持。'} 最大模型请求数只计 DSH llm/stream dispatch 尝试，不代表费用、token 或供应商内部重试上限。</p>}
    {directQuery && handoff.snapshot.queryThread && currentStatus === 'active'
      && <p>本次授权覆盖这一问答及其同范围后续追问；所有轮次累计使用这里显示的模型请求额度，并受同一到期时间和模型路由约束。额度或期限失效后，可在同一线程准备下一问，再明确核对并签发新额度与期限；不会自动重试或新开线程。</p>}
    {directQuery && handoff.snapshot.queryThread && handoff.snapshot.queryThread.turnNumber > 1
      && currentStatus !== 'active' && <p>上一份线程授权已{currentStatus === 'revoked' ? '撤回' : currentStatus === 'expired' ? '过期' : currentStatus === 'exhausted' ? '用尽' : '不可用'}。本轮仍限于原线程、Agent、路由和问题范围；下方新签发会建立新的额度与有效期，旧授权记录和已用次数保留。</p>}
    {authorization && <>
      {!authorizationReady && <p>以下为已读取的授权记录，当前状态仍待核对。</p>}
      {modelRouteKnown ? <p>冻结模型路由：<code>{authorization.provider}/{authorization.model}</code> · 到期 {formatDate(authorization.expiresAt)}{authorization.allowArchiveExcerpts ? ' · 获准按任务读取已链接档案片段' : authorization.allowDshFileTools ? ' · 未授权档案片段工具；绑定工作区内的文本文件仍按本次文件工具授权范围处理' : ' · 不读取档案正文（除非另行勾选授权片段）'}</p>
        : <p>冻结模型路由尚未读取。</p>}
      <p>模型请求额度 · {countedRequests ? `已用 ${authorization.modelRequests}/${authorization.maxModelRequests}` : '已用与上限待核对'} · 当前可用 {authorizationReady ? availableRequests ?? '未知' : '待核对'} 次</p>
    </>}
    {ordinaryAuthorization && eligible && authorizationReady && currentStatus === 'active' && onContinueToSession
      && <button ref={continueToSessionRef} className="button button-primary" type="button" onClick={onContinueToSession}>继续核对会话与权限</button>}
    {authorizationReady && ['active', 'exhausted'].includes(currentStatus) && <button className="button" type="button" disabled={controlsBlocked} onClick={() => { void revoke(); }}>撤回授权</button>}
    {eligible && <>
      <button className="button" type="button" disabled={busy || working || !authorizationReady}
        aria-disabled={previewRead === 'loading' || undefined} onClick={loadPreview}>
        {previewRead === 'failed' || previewRead === 'timeout'
          ? `重试读取${scopeLabel}`
          : `${autoPreview && preview ? '重新读取' : '查看'}${scopeLabel}`}
      </button>
      {previewRead === 'loading' && <p role="status">正在读取{scopeLabel}…</p>}
      {['timeout', 'failed'].includes(previewRead) && <p className="notice notice-error" role="alert">
        读取{scopeLabel}{previewRead === 'timeout' ? '超过 15 秒，请重试。' : `失败。 ${error}`}
      </p>}
      {preview && <div className="native-text-authorization-preview">
        <p><b>模型</b> <code>{preview.provider}/{preview.model}</code>{!continuation && !ordinaryAuthorization && ' · 不使用物理隔离范围'}</p>
        {ordinaryAuthorization ? <>
          <div className="native-authorization-limits">{requestLimits}</div>
          <p>次数按发送尝试计算，费用以模型服务商为准。</p>
        </> : fileOptions}
        {preview.goalWorkflowRecovery && <div className="execution-isolation-note">
          <b>多阶段任务人工恢复授权</b>
          <p>绑定原阶段、原 Session/request、原回答摘要与完整历史游标。当前阶段仍保持未知/暂停；签发只新增本任务 Native 授权，不解除阶段。只有稍后在“明确继续”中对照 B07 收据后，才可同一请求链恢复。</p>
          <p>母授权累计模型请求：{preview.goalWorkflowRecovery.parentModelRequests}/{preview.goalWorkflowRecovery.parentMaxModelRequests} · 到期 {formatDate(preview.goalWorkflowRecovery.parentExpiresAt)}；本次子授权不得超出母授权剩余额度和期限。</p>
          <small>原请求摘要：<code>{preview.goalWorkflowRecovery.originalTurnDigest}</code> · 历史游标：{preview.goalWorkflowRecovery.snapshotCursor}</small>
        </div>}
        {preview.managedSessionRecovery && <div className="execution-isolation-note">
          <b>{preview.managedSessionRecovery.sessionMode === 'governed-new-session' ? '治理后新 Session 续作范围' : '受管会话历史续作范围'}</b>
          {preview.managedSessionRecovery.sessionMode !== 'governed-new-session' && <p>旧历史授权：{preview.managedSessionHistoryGrantStatus} · 到期 {formatDate(preview.managedSessionHistoryGrantExpiresAt)}。本次将新建不可变历史授权，保留旧授权审计；仅绑定同一 handoff、原 session/request 和已核对终态游标。</p>}
          <p>{preview.managedSessionRecovery.disclosure}</p>
          <small>已核对原回答摘要：<code>{preview.managedSessionRecovery.recoverySource?.originalTurnDigest ?? preview.managedSessionRecovery.originalTurnDigest}</code>
            {preview.managedSessionRecovery.historyBoundary && <> · 历史请求数：{preview.managedSessionRecovery.historyBoundary.requestIds.length}</>}</small>
        </div>}
        {directQuery && <section>
          <h4>本次冻结查询范围</h4>
          {handoff.snapshot.card ? <>
          <p>业务卡片：{handoff.snapshot.card.title} · {handoff.snapshot.card.projectName || '未归属项目'}</p>
          <p>卡片说明：{handoff.snapshot.card.description?.trim() || '未填写'}</p>
          <p>冻结指标：{handoff.snapshot.card.metrics?.length
            ? handoff.snapshot.card.metrics.map((metric) => `${metric.name}=${metric.value ?? '暂无数据'}${metric.unit ? ` ${metric.unit}` : ''}`).join('；')
            : '无'}</p>
          </> : <p>业务卡片、指标、项目资料与档案：均未授权 / 不读取（question-only）。</p>}
          <p>查询问题：{handoff.snapshot.goal}</p>
          <p>Agent 职责：{handoff.snapshot.agent?.description || '未填写'} · 当前岗位指令摘要 <code>{preview.instructionsDigest}</code></p>
          <small>还会发送本任务 Agent 职责、冻结岗位/技能说明及下方摘要绑定的岗位指令。{handoff.snapshot.card ? '不会读取项目文件或其它任务；除本次勾选并授权的片段外，不读取其它档案正文。' : '不会读取业务卡片、项目文件、档案正文或其它任务。'}</small>
        </section>}
        {preview.controlledContinuation && <p>受控续作绑定：项目 {preview.controlledContinuation.projectName} · 已用母模型请求 {preview.controlledContinuation.modelRequests}/{preview.controlledContinuation.maxModelRequests} · 母授权到期 {formatDate(preview.controlledContinuation.expiresAt)}。只继续原巡查任务，不另建巡查或派工。</p>}
        {continuation || ordinaryAuthorization ? <details><summary>查看授权技术详情</summary>
          <p>目标摘要 <code>{preview.snapshotDigest}</code> · 岗位指令摘要 <code>{preview.instructionsDigest}</code></p>
          {continuation ? <p>续作使用 DSH 模型和工作台授权工具。没有物理隔离范围。模型请求数用于限制实际发送请求的次数，费用以服务商为准。</p>
            : <p>此次授权使用 DSH 模型与工作台限定工具。项目文件范围在绑定 DSH 工作区时确定，路径检查不构成系统级隔离。终端、PTY 和联网另行管理。Token、费用和服务商内部重试由提供方规则决定。</p>}
        </details> : <p>冻结目标摘要：<code>{preview.snapshotDigest}</code> · 岗位指令摘要：<code>{preview.instructionsDigest}</code></p>}
        {preview.targetAttributionScope && <section className="native-text-authorization-preview">
          <h4>本次 CEO 归属任务范围</h4>
          <p>本次新增归属范围可额外读取以下已保存目标全文和冻结候选卡片名称、项目及负责人；不会读取其它候选卡的说明，也不因此获得文件或档案正文权限（档案正文仍由单独的授权选项决定）。授权后仅可关联下列候选卡、在列出的现有项目或未指定项目中新建一张卡并关联，或记录归属问题；不会启动目标业务、创建交办或团队。读取候选、判断归属和完成结果可能分别消耗模型请求，请明确填写本次预算；次数用尽后任务会停止并等待核对。</p>
          <p>目标：{preview.targetAttributionScope.target.goal}</p>
          {preview.targetAttributionScope.target.attributionQuestion && <p>已有归属问题：{preview.targetAttributionScope.target.attributionQuestion}</p>}
          <p>目标版本 {preview.targetAttributionScope.target.revision} · 候选 {preview.targetAttributionScope.candidateCards.length}/{preview.targetAttributionScope.totalCandidateCards}</p>
          {preview.targetAttributionScope.truncated && <p role="note">范围最多冻结前 500 张候选卡；范围外的卡片不能被关联。</p>}
          <details><summary>查看冻结候选卡元数据</summary>
            {preview.targetAttributionScope.candidateCards.length
              ? <ul>{preview.targetAttributionScope.candidateCards.map((card) => <li key={card.id}>
                {card.title}{card.projectName ? ` · ${card.projectName}` : ' · 未指定项目'}{card.responsibleAgentId ? ` · 负责人 ${card.responsibleAgentId}` : ' · 未指定负责人'} · <code>{card.id}</code>
              </li>)}</ul>
              : <p>当前没有候选卡；可由 CEO 提交归属问题或建议新建卡片。</p>}
          </details>
          <details><summary>归属范围摘要</summary><p><code>{preview.targetAttributionScopeDigest}</code></p></details>
        </section>}
        {ordinaryAuthorization ? <>
          {(preview.dshFileToolsAvailable || preview.preserveDshFileTools || preview.archiveExcerptsAvailable) && <details><summary>文件与档案权限</summary>
            {fileOptions}{archivePaths}{archiveConsent}
          </details>}
          <p>项目文件 · {preserveDshFileTools ? '沿用原文件授权' : allowDshFileTools ? '已选工作区内读写文本' : '未选'}。档案片段 · {allowArchiveExcerpts ? '已选读取关联片段' : '未选'}。</p>
        </> : <>{archivePaths}{requestLimits}</>}
        {preview.controlledContinuation && !withinControlledExpiry && <small role="note">输入的有效期超过 CEO 母授权到期时间，请缩短后再签发。</small>}
        {!ordinaryAuthorization && !fileRecovery && archiveConsent}
        <button className="button button-primary" type="button" disabled={controlsBlocked || directQuery && !canIssueAndAnswer || selectedFileTools && !preview.dshFileToolsAvailable || !Number.isSafeInteger(Number(maximum)) || Number(maximum) < 1 || Number(maximum) > 100 || !durationValid || !withinControlledExpiry || !withinFileRecoveryBudget || allowArchiveExcerpts && !preview.archiveExcerptsAvailable} onClick={(event) => { void issue(event.currentTarget); }}>{continuation ? '保存续作授权' : directQuery ? '明确授权并回答' : '明确授权此任务'}</button>
      </div>}
    </>}
    {directQuery && handoff.execution?.status === 'pending' && currentStatus === 'active' && typeof onIssuedAndAnswer === 'function'
      && <button className="button button-primary" type="button" disabled={controlsBlocked || !canIssueAndAnswer || !modelRouteKnown || answerAttempted} onClick={() => { void answerWithCurrentAuthorization(); }}>{answerAttempted ? '回答请求已提交；请先刷新状态' : '使用此授权回答'}</button>}
    {error && previewRead !== 'failed' && <p className="notice notice-error" role="alert">授权操作失败：{error}</p>}
  </details>;
}
