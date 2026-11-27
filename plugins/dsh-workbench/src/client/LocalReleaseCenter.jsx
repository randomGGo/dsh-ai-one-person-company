import React, { useCallback, useEffect, useRef, useState } from 'react';
import pluginPackage from '../../package.json';
import releaseNotes from '../release/current.json';
import { ReleasePackageEvidence } from './ReleasePackageEvidence.jsx';
import { LiveUpdateControls } from './LiveUpdateControls.jsx';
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
const WORKING_UPDATE_STATUSES = new Set(['checking', 'importing', 'changing-channel']);
const BLOCKING_UPDATE_STATUSES = new Set([...WORKING_UPDATE_STATUSES, 'closing', 'closed']);
const UPDATE_OPERATION_MESSAGES = {
  idle: '更新器空闲。',
  checking: '后台更新检查进行中。',
  'preparing-download': '正在核对发行信息，准备更新包。',
  downloading: '正在下载更新包。',
  verifying: '正在校验更新包。',
  importing: '正在导入并校验离线更新包。',
  'changing-channel': '正在切换更新渠道。',
  closing: '更新器正在停止；更新操作已禁用。',
  closed: '更新器已关闭；更新操作不可用。',
};

function savedReadRelease() {
  try { return window.localStorage.getItem(readStateKey); } catch { return null; }
}

function confirmedRelease(state) {
  const latest = state?.latest;
  return state?.lastCheckOutcome === 'checked' && latest?.channel === state.channel && latest?.version
    && ['up-to-date', 'available', 'downloaded-and-verified'].includes(latest.status) ? latest : null;
}

const readUpdateState = (adapter, controller) => readWithDeadline(() => adapter.getUpdateState(), controller);
const updateStateReadError = (error) => error?.name === 'TimeoutError' ? '本机更新状态读取超时。'
  : error?.message ?? '无法读取更新状态。';

