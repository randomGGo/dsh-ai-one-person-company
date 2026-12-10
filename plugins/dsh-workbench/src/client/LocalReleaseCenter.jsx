import React, { useCallback, useEffect, useRef, useState } from 'react';
import pluginPackage from '../../package.json';
import releaseNotes from '../release/current.json';
import { ReleasePackageEvidence } from './ReleasePackageEvidence.jsx';
import { LiveUpdateControls } from './LiveUpdateControls.jsx';
import { UpdateProgress } from './UpdateProgress.jsx';
import { diagnosticEnvironment, SupportDiagnostic, updateDiagnostic } from './SupportDiagnostic.jsx';
import { readWithDeadline } from './workspace-read.mjs';
import { RELEASE_REPOSITORY } from '../shared/release-source.mjs';
import './release-center.css';

const builtAt = typeof __WORKBENCH_BUILT_AT__ === 'undefined' ? null : __WORKBENCH_BUILT_AT__;
const readStateKey = 'ai-workbench.release.read.v1';
const UPDATE_POLL_INTERVAL = 750;
const UPDATE_POLL_LIMIT = 40;
const DOWNLOAD_POLL_INTERVAL = 1500;
const DOWNLOAD_POLL_LIMIT = 80;
const WORKING_UPDATE_STATUSES = new Set(['checking', 'checking-source', 'importing', 'changing-channel']);
const BLOCKING_UPDATE_STATUSES = new Set([...WORKING_UPDATE_STATUSES, 'closing', 'closed']);
const UPDATE_OPERATION_MESSAGES = {
  idle: '更新器空闲。',
  checking: '正在检查更新…',
  'checking-source': '正在核对更新包来源…',
  'preparing-download': '正在准备下载…',
  downloading: '正在下载更新…',
  verifying: '正在检查下载的文件…',
  importing: '正在导入并校验离线更新包。',
  'changing-channel': '正在切换更新渠道。',
  closing: '更新服务正在关闭。请重新打开工作台后再试。',
  closed: '更新服务已关闭。请重新打开工作台后再试。',
};
const VERSION_CONVERSATION_ISSUES = {
  'version-conversation-archived': ['原查询会话已归档。恢复后会打开同一个会话。', '取消归档并打开', 'archive'],
  'version-conversation-workspace-removed': ['查询工作区已从 DSH 移除。恢复后仍可查看原会话。', '恢复工作区并打开', 'workspace'],
  'version-conversation-directory-unavailable': ['请确认「AI 一人公司版本查询」文件夹可访问且为空，再重试。'],
  'version-conversation-runtime-unavailable': ['当前 DSH 暂时无法打开版本查询会话。可以在此页查看版本。'],
  'version-query-enable-failed': ['暂时无法启用版本查询，请重试。'],
};

function savedReadRelease() {
  try { return window.localStorage.getItem(readStateKey); } catch { return null; }
}

function confirmedRelease(state) {
  const latest = state?.latest;
  return state?.lastCheckOutcome === 'checked' && latest?.channel === state.channel && latest?.version
    && ['up-to-date', 'available', 'downloaded-and-verified'].includes(latest.status) ? latest : null;
}

function verifiedInstallCandidate(state) {
  const staged = state?.staged;
  return staged?.status === 'pending-safe-install' && state.stagedVersionRelation === 'newer'
    && staged.channel === state.channel && staged.receipt?.dshCompatibility === state.dshCompatibility
    && Boolean(state.dshCompatibility) && staged.sourceVerification === 'github-release-metadata-and-asset-digest'
    && staged.receipt?.reviewedRecovery === true && /^sha256:[a-f0-9]{64}$/.test(staged.archiveDigest ?? '') ? staged : null;
}

const readUpdateState = (adapter, controller) => readWithDeadline(() => adapter.getUpdateState(), controller);
const updateStateReadError = (error) => error?.name === 'TimeoutError' ? '获取更新状态超时。' : '暂时无法获取更新状态。';

export function LocalReleaseCenter({ adapter, active = true, preview, archiveWorkspaceCapability, onUpdateState, metadataRequest = 0, releaseDiscovery = null, globalUpdateDiscovery = false, onOpenUpdateQueueTask }) {
  const releaseId = `${pluginPackage.version}:${builtAt ?? 'unknown-build'}`;
  const [readReleaseId, setReadReleaseId] = useState(savedReadRelease);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [openingVersionConversation, setOpeningVersionConversation] = useState(false);
  const [versionConversationIssue, setVersionConversationIssue] = useState('');
  const [conversationMessage, conversationAction, conversationRecovery] = versionConversationIssue
    ? Object.hasOwn(VERSION_CONVERSATION_ISSUES, versionConversationIssue)
      ? VERSION_CONVERSATION_ISSUES[versionConversationIssue] : ['暂时无法打开版本查询会话，请重试。']
    : [];
  const [updateState, setUpdateState] = useState(null);
  const [updateStateAdapter, setUpdateStateAdapter] = useState(adapter);
  const [updateMessage, setUpdateMessage] = useState('');
  const [packageFeedback, setPackageFeedback] = useState(null);
  const [metadataNotice, setMetadataNotice] = useState('');
  const [metadataUnconfirmed, setMetadataUnconfirmed] = useState(false);
  const consumedMetadataRequest = useRef(0);
  const metadataInFlight = useRef(null);
  const checkButton = useRef(null);
  const downloadButton = useRef(null);
  const sourceCheckButton = useRef(null);
  const releaseHeading = useRef(null);
  const options = useRef(null);
  const recoveryGuide = useRef(null);
  const attachDownloadButton = useCallback((node) => {
    if (!node && downloadButton.current === document.activeElement) {
      (checkButton.current ?? sourceCheckButton.current ?? releaseHeading.current)?.focus();
    }
    downloadButton.current = node;
  }, []);
  const attachSourceCheckButton = useCallback((node) => {
    if (!node && sourceCheckButton.current === document.activeElement) {
      (checkButton.current ?? downloadButton.current ?? releaseHeading.current)?.focus();
    }
    sourceCheckButton.current = node;
  }, []);
  const [updateReadMessage, setUpdateReadMessage] = useState('');
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateStateRefreshing, setUpdateStateRefreshing] = useState(false);
  const [updateStateLoading, setUpdateStateLoading] = useState(() => active && typeof adapter?.getUpdateState === 'function');
  const [pendingUpdateOperation, setPendingUpdateOperation] = useState(null);
  const [updatePollRevision, setUpdatePollRevision] = useState(0);
  const [retryRevision, setRetryRevision] = useState(0);
  const [liveUpdateRequest, setLiveUpdateRequest] = useState(null);
  const updateGeneration = useRef(0);
  const updateReadSequence = useRef(0);
  const ownUpdateOperationStartedAt = useRef(0);
  const ownUpdateOperationSettledAt = useRef(0);
  const appliedDiscoverySequence = useRef(0);
  const updateStateRefreshRef = useRef(null);
  const adapterRef = useRef(adapter);
  const activeRef = useRef(active);
  adapterRef.current = adapter;
  activeRef.current = active;
  const updateAvailable = typeof adapter?.getUpdateState === 'function';
  const canCheckVersion = typeof adapter?.refreshUpdateMetadata === 'function';
  const visibleUpdateState = updateStateAdapter === adapter ? updateState : null;
  const maintenance = visibleUpdateState?.maintenance;
  const queuedTasks = maintenance?.queuedHandoffs ?? maintenance?.execution?.queuedHandoffs ?? [];
  const needsTaskReview = queuedTasks.some(task => task.queueState === 'claimed' && task.executionStatus === 'interrupted');
  const retryTime = Date.parse(visibleUpdateState?.releaseRetryAt);
  const waitingToRetry = retryTime > Date.now();
  useEffect(() => {
    if (!active || !waitingToRetry) return;
    const delay = Math.min(Math.max(0, retryTime - Date.now()) + 5, 2_147_483_647);
    const timer = window.setTimeout(() => setRetryRevision((revision) => revision + 1), delay);
    return () => window.clearTimeout(timer);
  }, [active, retryTime, waitingToRetry, retryRevision]);
  useEffect(() => {
    if (active && visibleUpdateState) onUpdateState?.(visibleUpdateState);
  }, [active, onUpdateState, visibleUpdateState]);
  const observedOperation = visibleUpdateState?.operationStatus;
  const staged = visibleUpdateState?.staged;
  const retainedStage = staged && (staged.version === visibleUpdateState.currentVersion
    || ['same', 'older'].includes(visibleUpdateState.stagedVersionRelation));
  const checkedRelease = confirmedRelease(visibleUpdateState);
  const stagedDsh = staged?.receipt?.dshCompatibility;
  const incompatibleDsh = stagedDsh && visibleUpdateState?.dshCompatibility && stagedDsh !== visibleUpdateState.dshCompatibility;
  const liveCandidate = verifiedInstallCandidate(visibleUpdateState);
  const canVerifyImportedPackage = visibleUpdateState?.importedPackageVerificationAvailable === true
    && typeof adapter.verifyImportedUpdatePackage === 'function' && staged?.status === 'pending-safe-install-source-unverified'
    && !staged.archiveDigest && visibleUpdateState.stagedVersionRelation === 'newer' && staged.channel === visibleUpdateState.channel
    && stagedDsh === visibleUpdateState.dshCompatibility && staged.receipt?.reviewedRecovery === true
    && /^[a-f0-9]{64}$/.test(staged.receipt.zipSha256 ?? '');
  const hostBuildMismatch = builtAt && visibleUpdateState?.runningBuildTime && builtAt !== visibleUpdateState.runningBuildTime;
  const preparingDownload = updateBusy && pendingUpdateOperation === 'preparing-download';
  const importingPackage = updateBusy && pendingUpdateOperation === 'importing';
  const updateOperation = observedOperation === 'closing' || observedOperation === 'closed'
    ? observedOperation : observedOperation === 'checking' && ['downloading', 'verifying'].includes(visibleUpdateState.operationPhase)
      ? visibleUpdateState.operationPhase : updateBusy && pendingUpdateOperation ? pendingUpdateOperation : observedOperation;
  const operationInProgress = WORKING_UPDATE_STATUSES.has(updateOperation)
    || ['preparing-download', 'downloading', 'verifying'].includes(updateOperation);
  const showDownload = preparingDownload
    || (!metadataUnconfirmed && visibleUpdateState?.updateAvailable === true && checkedRelease?.status === 'available');
  const redownload = Boolean(liveCandidate && checkedRelease?.version === liveCandidate.version);
  const updateOperationBlocksActions = BLOCKING_UPDATE_STATUSES.has(observedOperation)
    || updateStateLoading || updateStateAdapter !== adapter;
  const updateControlsDisabled = updateBusy || updateOperationBlocksActions;
  const onlineUpdateDisabled = updateControlsDisabled || waitingToRetry;
  const checkStart = visibleUpdateState?.lastCheckAt;
  const checkStartBasis = visibleUpdateState?.lastCheckAtBasis;
  const parsedCheckStart = typeof checkStart === 'string' ? Date.parse(checkStart) : NaN;
  const checkStartLabel = Number.isFinite(parsedCheckStart) && checkStartBasis === 'attempt-start'
    ? `${observedOperation === 'checking' ? '本次检查开始于' : '上次开始检查'} ${new Date(parsedCheckStart).toLocaleString()}`
    : Number.isFinite(parsedCheckStart)
      ? `最近检查记录 ${new Date(parsedCheckStart).toLocaleString()}`
      : '暂无检查时间记录';
  const isRead = readReleaseId === releaseId;
  const diagnostic = {
    ...diagnosticEnvironment(adapter, preview, visibleUpdateState),
    availableFeatures: { archiveWorkspace: archiveWorkspaceCapability === true },
    releaseCheck: updateDiagnostic(visibleUpdateState),
  };
  const acceptUpdateState = (requestAdapter, value) => {
    setUpdateState(value);
    setUpdateStateAdapter(requestAdapter);
    setUpdateStateLoading(false);
  };

  useEffect(() => {
    const state = releaseDiscovery?.state;
    if (!active || !globalUpdateDiscovery || !state || !Number.isSafeInteger(releaseDiscovery.sequence)
      || releaseDiscovery.sequence <= appliedDiscoverySequence.current
      || releaseDiscovery.startedAt <= ownUpdateOperationStartedAt.current
      || releaseDiscovery.startedAt <= ownUpdateOperationSettledAt.current
      || updateBusy || updateStateRefreshing || metadataInFlight.current
      || BLOCKING_UPDATE_STATUSES.has(visibleUpdateState?.operationStatus)) return;
    appliedDiscoverySequence.current = releaseDiscovery.sequence;
    acceptUpdateState(adapter, state);
    setMetadataUnconfirmed(false);
    setMetadataNotice('');
    setUpdateMessage('');
  }, [active, adapter, globalUpdateDiscovery, releaseDiscovery, updateBusy, updateStateRefreshing, visibleUpdateState?.operationStatus]);

  useEffect(() => {
    const generation = ++updateGeneration.current;
    const requestSequence = ++updateReadSequence.current;
    const controller = new AbortController();
    let current = true;
    const isCurrent = () => current && activeRef.current && generation === updateGeneration.current && adapterRef.current === adapter;
    const cancelRead = () => {
      current = false;
      controller.abort();
      updateStateRefreshRef.current?.abort();
      if (generation === updateGeneration.current) updateGeneration.current += 1;
    };
    const adapterChanged = updateStateAdapter !== adapter;
    if (adapterChanged) {
      setUpdateState(null);
      setUpdateStateAdapter(adapter);
      setMetadataUnconfirmed(false);
      setUpdateBusy(false);
      setPendingUpdateOperation(null);
      setPackageFeedback(null);
    }
    updateStateRefreshRef.current = null;
    setUpdateStateRefreshing(false);
    if (!active) {
      setMetadataNotice('');
      setPackageFeedback(null);
      setUpdateMessage('');
      setUpdateStateLoading(false);
      return cancelRead;
    }
    if (!updateAvailable) {
      setUpdateStateLoading(false);
      return cancelRead;
    }
    if (adapterChanged) setUpdateMessage('');
    setUpdateStateLoading(true);
    setUpdateReadMessage('');
    readUpdateState(adapter, controller).then((value) => {
      if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
      acceptUpdateState(adapter, value);
      setUpdateBusy(false);
      setPendingUpdateOperation(null);
      setUpdateReadMessage('');
    }).catch((error) => {
      if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
      setUpdateStateLoading(false);
      setUpdateBusy(false);
      setPendingUpdateOperation(null);
      setUpdateReadMessage(`${updateStateReadError(error)} 请刷新本机状态。`);
    });
    return cancelRead;
  }, [adapter, active, updateAvailable]);

  useEffect(() => {
    const requestAdapter = adapter;
    const operationStatus = visibleUpdateState?.operationStatus;
    if (!active || !updateAvailable || (!preparingDownload && !WORKING_UPDATE_STATUSES.has(operationStatus))) return undefined;
    let live = true;
    const controller = new AbortController();
    let timer;
    let refreshCount = 0;
    const pollInterval = preparingDownload ? DOWNLOAD_POLL_INTERVAL : UPDATE_POLL_INTERVAL;
    const pollLimit = preparingDownload ? DOWNLOAD_POLL_LIMIT : UPDATE_POLL_LIMIT;
    const generation = updateGeneration.current;
    const isCurrent = () => live && activeRef.current && generation === updateGeneration.current && adapterRef.current === requestAdapter;
    const refresh = async () => {
      const requestSequence = ++updateReadSequence.current;
      try {
        const current = await readUpdateState(requestAdapter, controller);
        if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
        acceptUpdateState(requestAdapter, current);
        setUpdateReadMessage('');
        refreshCount += 1;
        const stillWorking = WORKING_UPDATE_STATUSES.has(current?.operationStatus) || preparingDownload;
        if (stillWorking && refreshCount < pollLimit) {
          timer = window.setTimeout(refresh, pollInterval);
        } else if (stillWorking) {
          setUpdateReadMessage('页面已暂停自动刷新。可手动查看最新状态。');
        }
      } catch (error) {
        if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
        setUpdateStateLoading(false);
        setUpdateReadMessage(`${updateStateReadError(error)} 页面仍显示上次状态。请手动刷新。`);
      }
    };
    timer = window.setTimeout(refresh, pollInterval);
    return () => {
      live = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [adapter, active, updateAvailable, updatePollRevision, visibleUpdateState?.operationStatus, preparingDownload]);

  const refreshUpdateState = async () => {
    const requestAdapter = adapter;
    const generation = updateGeneration.current;
    const isCurrent = () => activeRef.current && generation === updateGeneration.current && adapterRef.current === requestAdapter;
    if (!active || !updateAvailable || updateStateRefreshRef.current) return;
    ownUpdateOperationStartedAt.current = Date.now();
    const requestSequence = ++updateReadSequence.current;
    const requestToken = new AbortController();
    updateStateRefreshRef.current = requestToken;
    setUpdateStateRefreshing(true);
    setUpdateReadMessage('正在刷新更新状态…');
    try {
      const current = await readUpdateState(requestAdapter, requestToken);
      if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
      acceptUpdateState(requestAdapter, current);
      setUpdateReadMessage('本机更新状态已刷新。');
      if (!updateBusy) {
        setUpdateMessage('');
        setMetadataNotice('');
      }
      if (WORKING_UPDATE_STATUSES.has(current?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
    } catch (error) {
      if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
      setUpdateStateLoading(false);
      setUpdateReadMessage(`${updateStateReadError(error)}${visibleUpdateState ? ' 页面仍显示上次状态。' : ''} 请稍后再试。`);
      if (WORKING_UPDATE_STATUSES.has(visibleUpdateState?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
    } finally {
      ownUpdateOperationSettledAt.current = Date.now();
      if (updateStateRefreshRef.current === requestToken) {
        updateStateRefreshRef.current = null;
        if (isCurrent()) {
          setUpdateStateRefreshing(false);
          if (requestSequence !== updateReadSequence.current) setUpdateReadMessage('');
        }
      }
    }
  };

  const runUpdateAction = async (action, operationStatus, metadataOnly = false) => {
    const requestAdapter = adapter;
    const generation = updateGeneration.current;
    const isCurrent = () => activeRef.current && generation === updateGeneration.current && adapterRef.current === requestAdapter;
    const isOnlinePackageAction = !metadataOnly && operationStatus !== 'changing-channel';
    const showResult = (message) => {
      if (isOnlinePackageAction) setPackageFeedback({ source: 'online', message });
      else setUpdateMessage(message);
    };
    ownUpdateOperationStartedAt.current = Date.now();
    updateReadSequence.current += 1;
    setUpdateBusy(true);
    setPendingUpdateOperation(operationStatus);
    setUpdateMessage('');
    setPackageFeedback(null);
    setMetadataNotice(metadataOnly ? UPDATE_OPERATION_MESSAGES.checking : '');
    try {
      const value = await (metadataOnly ? readWithDeadline(action) : action());
      if (!isCurrent()) return;
      updateReadSequence.current += 1;
      acceptUpdateState(requestAdapter, value);
      setUpdateReadMessage('');
      if (metadataOnly) {
        const latest = confirmedRelease(value);
        setMetadataUnconfirmed(!latest);
        setMetadataNotice(latest?.status === 'available' && value.updateAvailable === true
          ? ''
          : latest?.status === 'up-to-date' ? '当前版本暂无可用更新。'
            : latest?.status === 'downloaded-and-verified' ? ''
              : updateErrorText(value?.message) || '暂时无法确认是否有更新。请稍后再试。');
      } else {
        if (operationStatus === 'changing-channel') setMetadataUnconfirmed(false);
        showResult(value?.message ?? '更新状态已刷新。');
      }
      if (WORKING_UPDATE_STATUSES.has(value?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
    } catch (error) {
      if (!isCurrent()) return;
      if (metadataOnly) {
        setMetadataUnconfirmed(true);
        const detail = error?.name === 'TimeoutError' ? '检查更新超时。请重试。'
          : error?.message?.startsWith('update-') ? updateErrorText(error.message) : '无法检查更新。请稍后再试。';
        setMetadataNotice(detail);
      } else showResult(error?.message ?? '更新操作失败。');
      if (!(metadataOnly && error?.name === 'TimeoutError') && typeof requestAdapter?.getUpdateState === 'function') {
        try {
          const requestSequence = ++updateReadSequence.current;
          const current = await readUpdateState(requestAdapter);
          if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
          acceptUpdateState(requestAdapter, current);
          if (WORKING_UPDATE_STATUSES.has(current?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
        } catch { /* Keep the original action failure visible. */ }
      }
    } finally {
      ownUpdateOperationSettledAt.current = Date.now();
      if (isCurrent()) {
        if (metadataOnly) setUpdateStateLoading(false);
        setUpdateBusy(false);
        setPendingUpdateOperation(null);
      }
    }
  };

  const downloadTarget = !redownload && typeof adapter.liveUpdate?.applyStagedUpdate === 'function' ? checkedRelease : null;

  const downloadUpdate = async () => {
    const downloaded = await adapter.checkForUpdates();
    if (!downloadTarget) return downloaded;
    const candidate = verifiedInstallCandidate(downloaded);
    if (!candidate) return downloaded;
    if (candidate.version !== downloadTarget.version || candidate.channel !== downloadTarget.channel) {
      return { ...downloaded, message: '发行版本已变化。请核对版本后再升级。' };
    }
    const result = await adapter.liveUpdate.applyStagedUpdate(candidate.archiveDigest);
    setLiveUpdateRequest({ digest: candidate.archiveDigest });
    if (!['running', 'accepted'].includes(result?.status)) {
      return { ...downloaded, message: '更新包已校验。请查看下方的升级状态。' };
    }
    return { ...downloaded, message: '更新包已校验，正在升级。' };
  };

  const checkVersion = () => {
    if (metadataInFlight.current?.adapter === adapter && metadataInFlight.current.generation === updateGeneration.current) return;
    if (waitingToRetry) return;
    if (!canCheckVersion) {
      setMetadataNotice(preview ? '请在 DSH 插件里检查更新。' : '当前版本不支持单独检查。可使用「检查并下载更新」。');
      return;
    }
    if (updateBusy || observedOperation === 'importing' || observedOperation === 'checking-source' || observedOperation === 'changing-channel'
      || observedOperation === 'closing' || observedOperation === 'closed') {
      setMetadataNotice('请等当前更新操作结束后再试。');
      return;
    }
    const request = { adapter, generation: updateGeneration.current };
    metadataInFlight.current = request;
    void runUpdateAction(() => adapter.refreshUpdateMetadata(), 'checking', true).finally(() => {
      if (metadataInFlight.current === request) metadataInFlight.current = null;
    });
  };
  useEffect(() => {
    if (!active || !metadataRequest || consumedMetadataRequest.current === metadataRequest) return;
    consumedMetadataRequest.current = metadataRequest;
    checkVersion();
  }, [active, metadataRequest, checkVersion]);

  const selectUpdateFile = async (event) => {
    const requestAdapter = adapter;
    const generation = updateGeneration.current;
    const isCurrent = () => activeRef.current && generation === updateGeneration.current && adapterRef.current === requestAdapter;
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || updateControlsDisabled) return;
    setMetadataNotice('');
    ownUpdateOperationStartedAt.current = Date.now();
    const showImportResult = (message) => setPackageFeedback({ source: 'offline', message });
    if (!file.name.toLowerCase().endsWith('.zip') || file.size < 1 || file.size > 32 * 1024 * 1024) {
      showImportResult('离线包必须是 ZIP 文件，且不超过 32 MiB。');
      return;
    }
    setUpdateBusy(true);
    updateReadSequence.current += 1;
    setPendingUpdateOperation('importing');
    setPackageFeedback(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!isCurrent()) return;
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
      }
      const result = await requestAdapter.importOfflineUpdatePackage({ fileName: file.name, bytesBase64: btoa(binary) });
      if (!isCurrent()) return;
      updateReadSequence.current += 1;
      acceptUpdateState(requestAdapter, result);
      setUpdateReadMessage('');
      showImportResult(result?.message ?? '离线包已完成校验。');
      if (WORKING_UPDATE_STATUSES.has(result?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
    } catch (error) {
      if (!isCurrent()) return;
      showImportResult(error?.message ?? '离线包校验失败，暂存包未替换。');
      try {
        const requestSequence = ++updateReadSequence.current;
        const current = await readUpdateState(requestAdapter);
        if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
        acceptUpdateState(requestAdapter, current);
        if (WORKING_UPDATE_STATUSES.has(current?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
      } catch { /* Keep the original package failure visible. */ }
    } finally {
      ownUpdateOperationSettledAt.current = Date.now();
      if (isCurrent()) {
        setUpdateBusy(false);
        setPendingUpdateOperation(null);
      }
    }
  };

  const updateErrorText = (message) => ({
    '正在检查所选渠道的更新。': '',
    '当前已是该渠道最新版本。': '当前版本暂无可用更新。',
    '发现新版本。可在「版本与更新」中手动下载。': '',
    '已重新核对暂存更新包的 Release 来源、包内完整性和兼容性。': '',
    '暂存包不可用，已用通过 Release 校验的归档恢复。': '',
    '更新包已暂存，通过 Release 来源、包内完整性和兼容性检查。': '',
    '离线包摘要与本地缓存的 Release 摘要匹配，包内完整性和兼容性检查通过；缓存记录未重新认证，来源仍未经认证，禁止自动安装。': '已导入离线包。来源仍待确认，暂不可安装。',
    '离线包完整性和兼容性检查通过；包未签名，来源声明未经认证，禁止自动安装。': '已导入离线包。来源仍待确认，暂不可安装。',
    '导入文件与已核对发行来源的暂存包一致。已保留该包；应用时仍会重新核对发行来源。': '这份更新包已在本机，已保留原文件。',
    'update-no-public-release': '暂时查不到发布版本。请稍后再试。',
    'update-release-source-unavailable': '暂时无法连接更新服务。请稍后再试。',
    'update-no-stable-release': '暂时没有可用的稳定版。',
    'update-no-test-release': '暂时没有可用的测试版。',
    'update-no-compatible-release-asset': '当前渠道没有适用的更新包。请稍后再试。',
    'update-no-compatible-baseline': '暂未找到可从当前版本安装的更新。',
    'update-current-build-unverified': '暂时无法核对本机版本。请刷新工作台后重新检查更新。',
    'update-release-baseline-invalid': '发布页的更新适用范围有误，请等待修正。',
    'update-release-baseline-mismatch': '更新包与发布页标明的适用范围不一致。原有暂存包已保留。',
    'update-offline-stage-changed': '本机更新包已变化。请重新核对当前包。',
    'update-offline-source-mismatch': '本机更新包与发行页的文件不一致。请从发行页重新下载。',
    'update-offline-baseline-mismatch': '此包不适用于当前版本。可检查更新以获取适用的包。',
    'update-release-digest-missing': 'Release 未提供 SHA-256 文件摘要，已拒绝下载。',
    'update-release-digest-mismatch': '下载包与 GitHub Release 的 SHA-256 不一致；原暂存包未更改。',
    'update-release-origin-mismatch': 'GitHub Release 来源或标签与固定发行仓库不匹配。',
    'update-release-metadata-mismatch': '下载包版本与 GitHub Release 标签不一致。',
    'update-release-invalid': 'GitHub 返回的发行记录格式有误，请在发行页核对版本标签。',
    'update-invalid-json': 'GitHub 返回了无法读取的发行信息。请稍后再检查。',
    'update-release-asset-missing': '发行页缺少可用的更新 ZIP。请等待发布者补齐附件。',
    'update-download-origin-mismatch': '下载跳转到了未经认可的地址，已停止更新。请联系发布者。',
    'update-download-too-large': '发行信息或安装包超出大小上限，已停止更新。请联系发布者。',
    'update-channel-mismatch': '发行版本与所选渠道不匹配。',
    'update-manifest-invalid': '更新包版本清单无效或 DSH 兼容版本不匹配。',
    'update-not-newer': '更新包版本不高于当前版本，未暂存。',
    'update-zip-invalid': 'ZIP 包结构损坏或无效，原暂存包未更改。',
    'update-zip-file-not-allowed': '更新包包含不受支持的文件，请重新下载。',
    'update-zip-special-file': '更新包包含不受支持的文件格式，请重新下载。',
    'update-zip-crc-mismatch': '更新文件校验失败。请重新下载。',
    'update-zip-entry-too-large': 'ZIP 中有文件超过大小上限。',
    'update-zip-total-too-large': 'ZIP 解压后的总大小超过上限。',
    'update-package-files-incomplete': '更新包文件清单不完整或含有额外文件。',
    'update-provenance-mismatch': '构建来源记录与包版本不一致。',
    'update-stage-path-invalid': '更新暂存目录路径不安全，已拒绝写入。',
    'update-version-already-staged': '相同版本已暂存，现有包保持不变。',
    'update-stage-repair-failed': '暂存包修复未完成，可再次检查更新。',
    'update-stage-repair-rollback-failed': '旧暂存包已保留，未能恢复到原位置。请重新检查更新。',
    'update-http-403': '发行源拒绝访问，无法确认更新。请稍后重试。',
    'update-http-404': '发行源或更新包暂不可访问，无法确认更新。',
    'update-http-429': 'GitHub API 请求次数已达上限，请稍后重试。',
    'update-release-rate-limited': 'GitHub 暂时限制更新查询。可稍后重试。',
    'update-http-500': 'GitHub 服务暂时不可用，请稍后重试。',
    'update-network-timeout': '连接 GitHub 或下载超时。请检查网络后重试。',
    'update-network-unavailable': '无法连接 GitHub 或下载中断。请检查网络后重试。',
    'update-operation-failed': '更新检查或暂存未完成。请重新检查，若重复失败可查看本机诊断。',
    'update-operation-cancelled': '本次更新操作已取消；未进入安装。',
    'update-zip-reader-unavailable': '当前环境无法打开离线更新包。',
    'update-offline-file-invalid': '所选离线文件格式无效。',
    'update-operation-in-progress': '已有更新校验正在进行。',
    'update-updater-closed': UPDATE_OPERATION_MESSAGES.closed,
  })[message] ?? (message?.startsWith('update-http-') ? `GitHub 请求失败（${message.slice('update-http-'.length)}）。` : message);
  const rawUpdateMessage = packageFeedback?.message ?? (updateMessage || visibleUpdateState?.message || '');
  const rejection = rawUpdateMessage === 'update-manifest-invalid' ? visibleUpdateState?.lastRejection : null;
  let shownUpdateMessage = rawUpdateMessage.startsWith('update-asset-integrity-failed:')
    ? '更新文件校验失败。请重新下载。' : updateErrorText(rawUpdateMessage);
  if (rejection?.reason === 'dsh-compatibility-mismatch') {
    shownUpdateMessage = `版本 ${rejection.packageVersion} 需要 DSH ${rejection.packageDshCompatibility}，此工作台适用 DSH ${visibleUpdateState.dshCompatibility}。请选择兼容的更新包。`;
  } else if (rejection?.reason === 'channel-mismatch') {
    shownUpdateMessage = `这个更新包属于${channelLabel(rejection.packageChannel)}，当前选择${channelLabel(visibleUpdateState.channel)}。可切换渠道后再导入。`;
  }
  const latestPublished = visibleUpdateState?.latestPublished?.channel === visibleUpdateState?.channel
    ? visibleUpdateState?.latestPublished?.version : null;
  const fromReleaseNotice = latestPublished && visibleUpdateState.latestPublished.source === 'notice';
  const latestLabel = visibleUpdateState?.channel === 'test' ? '最新测试版' : '最新稳定版';
  const noticeCheckedAt = typeof visibleUpdateState?.lastNoticeCheckedAt === 'string'
    && Number.isFinite(Date.parse(visibleUpdateState.lastNoticeCheckedAt)) ? visibleUpdateState.lastNoticeCheckedAt : null;
  const fullCheckAt = typeof visibleUpdateState?.lastCheckAt === 'string'
    && Number.isFinite(Date.parse(visibleUpdateState.lastCheckAt)) ? visibleUpdateState.lastCheckAt : null;
  const useNoticeCheckTime = noticeCheckedAt && (!fullCheckAt || Date.parse(noticeCheckedAt) > Date.parse(fullCheckAt));
  const checkedAt = useNoticeCheckTime ? noticeCheckedAt : fullCheckAt;
  const checkedAtLabel = useNoticeCheckTime ? '上次稳定版公告检查' : '最近完整检查';
  const formattedCheckedAt = checkedAt ? new Date(checkedAt).toLocaleString() : null;
  const downloadNotice = showDownload && !redownload && checkedRelease
    ? latestPublished && checkedRelease.version !== latestPublished
      ? `可先更新到 ${checkedRelease.version}。`
      : `有新版本 ${checkedRelease.version} 可下载。`
    : '';
  const rateLimitNotice = waitingToRetry
    ? `${fromReleaseNotice ? '暂时无法核对更新包。' : 'GitHub 暂时限制更新查询。'}${new Date(retryTime).toLocaleString()} 后可重试。` : '';
  const showReleaseNoticeLink = Boolean(rateLimitNotice && fromReleaseNotice);
  const retryReadyNotice = !waitingToRetry && Number.isFinite(retryTime) && !updateBusy
    ? (canVerifyImportedPackage ? '现在可以核对已导入更新包的来源。' : '现在可以重新检查更新。') : '';
  const primaryUpdateNotice = operationInProgress ? ''
    : rateLimitNotice || retryReadyNotice || (packageFeedback?.source === 'online' ? shownUpdateMessage : metadataNotice || downloadNotice);
  const importNotice = packageFeedback?.source === 'offline' ? shownUpdateMessage : '';
  const previousUpdateNotice = !updateMessage && !packageFeedback && !primaryUpdateNotice && !updateBusy
    && !WORKING_UPDATE_STATUSES.has(observedOperation) ? shownUpdateMessage : '';
  const upToDate = previousUpdateNotice && rawUpdateMessage === '当前已是该渠道最新版本。';
  const installAction = Boolean(liveCandidate && adapter.liveUpdate);
  const showOfflineFallback = Number.isFinite(retryTime) && !installAction && typeof adapter.importOfflineUpdatePackage === 'function';
  const importControl = <>
    <label className={`button release-update-import${updateControlsDisabled ? ' is-disabled' : ''}`}>导入离线 ZIP
      <input type="file" accept=".zip,application/zip" disabled={updateControlsDisabled && !importingPackage}
        aria-disabled={importingPackage} onClick={(event) => { if (updateControlsDisabled) event.preventDefault(); }} onChange={selectUpdateFile} />
    </label>
    <p className="release-update-status release-action-feedback release-live-message" role="status">{importNotice}</p>
  </>;
  const showLegacyUpgradeHelp = visibleUpdateState?.channel === 'stable'
    && rawUpdateMessage === 'update-no-compatible-baseline' && !updateControlsDisabled && !showDownload && !installAction;
  const openRecoveryGuide = () => {
    options.current.open = true;
    recoveryGuide.current.open = true;
    recoveryGuide.current.querySelector('summary')?.focus();
  };

  const markRead = () => {
    try { window.localStorage.setItem(readStateKey, releaseId); } catch { /* Read state is a convenience and remains available for this session. */ }
    setReadReleaseId(releaseId);
    setNoticeOpen(false);
  };
  return <section className="release-center wb-ui-surface" aria-label="版本与更新">
    <header className="release-center-heading">
      <div><h2 ref={releaseHeading} id="workbench-release-heading" tabIndex={-1}>版本与更新</h2></div>
      <div className="release-version-actions">
        <div className="release-version">
          <b>当前安装 {visibleUpdateState?.currentVersion ?? pluginPackage.version}</b>
          {updateAvailable && <span>{latestPublished && !fromReleaseNotice && (visibleUpdateState.lastCheckOutcome !== 'checked' || rateLimitNotice) ? '上次查到的' : ''}{latestLabel}
            {' '}{latestPublished ?? '待检查'}{fromReleaseNotice && '（发行公告）'}</span>}
          {checkedAtLabel && formattedCheckedAt && <small>{checkedAtLabel} {formattedCheckedAt}</small>}
          {globalUpdateDiscovery && <small>自动检查稳定版发行公告：每 5 分钟（窗口可见时）</small>}
          {checkedRelease && latestPublished && checkedRelease.version !== latestPublished && visibleUpdateState.updateAvailable === true
            && <small>可先更新到 {checkedRelease.version}</small>}
        </div>
        {updateAvailable && <div className="release-check-primary">
          {canCheckVersion ? <>
            <button ref={checkButton} className={showDownload || installAction || canVerifyImportedPackage || showLegacyUpgradeHelp || rateLimitNotice ? 'button' : 'button button-primary'} type="button" aria-disabled={onlineUpdateDisabled} onClick={() => {
              if (!onlineUpdateDisabled) checkVersion();
            }}>检查更新</button>
            {showDownload && !waitingToRetry && <button ref={attachDownloadButton} className={redownload || canVerifyImportedPackage ? 'button' : 'button button-primary'} type="button" aria-disabled={onlineUpdateDisabled} onClick={() => {
              if (!onlineUpdateDisabled) void runUpdateAction(downloadUpdate, 'preparing-download');
            }}>{downloadTarget ? `升级到 ${downloadTarget.version}` : redownload ? '重新下载' : '下载更新'}</button>}
          </> : <>
            <button ref={checkButton} className={installAction || canVerifyImportedPackage || showLegacyUpgradeHelp || rateLimitNotice ? 'button' : 'button button-primary'} type="button" aria-disabled={onlineUpdateDisabled} onClick={() => {
              if (!onlineUpdateDisabled) void runUpdateAction(() => adapter.checkForUpdates(), 'checking');
            }}>检查并下载更新</button>
          </>}
          {canVerifyImportedPackage && <button ref={attachSourceCheckButton} className={waitingToRetry ? 'button' : 'button button-primary'} type="button" aria-disabled={onlineUpdateDisabled} onClick={() => {
            if (!onlineUpdateDisabled) void runUpdateAction(() => adapter.verifyImportedUpdatePackage({
              expectedArchiveDigest: `sha256:${staged.receipt.zipSha256}`,
            }), 'checking-source');
          }}>核对更新包来源</button>}
          {showLegacyUpgradeHelp && <a className="button button-primary" href={`https://github.com/${RELEASE_REPOSITORY}#旧版本保留数据升级`}
            target="_blank" rel="noreferrer">查看保留数据的升级办法</a>}
          {rateLimitNotice && <a className={showReleaseNoticeLink ? 'button button-primary' : 'button'}
            href={`https://github.com/${RELEASE_REPOSITORY}/releases${fromReleaseNotice ? '/tag/v' + encodeURIComponent(latestPublished) : ''}`}
            target="_blank" rel="noreferrer">{fromReleaseNotice ? '查看发行公告' : '查看发行记录'}</a>}
        </div>}
      </div>
      <p className="release-metadata-feedback release-live-message" role="status">{primaryUpdateNotice}</p>
    </header>

    <section className="release-update" aria-label="插件更新">
      {updateAvailable ? <>
        {hostBuildMismatch && <p role="alert">页面和插件版本不同。更新结束后请刷新页面。</p>}
        {operationInProgress && <UpdateProgress message={UPDATE_OPERATION_MESSAGES[updateOperation]}
          download={updateOperation === 'downloading' ? visibleUpdateState?.downloadProgress : null} />}
        {showOfflineFallback && <div className="release-update-download-actions">
          <p>已有适用于当前版本的 ZIP 时，可以先导入。核对来源后才能安装。</p>
          {importControl}
        </div>}
        {previousUpdateNotice && <p className="release-previous-result">{upToDate ? '当前已是最新版本。' : <><b>上次更新记录</b> · {previousUpdateNotice}</>}</p>}
        <p className="release-update-status release-live-message" role="status">{!operationInProgress && updateMessage && !primaryUpdateNotice && !importNotice ? shownUpdateMessage : ''}</p>
        {checkedRelease && metadataUnconfirmed && <p>上次查到的版本 {checkedRelease.version}（{channelLabel(checkedRelease.channel)}）</p>}
        {!operationInProgress && updateOperation !== 'idle' && !metadataNotice && <p className="release-update-status release-live-message" role="status">
          {UPDATE_OPERATION_MESSAGES[updateOperation] ?? (updateStateLoading ? '正在获取更新状态…' : '暂时无法确认更新状态。')}
        </p>}
        {staged && !retainedStage && <div className="release-update-stage-summary" role="status">
          <b>{liveCandidate ? '已下载' : '本机更新包'} {staged.version}（{channelLabel(staged.channel)}）</b>
          {incompatibleDsh && <span>需要 DSH {stagedDsh}，当前更新器要求 DSH {visibleUpdateState.dshCompatibility}。</span>}
          {!liveCandidate && !incompatibleDsh && <span>{stagedUsage(staged, visibleUpdateState)}</span>}
        </div>}
        {active && adapter.liveUpdate && <LiveUpdateControls connection={adapter.liveUpdate} candidate={liveCandidate}
          clientBuildTime={builtAt} disabled={updateControlsDisabled} compactBeforeInstall
          operationRequest={liveUpdateRequest} onOpenRecoveryGuide={openRecoveryGuide}
          onReviewTasks={refreshUpdateState} needsTaskReview={needsTaskReview} />}
        {onOpenUpdateQueueTask && queuedTasks.length > 0 && <details className="release-options" open={needsTaskReview || undefined}>
          <summary>排队和暂停的原任务</summary>
          <ul>{queuedTasks.map(task => <li key={task.handoffId}>
            <span>{task.queueState === 'claimed' ? '执行中断，请核对原会话结果'
              : task.queueState === 'queued' ? '排队中' : '已暂停'}</span>{' '}
            <button type="button" className="button" disabled={maintenance?.active || updateBusy}
              onClick={event => onOpenUpdateQueueTask(task, event.currentTarget)}>打开原任务 · {task.handoffId.slice(-8)}</button>
          </li>)}</ul>
        </details>}
        <details className="release-options" ref={options}>
          <summary>高级选项与诊断</summary>
          <div className="release-options-content">
            <div className="release-update-heading">
              <label className="release-channel-select">更新渠道
                <select aria-label="更新渠道" value={visibleUpdateState?.channel ?? 'stable'} disabled={updateControlsDisabled}
                  onChange={(event) => runUpdateAction(() => adapter.setUpdateChannel({ channel: event.target.value }), 'changing-channel')}>
                  <option value="stable">稳定版（默认）</option><option value="test">测试版</option>
                </select>
              </label>
              {!showOfflineFallback && <div className="release-update-download-actions">{importControl}</div>}
            </div>
            <div className="release-update-readback">
              <small>{checkStartLabel}</small>
              <button className="button" type="button" aria-disabled={updateStateRefreshing} onClick={refreshUpdateState}>刷新本机状态</button>
              <p className="release-update-status release-action-feedback release-live-message" role="status">{updateReadMessage}</p>
            </div>
            <details className="release-options release-technical-details"><summary>更新包与构建</summary>
              <p>更新来源：{visibleUpdateState?.releaseRepository ?? RELEASE_REPOSITORY} 的 GitHub Releases。适用 DSH {visibleUpdateState?.dshCompatibility ?? releaseNotes.dshCompatibility}。</p>
              {(builtAt || visibleUpdateState?.runningBuildTime) && <p>客户端构建：{builtAt || '未知'} · 宿主构建：{visibleUpdateState?.runningBuildTime || '未知'}</p>}
              {staged && <div className="release-update-stage">
                {retainedStage && <b className="release-update-stage-summary">本机保留的更新包 {staged.version}（{channelLabel(staged.channel)}）</b>}
                {stagedDsh && <span>包要求 DSH {stagedDsh}{incompatibleDsh ? `，当前更新器要求 DSH ${visibleUpdateState.dshCompatibility}。此包与当前 DSH 要求不匹配。` : ''}</span>}
                <span>{staged.sourceVerification === 'github-release-metadata-and-asset-digest'
                  ? '在线获取时已比对固定 GitHub Release 与附件 SHA-256。'
                  : ['local-cached-release-digest-match-not-reauthenticated', 'previous-github-api-release-digest-match'].includes(staged.sourceVerification)
                    ? '离线 ZIP 通过包内校验，摘要匹配缓存记录，发行来源待核对。'
                    : staged.sourceVerification === 'unsigned-source-claim-only' ? '离线 ZIP 通过包内校验，发行来源待核对。' : '旧记录未提供可确认的发行来源。'}</span>
                <span>{stagedUsage(staged, visibleUpdateState)}</span>
              </div>}
              {active && typeof adapter.getReleasePackageEvidence === 'function' && <ReleasePackageEvidence adapter={adapter} staged={staged} />}
            </details>
            {adapter.openVersionQueryConversation && <details className="release-options">
              <summary>在会话中查询版本</summary>
              <p>打开会话后，可以发送预填的问题。每次读取版本都需要你确认。</p>
              <button type="button" className="button" disabled={openingVersionConversation} onClick={async () => {
                setOpeningVersionConversation(true);
                setVersionConversationIssue('');
                try { await adapter.openVersionQueryConversation(conversationRecovery); }
                catch (error) { setVersionConversationIssue(error?.message || 'unavailable'); }
                finally { setOpeningVersionConversation(false); }
              }}>{openingVersionConversation ? '正在打开…' : conversationAction || '打开版本查询会话'}</button>
              {conversationMessage && <p role="alert">{conversationMessage}</p>}
            </details>}
            <div className="release-guides"><details ref={recoveryGuide}>
              <summary>更新受阻与回退指引</summary><ol>{releaseNotes.rollbackSteps.map((item) => <li key={item}>{item}</li>)}</ol>
            </details></div>
            <section className="release-diagnostic" aria-label="本机诊断信息">
              <SupportDiagnostic payload={diagnostic} label="反馈与本机诊断" filename="ai-workbench-diagnostic.json"
                description="诊断信息保存在本机。反馈时可附上诊断文件和遇到问题前的操作。" />
            </section>
          </div>
        </details>
      </> : <p>请在桌面 DSH 的工作台中检查或导入更新。</p>}
    </section>

    {!updateAvailable && <section className="release-diagnostic" aria-label="本机诊断信息">
      <SupportDiagnostic payload={diagnostic} label="反馈与本机诊断" filename="ai-workbench-diagnostic.json"
        description="诊断信息保存在本机。反馈时可附上诊断文件和遇到问题前的操作。" />
    </section>}

    <section className="release-notice" aria-label="当前更新说明">
      <div className="release-notice-top"><div><h3>此版本的更新说明</h3><span className={`release-read-state${isRead ? ' is-read' : ''}`}>{isRead ? '已读' : '未读'}</span></div>
        <button className="button" type="button" aria-expanded={noticeOpen} aria-controls="release-notice-body" onClick={noticeOpen ? markRead : () => setNoticeOpen(true)}>{noticeOpen ? '标记已读并收起' : '查看完整更新说明'}</button>
      </div>
      <div id="release-notice-body" className="release-notice-body" hidden={!noticeOpen}>
        <h4>{releaseNotes.title}</h4>
        <div className="release-note-details">
          <details><summary>本次变更（{releaseNotes.changes.length} 项）</summary><h4>本次变更</h4><ul>{releaseNotes.changes.map((item) => <li key={item}>{item}</li>)}</ul></details>
          <details><summary>已知限制（{releaseNotes.limitations.length} 项）</summary><h4>已知限制</h4><ul>{releaseNotes.limitations.map((item) => <li key={item}>{item}</li>)}</ul></details>
        </div>
        <div className="release-guides">
          <details><summary>安装指引</summary><ol>{releaseNotes.installSteps.map((item) => <li key={item}>{item}</li>)}</ol></details>
          <details><summary>回退指引</summary><ol>{releaseNotes.rollbackSteps.map((item) => <li key={item}>{item}</li>)}</ol></details>
        </div>
      </div>
    </section>

  </section>;
          }
function stagedUsage(staged, state) {
  if (state.stagedVersionRelation === 'same' || staged.version === state.currentVersion) {
    return '与当前版本相同，无需安装。';
  }
  if (state.stagedVersionRelation === 'older') return '这是旧版更新包，已留在本机。';
  if (staged.channel !== state.channel) return '这个更新包来自其他渠道。切换渠道后可再检查。';
  if (staged.sourceVerification !== 'github-release-metadata-and-asset-digest') return '离线包的来源仍待确认，暂不可安装。';
  if (state.stagedVersionRelation !== 'newer' || !staged.receipt?.dshCompatibility || !state.dshCompatibility) {
    return '暂时无法确认能否安装。请重新检查更新。';
  }
  if (staged.receipt.dshCompatibility !== state.dshCompatibility) return '这个更新包适用于其他 DSH 版本。';
  return staged.receipt.reviewedRecovery ? '可通过安全启动检查能否安装。' : '暂时无法确认能否恢复到旧版。请联系维护者。';
}

function channelLabel(channel) {
  return channel === 'stable' ? '稳定版' : channel === 'test' ? '测试版' : '渠道待核对';
}