export function LocalReleaseCenter({ adapter, active = true, preview, archiveWorkspaceCapability, onUpdateState, metadataRequest = 0 }) {
  const releaseId = `${pluginPackage.version}:${builtAt ?? 'unknown-build'}`;
  const [readReleaseId, setReadReleaseId] = useState(savedReadRelease);
  const [noticeOpen, setNoticeOpen] = useState(false);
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
  const options = useRef(null);
  const recoveryGuide = useRef(null);
  const attachDownloadButton = useCallback((node) => {
    if (!node && downloadButton.current === document.activeElement) checkButton.current?.focus();
    downloadButton.current = node;
  }, []);
  const [updateReadMessage, setUpdateReadMessage] = useState('');
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateStateRefreshing, setUpdateStateRefreshing] = useState(false);
  const [updateStateLoading, setUpdateStateLoading] = useState(() => active && typeof adapter?.getUpdateState === 'function');
  const [pendingUpdateOperation, setPendingUpdateOperation] = useState(null);
  const [updatePollRevision, setUpdatePollRevision] = useState(0);
  const updateGeneration = useRef(0);
  const updateReadSequence = useRef(0);
  const updateStateRefreshRef = useRef(null);
  const adapterRef = useRef(adapter);
  const activeRef = useRef(active);
  adapterRef.current = adapter;
  activeRef.current = active;
  const updateAvailable = typeof adapter?.getUpdateState === 'function';
  const canCheckVersion = typeof adapter?.refreshUpdateMetadata === 'function';
  const visibleUpdateState = updateStateAdapter === adapter ? updateState : null;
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
  const liveCandidate = staged?.status === 'pending-safe-install' && visibleUpdateState.stagedVersionRelation === 'newer'
    && staged.channel === visibleUpdateState.channel && stagedDsh && stagedDsh === visibleUpdateState.dshCompatibility
    && staged.sourceVerification === 'github-release-metadata-and-asset-digest' && staged.receipt?.reviewedRecovery === true
    && /^sha256:[a-f0-9]{64}$/.test(staged.archiveDigest ?? '') ? staged : null;
  const hostBuildMismatch = builtAt && visibleUpdateState?.runningBuildTime && builtAt !== visibleUpdateState.runningBuildTime;
  const preparingDownload = updateBusy && pendingUpdateOperation === 'preparing-download';
  const importingPackage = updateBusy && pendingUpdateOperation === 'importing';
  const updateOperation = observedOperation === 'closing' || observedOperation === 'closed'
    ? observedOperation : observedOperation === 'checking' && ['downloading', 'verifying'].includes(visibleUpdateState.operationPhase)
      ? visibleUpdateState.operationPhase : updateBusy && pendingUpdateOperation ? pendingUpdateOperation : observedOperation;
  const showDownload = preparingDownload
    || (!metadataUnconfirmed && visibleUpdateState?.updateAvailable === true && checkedRelease?.status === 'available');
  const updateOperationBlocksActions = BLOCKING_UPDATE_STATUSES.has(observedOperation)
    || updateStateLoading || updateStateAdapter !== adapter;
  const updateControlsDisabled = updateBusy || updateOperationBlocksActions;
  const checkStart = visibleUpdateState?.lastCheckAt;
  const checkStartBasis = visibleUpdateState?.lastCheckAtBasis;
  const parsedCheckStart = typeof checkStart === 'string' ? Date.parse(checkStart) : NaN;
  const checkStartLabel = Number.isFinite(parsedCheckStart) && checkStartBasis === 'attempt-start'
    ? `${observedOperation === 'checking' ? '本次' : '最近一次'}检查尝试开始于 ${new Date(parsedCheckStart).toLocaleString()}。`
    : Number.isFinite(parsedCheckStart)
      ? `最近记录的检查时间：${new Date(parsedCheckStart).toLocaleString()}（起点口径未提供）。`
    : observedOperation === 'checking' ? '检查进行中；未提供尝试开始时点。'
      : '尚未提供检查尝试开始时点。';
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
      setUpdateReadMessage(`${updateStateReadError(error)} 可以刷新本机状态后重试。`);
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
          setUpdateReadMessage('自动状态刷新已暂停；保留了最后读取状态。可手动刷新状态。');
        }
      } catch (error) {
        if (!isCurrent() || requestSequence !== updateReadSequence.current) return;
        setUpdateStateLoading(false);
        setUpdateReadMessage(`${updateStateReadError(error)} 已保留上次读取状态；可手动刷新状态。`);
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
    const requestSequence = ++updateReadSequence.current;
    const requestToken = new AbortController();
    updateStateRefreshRef.current = requestToken;
    setUpdateStateRefreshing(true);
    setUpdateReadMessage('正在只读刷新更新状态…');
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
      setUpdateReadMessage(`${updateStateReadError(error)}${visibleUpdateState ? ' 已保留上次读取状态；可稍后重试。' : ' 可稍后重试。'}`);
      if (WORKING_UPDATE_STATUSES.has(visibleUpdateState?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
    } finally {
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
    updateReadSequence.current += 1;
    setUpdateBusy(true);
    setPendingUpdateOperation(operationStatus);
    setUpdateMessage('');
    setPackageFeedback(null);
    setMetadataNotice(metadataOnly ? '正在检查版本信息，不下载更新包…' : '');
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
          ? `发现新版本 ${latest.version}。尚未下载。`
          : latest?.status === 'up-to-date' ? '当前已是此渠道的最新版本。'
            : latest?.status === 'downloaded-and-verified' ? '已确认发行版本 ' + latest.version + '。可查看本机暂存记录。'
              : updateErrorText(value?.message) || '此次检查未确认可用的新版本。未下载更新包。');
      } else {
        if (operationStatus === 'changing-channel') setMetadataUnconfirmed(false);
        showResult(value?.message ?? '更新状态已刷新。');
      }
      if (WORKING_UPDATE_STATUSES.has(value?.operationStatus)) setUpdatePollRevision((revision) => revision + 1);
    } catch (error) {
      if (!isCurrent()) return;
      if (metadataOnly) {
        setMetadataUnconfirmed(true);
        const detail = error?.name === 'TimeoutError' ? '检查发行版本超时。'
          : error?.message?.startsWith('update-') ? updateErrorText(error.message) : '无法检查版本。';
        setMetadataNotice(`${detail} 可重试或导入离线 ZIP。此次未下载更新包。`);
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
      if (isCurrent()) {
        if (metadataOnly) setUpdateStateLoading(false);
        setUpdateBusy(false);
        setPendingUpdateOperation(null);
      }
    }
  };

  const checkVersion = () => {
    if (metadataInFlight.current?.adapter === adapter && metadataInFlight.current.generation === updateGeneration.current) return;
    if (!canCheckVersion) {
      setMetadataNotice(preview ? '合成预览不连接发行源，无法确认是否有新版本。' : '当前运行版本不支持此处检查版本。');
      return;
    }
    if (updateBusy || observedOperation === 'importing' || observedOperation === 'changing-channel'
      || observedOperation === 'closing' || observedOperation === 'closed') {
      setMetadataNotice('更新器当前不可接受新检查。请待当前操作结束后重试。');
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
      if (isCurrent()) {
        setUpdateBusy(false);
        setPendingUpdateOperation(null);
      }
    }
  };

  const updateErrorText = (message) => ({
    'update-no-public-release': '无法确认该 GitHub 发行源的版本。可重新检查。',
    'update-release-source-unavailable': '无法访问发行源，未能确认最新版本。仓库可能暂不可公开访问。',
    'update-no-stable-release': '可以读取发行源，但 GitHub 未返回最新稳定版。',
    'update-no-test-release': '可以读取发行源，最近的发行记录中没有测试版。',
    'update-no-compatible-release-asset': '该渠道没有符合要求的更新包。',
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
    'update-zip-file-not-allowed': 'ZIP 包包含不在白名单中的文件路径。',
    'update-zip-special-file': 'ZIP 包包含符号链接、特殊文件或加密内容。',
    'update-zip-crc-mismatch': 'ZIP 文件 CRC 校验失败，原暂存包未更改。',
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
    'update-http-500': 'GitHub 服务暂时不可用，请稍后重试。',
    'update-network-timeout': '连接 GitHub 或下载超时。请检查网络后重试。',
    'update-network-unavailable': '无法连接 GitHub 或下载中断。请检查网络后重试。',
    'update-operation-failed': '更新检查或暂存未完成。请重新检查，若重复失败可查看本机诊断。',
    'update-operation-cancelled': '本次更新操作已取消；未进入安装。',
    'update-zip-reader-unavailable': '当前 Host 缺少 ZIP 读取能力，无法导入。',
    'update-offline-file-invalid': '所选离线文件格式无效。',
    'update-operation-in-progress': '已有更新校验正在进行。',
    'update-updater-closed': '更新器已关闭，本次无法检查或导入。',
  })[message] ?? (message?.startsWith('update-http-') ? `GitHub 请求失败（${message.slice('update-http-'.length)}）。` : message);
  const rawUpdateMessage = packageFeedback?.message ?? (updateMessage || visibleUpdateState?.message || '');
  const rejection = rawUpdateMessage === 'update-manifest-invalid' ? visibleUpdateState?.lastRejection : null;
  let shownUpdateMessage = rawUpdateMessage === '正在检查所选渠道的更新。' ? '' : rawUpdateMessage.startsWith('update-asset-integrity-failed:')
    ? '包内文件的大小或指纹与清单不符，原暂存包未更改。' : updateErrorText(rawUpdateMessage);
  if (rejection?.reason === 'dsh-compatibility-mismatch') {
    shownUpdateMessage = `候选包 ${rejection.packageVersion} 要求 DSH ${rejection.packageDshCompatibility}，当前更新器校验 DSH ${visibleUpdateState.dshCompatibility}。请选择兼容包，原暂存记录仍可查看。`;
  } else if (rejection?.reason === 'channel-mismatch') {
    shownUpdateMessage = `候选包属于${channelLabel(rejection.packageChannel)}，当前选择${channelLabel(visibleUpdateState.channel)}。可切换渠道后再导入。`;
  }
  const primaryUpdateNotice = preparingDownload ? UPDATE_OPERATION_MESSAGES[updateOperation]
    : packageFeedback?.source === 'online' ? shownUpdateMessage : metadataNotice;
  const importNotice = importingPackage ? UPDATE_OPERATION_MESSAGES[updateOperation]
    : packageFeedback?.source === 'offline' ? shownUpdateMessage : '';
  const previousUpdateNotice = !updateMessage && !packageFeedback && !metadataNotice && !updateBusy
    && !WORKING_UPDATE_STATUSES.has(observedOperation) ? shownUpdateMessage : '';
  const installAction = Boolean(liveCandidate && adapter.liveUpdate);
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
      <div><h2 id="workbench-release-heading" tabIndex={-1}>版本与更新</h2></div>
      <div className="release-version-actions">
        <div className="release-version" aria-label="当前客户端版本"><b>已安装客户端 {pluginPackage.version}</b></div>
        {updateAvailable && <div className="release-check-primary">
          {canCheckVersion ? <>
            <button ref={checkButton} className={showDownload || installAction ? 'button' : 'button button-primary'} type="button" aria-disabled={updateControlsDisabled} onClick={() => {
              if (!updateControlsDisabled) checkVersion();
            }}>检查版本</button>
            {showDownload && <button ref={attachDownloadButton} className="button button-primary" type="button" aria-disabled={updateControlsDisabled} onClick={() => {
              if (!updateControlsDisabled) void runUpdateAction(() => adapter.checkForUpdates(), 'preparing-download');
            }}>检查并下载更新包</button>}
          </> : <>
            <button className={installAction ? 'button' : 'button button-primary'} type="button" aria-disabled={updateControlsDisabled} onClick={() => {
              if (!updateControlsDisabled) void runUpdateAction(() => adapter.checkForUpdates(), 'checking');
            }}>立即检查并下载</button>
          </>}
        </div>}
      </div>
      <p className="release-metadata-feedback release-live-message" role="status">{primaryUpdateNotice}</p>
    </header>

    <section className="release-update" aria-label="插件更新">
      {updateAvailable ? <>
        {hostBuildMismatch && <p role="alert">客户端与 Host 的构建时间不同。更新应用完成后，可刷新页面再核对版本。</p>}
        {previousUpdateNotice && <p className="release-previous-result"><b>上次更新记录</b> · {previousUpdateNotice}</p>}
        <p className="release-update-status release-live-message" role="status">{updateMessage && !primaryUpdateNotice && !importNotice ? shownUpdateMessage : ''}</p>
        {checkedRelease && (checkedRelease.version !== staged?.version || metadataUnconfirmed) && <p>{metadataUnconfirmed ? '上次确认的发行版本' : '最近确认的发行版本'} {checkedRelease.version}（{channelLabel(checkedRelease.channel)}）
          {metadataUnconfirmed && ' · 本次检查尚未确认。请重新检查。'}</p>}
        {updateOperation !== 'idle' && !importingPackage && !preparingDownload && !metadataNotice && <p className="release-update-status release-live-message" role="status">
          {UPDATE_OPERATION_MESSAGES[updateOperation] ?? (updateStateLoading ? '正在读取更新状态。' : visibleUpdateState ? '更新器未提供操作状态。' : '更新状态尚未确认。')}
        </p>}
        {staged && <div className="release-update-stage-summary" role="status">
          <b>{retainedStage ? '本机保留的暂存记录' : liveCandidate ? '本机待安装包' : '本机暂存包'} {staged.version}（{channelLabel(staged.channel)}）</b>
          {incompatibleDsh && <span>需要 DSH {stagedDsh}，当前更新器要求 DSH {visibleUpdateState.dshCompatibility}。</span>}
          {!liveCandidate && !incompatibleDsh && <span>{stagedUsage(staged, visibleUpdateState)}</span>}
        </div>}
        {active && adapter.liveUpdate && <LiveUpdateControls connection={adapter.liveUpdate} candidate={liveCandidate}
          clientBuildTime={builtAt} disabled={updateControlsDisabled} onOpenRecoveryGuide={openRecoveryGuide} />}
        <details className="release-options" ref={options}>
          <summary>高级选项与诊断</summary>
          <div className="release-options-content">
            <div className="release-update-heading">
              <label className="release-channel-select">更新渠道
                <select aria-label="更新渠道" value={visibleUpdateState?.channel ?? 'stable'} disabled={updateControlsDisabled}
                  onChange={(event) => runUpdateAction(() => adapter.setUpdateChannel({ channel: event.target.value }), 'changing-channel')}>
                  <option value="stable">稳定版（默认）</option><option value="test">测试版（主动选择）</option>
                </select>
              </label>
              <div className="release-update-download-actions">
                <label className={`button release-update-import${updateControlsDisabled ? ' is-disabled' : ''}`}>导入离线 ZIP
                  <input type="file" accept=".zip,application/zip" disabled={updateControlsDisabled && !importingPackage}
                    aria-disabled={importingPackage} onClick={(event) => { if (updateControlsDisabled) event.preventDefault(); }} onChange={selectUpdateFile} />
                </label>
                <p className="release-update-status release-action-feedback release-live-message" role="status">{importNotice}</p>
              </div>
            </div>
            <p>运行中的宿主组件 {visibleUpdateState?.currentVersion ?? '待核对'} · 客户端要求 DSH {releaseNotes.dshCompatibility}</p>
            <details><summary>更新来源</summary><p>通过 {visibleUpdateState?.releaseRepository ?? RELEASE_REPOSITORY} 的 GitHub Releases 查询版本。自动检查只读取发行信息。</p></details>
            {(builtAt || visibleUpdateState?.runningBuildTime) && <details className="release-build-details">
              <summary>构建时间与兼容性</summary>
              <p>客户端：{builtAt || '未知'} · 宿主：{visibleUpdateState?.runningBuildTime || '未知'}</p>
              <p>宿主更新包要求 DSH {visibleUpdateState?.dshCompatibility ?? '未记录'}</p>
            </details>}
            <div className="release-update-readback">
              {updateOperation === 'idle' && <p className="release-update-status">更新器空闲。</p>}
              <small>{checkStartLabel}</small>
              <button className="button" type="button" aria-disabled={updateStateRefreshing} onClick={refreshUpdateState}>刷新本机状态</button>
              <p className="release-update-status release-action-feedback release-live-message" role="status">{updateReadMessage}</p>
            </div>
            {staged && <div className="release-update-stage">
              {stagedDsh && <span>包要求 DSH {stagedDsh}{incompatibleDsh ? `，当前更新器要求 DSH ${visibleUpdateState.dshCompatibility}。此包与当前 DSH 要求不匹配。` : ''}</span>}
              <span>{staged.sourceVerification === 'github-release-metadata-and-asset-digest'
                ? '在线获取时已比对固定 GitHub Release 与附件 SHA-256。'
                : ['local-cached-release-digest-match-not-reauthenticated', 'previous-github-api-release-digest-match'].includes(staged.sourceVerification)
                  ? '离线 ZIP 通过包内校验，摘要匹配缓存记录，发行来源待核对。'
                  : staged.sourceVerification === 'unsigned-source-claim-only' ? '离线 ZIP 通过包内校验，发行来源待核对。' : '旧记录未提供可确认的发行来源。'}</span>
              <span>{stagedUsage(staged, visibleUpdateState)}</span>
            </div>}
            {active && typeof adapter.getReleasePackageEvidence === 'function' && <ReleasePackageEvidence adapter={adapter} staged={staged} />}
            <div className="release-guides"><details ref={recoveryGuide}>
              <summary>更新受阻与回退指引</summary><ol>{releaseNotes.rollbackSteps.map((item) => <li key={item}>{item}</li>)}</ol>
            </details></div>
            <section className="release-diagnostic" aria-label="本机诊断信息">
              <SupportDiagnostic payload={diagnostic} label="反馈与本机诊断" filename="ai-workbench-diagnostic.json"
                description="先核对预览，再复制或下载。诊断包括版本、客户端平台及已有更新检查记录，保存在本机。反馈时可另附复现步骤、预期和实际结果。" />
            </section>
          </div>
        </details>
      </> : <p>当前运行模式没有更新 Host 接口，无法进行检查或导入。</p>}
    </section>

    {!updateAvailable && <section className="release-diagnostic" aria-label="本机诊断信息">
      <SupportDiagnostic payload={diagnostic} label="反馈与本机诊断" filename="ai-workbench-diagnostic.json"
        description="先核对预览，再复制或下载。诊断保存在本机。反馈时可另附复现步骤、预期和实际结果。" />
    </section>}

    <section className="release-notice" aria-label="当前更新说明">
      <div className="release-notice-top"><div><h3>此版本的更新说明</h3><span className={`release-read-state${isRead ? ' is-read' : ''}`}>{isRead ? '已读' : '未读'}</span></div>
        <button className="button" type="button" aria-expanded={noticeOpen} aria-controls="release-notice-body" onClick={noticeOpen ? markRead : () => setNoticeOpen(true)}>{noticeOpen ? '标记已读并收起' : '查看完整更新说明'}</button>
      </div>
      <div id="release-notice-body" className="release-notice-body" hidden={!noticeOpen}>
        <p className="release-internal-note">此为随包提供的版本说明。版本取自实际插件包，构建时间取自本次客户端构建；更新检查仅连接固定 GitHub Releases 仓库，并且不会自动替换运行中的插件。</p>
        <h4>{releaseNotes.title}</h4>
        <h4>本次变更</h4><ul>{releaseNotes.changes.map((item) => <li key={item}>{item}</li>)}</ul>
        <h4>已知限制</h4><ul>{releaseNotes.limitations.map((item) => <li key={item}>{item}</li>)}</ul>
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
    return '运行版本号与此暂存记录相同。可核对两者的构建清单。';
  }
  if (state.stagedVersionRelation === 'older') return '暂存包低于当前运行版本，仅保留供核对。';
  if (staged.channel !== state.channel) return '暂存包所属渠道与当前选择不同。';
  if (staged.sourceVerification !== 'github-release-metadata-and-asset-digest') return '当前仅保留离线暂存。';
  if (state.stagedVersionRelation !== 'newer' || !staged.receipt?.dshCompatibility || !state.dshCompatibility) {
    return '暂存包的当前安装条件待核对。';
  }
  if (staged.receipt.dshCompatibility !== state.dshCompatibility) return '暂存记录仍可用于核对来源和文件指纹。';
  return staged.receipt.reviewedRecovery ? '可在安全启动时重新检查安装条件。' : '缺少与当前安装匹配的回退演练条件，需维护者核对。';
}

function channelLabel(channel) {
  return channel === 'stable' ? '稳定版' : channel === 'test' ? '测试版' : '渠道待核对';
}
