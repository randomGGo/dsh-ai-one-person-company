import { ArchiveRecoveryWorkspace } from './ArchiveRecoveryWorkspace.jsx';
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './archive-workspace.css';
import { OfflineSemanticSearchPanel } from './OfflineSemanticSearchPanel.jsx';
import { ArchiveMarkdownPreview } from './ArchiveMarkdownPreview.jsx';
import { ArchiveHealthPanel } from './ArchiveHealthPanel.jsx';
import { ArchiveBatchPanel } from './ArchiveBatchPanel.jsx';
import { LocalDocumentLibraryPanel } from './LocalDocumentLibraryPanel.jsx';
import { readWithDeadline } from './workspace-read.mjs';
import { ArchiveReferenceRemoval } from './ArchiveReferenceRemoval.jsx';
import { useArchiveReferenceList } from './use-archive-reference-list.mjs';
import { cardSelectionContexts } from './workspace-navigation.mjs';

const ARCHIVE_PERMISSION_MESSAGE = '系统拒绝访问。请恢复当前账号对该目录或文件的读取权限，再重试。';
const ARCHIVE_LOCATION_PROBLEMS = {
  permission: { label: '目录读取权限不足', message: '系统拒绝访问原档案目录。请恢复当前账号的读取权限，再重新检查档案位置。原绑定和关联保留。' },
  missing: { label: '暂时找不到原目录', message: '找不到原档案目录。请恢复原目录或重新连接原磁盘或挂载位置，再重新检查。原绑定和关联保留。' },
  'identity-changed': { label: '此路径指向不同的文件夹', message: '这个位置现在指向不同的文件夹。请恢复原档案后重新检查。确认档案已迁移时，可在下方重新绑定。' },
  unknown: { label: '暂时无法确认目录', message: '暂时无法确认原档案目录，请重新检查。如果档案已移到新位置，请选择新路径并确认绑定。' },
};

function archiveError(cause) {
  const messages = {
    'archive-location-must-be-absolute': '请输入完整的文件夹绝对路径。',
    'archive-location-not-directory': '所选位置不是可用的文件夹。',
    'archive-location-form-not-allowed': '此路径格式不支持，请选择普通本地文件夹。',
    'archive-location-overlaps-workbench-state-or-served-root': '不能把工作台自身目录选作协作档案。',
    'archive-rebind-requires-explicit-location-selection': '当前已绑定其他档案。请先选择目标目录，再确认切换。',
    'archive-template-initialization-failed': '档案模板未能完整生成，请检查默认文档目录和写入权限后重试。',
    'archive-rebind-requires-moved-archive-intent': '已有卡片引用。请确认这是同一档案移动后的新位置。',
    'archive-switch-requires-explicit-confirmation': '请确认要切换到另一档案目录。',
    'archive-move-missing-linked-paths': cause?.missing?.length
      ? `新位置缺少现有卡片引用：${cause.missing.join('、')}` : '新位置缺少现有卡片引用。请核对是否选了完整档案目录。',
    'archive-folder-unavailable': '此文件夹已移走或暂不可用。请恢复后重试，或返回档案根目录。',
    'archive-filesystem-access-denied': ARCHIVE_PERMISSION_MESSAGE,
    'archive-document-read-denied': '该目录或文件默认不开放正文读取。',
    'archive-entry-preview-denied': '此文件当前不开放预览。',
    'archive-root-location-missing': ARCHIVE_LOCATION_PROBLEMS.missing.message,
    'archive-root-identity-changed': ARCHIVE_LOCATION_PROBLEMS['identity-changed'].message,
    'archive-root-pin-missing': '此位置尚未完成安全确认，请重新绑定并确认档案身份。',
    'archive-binding-changed-before-read': '此引用来自另一份绑定档案，未打开同名文件。',
    'archive-binding-changed-during-preview': '预览期间档案绑定已变化，请核对档案位置。',
    'archive-reference-binding-changed': '档案位置已变化。请刷新档案目录，再选择要关联的文件。',
    'archive-sync-binding-changed': '当前档案已切换。请核对目录后再同步。',
    'archive-batch-recovery-required': '当前档案有未处理完的批次。请先核对并恢复，再切换档案位置。',
    'archive-binding-changed-during-sync': '同步时档案已切换。请核对目录后重试。',
    'archive-connection-preview-required': '请先预览本次接入，再确认同步。',
    'archive-content-search-restricted': '受限档案区域不能搜索正文。',
    'archive-search-options-invalid': '正文搜索范围无效，请重新选择目录后重试。',
    'archive-folder-picker-failed': '目录选择器未能打开，请使用绝对路径输入。',
    'archive-folder-picker-unavailable': '目录选择器暂不可用，请使用绝对路径输入。',
    'archive-workspace-not-bound': '请先绑定协作档案位置。',
  };
  return messages[cause?.message] ?? '操作未完成，请检查档案目录后重试。';
}

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);

function directoryReadFailure(cause, phase, folder) {
  const target = phase === 'location' ? '档案位置' : '档案目录';
  const message = cause?.name === 'TimeoutError' ? `读取${target}超时。可在此处重试。` : `读取${target}失败。${archiveError(cause)}`;
  return { message, folder, accessDenied: cause?.message === 'archive-filesystem-access-denied' };
}

function archivePathKey(root) {
  if (typeof root !== 'string') return '';
  const normalized = /^[a-z]:[\\/]/iu.test(root) ? root.replaceAll('\\', '/') : root;
  return normalized.replace(/\/+/gu, '/').replace(/\/$/u, '');
}

function ArchiveStructureCheck({ adapter, bindingId, disabled }) {
  const request = useRef(null);
  const [result, setResult] = useState(null);
  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [adapter, bindingId]);

  async function check() {
    if (request.current && !request.current.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    setResult({ phase: 'checking' });
    try {
      const report = await readWithDeadline(() => adapter.checkArchiveStructure(bindingId), controller);
      if (!controller.signal.aborted) setResult({ phase: 'checked', report });
    } catch (cause) {
      if (request.current === controller && (!controller.signal.aborted || cause?.name === 'TimeoutError')) {
        const message = cause?.name === 'TimeoutError' ? '检查超时，请重试。' : archiveError(cause);
        setResult({ phase: 'failed', message });
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const report = result?.report;
  return <details className="archive-import-panel" aria-label="档案结构检查">
    <summary><span>档案结构检查</span></summary>
    <div className="archive-settings-body">
      <p className="archive-current-path">核对档案入口和项目所需文件。检查只读取目录和文件名。</p>
      <div className="archive-setting-actions">
        <button className="button" type="button" disabled={disabled || result?.phase === 'checking'} onClick={check}>
          {result?.phase === 'checking' ? '正在检查结构…' : result ? '重新检查结构' : '检查结构'}
        </button>
      </div>
      {result?.phase === 'checking' && <p role="status">正在检查档案入口和项目目录…</p>}
      {result?.phase === 'failed' && <p className="notice notice-error" role="alert">{result.message}</p>}
      {report && <>
        <p role="status">{report.issues.length ? `发现 ${report.issues.length} 处需核对的结构。`
          : report.incomplete ? '已检查的部分未发现结构问题。' : '档案入口和项目结构检查通过。'}</p>
        {report.incomplete && <p className="archive-truncated">部分目录未能检查，结果仅覆盖已检查的部分。</p>}
        {report.issues.length > 0 && <ul className="archive-current-path">
          {report.issues.map(({ path, message }) => <li key={JSON.stringify([path, message])}><code>{path || '档案根目录'}</code> · {message}</li>)}
        </ul>}
      </>}
    </div>
  </details>;
}

export function ArchiveWorkspace({ active = true, adapter, cards = [], onBindingChanged = () => {}, onCardsSynced = async () => {}, canSyncArchiveCards = true, openRequest = null, onOpenRequestHandled = () => {}, onPathDirtyChange, onPassageSaved, archiveReturn, onOpenRecoveredTask }) {
  const [location, setLocation] = useState(null);
  const [overview, setOverview] = useState({ suggestedLocation: null, sections: [] });
  const [pathDraft, setPathDraft] = useState('');
  const [entries, setEntries] = useState([]);
  const [directoryReadPhase, setDirectoryReadPhase] = useState('location');
  const loadingEntries = directoryReadPhase !== null;
  const [slowDirectoryRead, setSlowDirectoryRead] = useState(false);
  const [directoryError, setDirectoryError] = useState(null);
  const directoryErrorId = useId();
  const [folder, setFolder] = useState('');
  const [activeSection, setActiveSection] = useState('');
  const [selected, setSelected] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewIssue, setPreviewIssue] = useState(null);
  const [cardId, setCardId] = useState('');
  const cardContexts = useMemo(() => cardSelectionContexts(cards, { showProject: true }), [cards]);
  const [linkFeedback, setLinkFeedback] = useState(null);
  const [query, setQuery] = useState('');
  const [searchContent, setSearchContent] = useState(false);
  const [searchCurrentFolder, setSearchCurrentFolder] = useState(true);
  const [searchRead, setSearchRead] = useState(null);
  const [error, setError] = useState('');
  const [movedArchive, setMovedArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [bindingMessage, setBindingMessage] = useState('');
  const [bindingCheck, setBindingCheck] = useState(null);
  const [syncMessage, setSyncMessage] = useState('');
  const [syncError, setSyncError] = useState('');
  const [syncRefreshError, setSyncRefreshError] = useState('');
  const [connectionPlan, setConnectionPlan] = useState(null);
  const [connectionPlanError, setConnectionPlanError] = useState('');
  const lastBinding = useRef(null);
  const bindingRef = useRef(null);
  const archiveHeadingRef = useRef(null);
  const archivePathInput = useRef(null);
  const syncProjectsButton = useRef(null);
  const archiveSettingsRef = useRef(null);
  const directoryRetryControl = useRef(null);
  const archiveLocationRecheck = useRef(null);
  const directoryRetryOrigin = useRef(null);
  const searchInputRef = useRef(null);
  const previewHeadingRef = useRef(null);
  const sourcePreviewFocus = useRef(null);
  const searchOrigin = useRef(null);
  const previewOrigin = useRef(null);
  const searchFeedback = useRef(null);
  const previewFeedback = useRef(null);
  const listSequence = useRef(0);
  const overviewSequence = useRef(0);
  const previewSequence = useRef(0);
  const searchSequence = useRef(0);
  const connectionPlanSequence = useRef(0);
  const linkRefreshControl = useRef(null);
  const openRequestKeyRef = useRef(null);
  openRequestKeyRef.current = openRequest?.key ?? null;
  const savedPath = location?.root ?? location?.defaultLocation ?? '';
  const archiveUnavailable = location?.identityValid === false;
  const linkScope = `${location?.bindingId}:${cardId}`;
  const listLinks = useCallback(() => adapter.listCardArchiveLinks(cardId), [adapter, cardId]);
  const links = useArchiveReferenceList(linkScope, listLinks, Boolean(cardId && location?.root && !archiveUnavailable));
  const locationProblem = ARCHIVE_LOCATION_PROBLEMS[location?.accessDenied ? 'permission' : location?.unavailableReason]
    ?? ARCHIVE_LOCATION_PROBLEMS.unknown;
  const needsLocationConfirmation = Boolean(location?.root) && (archiveUnavailable || pathDraft.trim() !== location.root);
  const [semanticDraftDirty, setSemanticDraftDirty] = useState(false);
  const locationPathDirty = Boolean(location) && pathDraft.trim() !== savedPath;
  const [importLibraryOpened, setImportLibraryOpened] = useState(false);
  const [importDraftDirty, setImportDraftDirty] = useState(false);
  const pathDirty = locationPathDirty || Boolean(bindingCheck) || semanticDraftDirty || importDraftDirty;
  const publishBinding = (found) => {
    const id = found.bindingId ?? null;
    const unavailable = Boolean(found.root && (found.identityValid === false || found.accessDenied === true));
    const root = found.root ?? null;
    if (lastBinding.current?.id === id && lastBinding.current?.unavailable === unavailable && lastBinding.current?.root === root) return;
    connectionPlanSequence.current += 1;
    setConnectionPlan(null);
    setConnectionPlanError('');
    lastBinding.current = { id, unavailable, root };
    onBindingChanged(id, unavailable, root);
  };

  useLayoutEffect(() => { onPathDirtyChange?.(pathDirty); }, [onPathDirtyChange, pathDirty]);
  useEffect(() => () => onPathDirtyChange?.(false), [onPathDirtyChange]);
  useEffect(() => {
    setSlowDirectoryRead(false);
    if (directoryReadPhase === null) return;
    const timer = setTimeout(() => setSlowDirectoryRead(true), 5000);
    return () => clearTimeout(timer);
  }, [directoryReadPhase]);
  useEffect(() => {
    const origin = directoryRetryOrigin.current;
    if (!origin || loadingEntries) return;
    directoryRetryOrigin.current = null;
    if (document.activeElement === origin || document.activeElement === document.body) {
      (directoryRetryControl.current ?? archiveLocationRecheck.current ?? (origin.isConnected ? origin : null) ?? previewHeadingRef.current ?? archiveHeadingRef.current)?.focus();
    }
  }, [loadingEntries, directoryError]);
  useEffect(() => {
    const target = sourcePreviewFocus.current;
    if (!target || !selected) return;
    sourcePreviewFocus.current = null;
    if (selected === target.entry && (document.activeElement === document.body || document.activeElement === target.origin)) {
      previewHeadingRef.current?.focus();
    }
  }, [selected]);
  useEffect(() => {
    if (searchRead?.status === 'failed' && searchOrigin.current === document.activeElement) {
      searchFeedback.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [searchRead]);
  useEffect(() => {
    if (previewIssue && previewOrigin.current === document.activeElement) {
      previewFeedback.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [previewIssue]);

  const loadFolder = async (nextFolder = '', nextSection = '') => {
    const sequence = ++listSequence.current;
    ++previewSequence.current;
    ++searchSequence.current;
    const bindingId = bindingRef.current;
    setFolder(nextFolder);
    setActiveSection(nextSection);
    setSelected(null);
    setPreview(null);
    setPreviewIssue(null);
    setEntries([]);
    setSearchRead(null);
    setError('');
    setDirectoryError(null);
    setDirectoryReadPhase('entries');
    try {
      const result = await readWithDeadline(() => adapter.listArchiveEntries(nextFolder, bindingId ?? undefined));
      if (sequence !== listSequence.current || bindingId !== bindingRef.current) return;
      setEntries(result);
    } catch (cause) {
      if (sequence === listSequence.current && bindingId === bindingRef.current) {
        setDirectoryError(directoryReadFailure(cause, 'entries', nextFolder));
      }
    } finally {
      if (sequence === listSequence.current && bindingId === bindingRef.current) setDirectoryReadPhase(null);
    }
  };

  const refresh = async ({ nextFolder = '', nextSection = '', observeLocation } = {}) => {
    const sequence = ++listSequence.current;
    const overviewRequest = ++overviewSequence.current;
    const previousBindingId = bindingRef.current;
    ++previewSequence.current;
    ++searchSequence.current;
    setSelected(null);
    setPreview(null);
    setEntries([]);
    setSearchRead(null);
    setError('');
    setDirectoryError(null);
    let phase = 'location';
    setDirectoryReadPhase(phase);
    try {
      const found = await readWithDeadline(() => adapter.getArchiveLocation());
      if (sequence !== listSequence.current) return;
      observeLocation?.(found);
      const bindingId = found.bindingId ?? null;
      publishBinding(found);
      bindingRef.current = bindingId;
      setLocation(found);
      setPathDraft((current) => !location || current.trim() === savedPath ? found.root ?? found.defaultLocation ?? '' : current);
      setSelected(null);
      setPreview(null);
      setSearchRead(null);
      if (found.identityValid === false || bindingId !== previousBindingId) {
        nextFolder = '';
        nextSection = '';
        setOverview({ suggestedLocation: null, sections: [] });
      }
      setFolder(nextFolder);
      setActiveSection(nextSection);
      if (found.identityValid === false) {
        return false;
      }
      phase = 'entries';
      setDirectoryReadPhase(phase);
      const overviewRead = readWithDeadline(() => adapter.getArchiveOverview()).then((nextOverview) => {
        // Opening a source replaces the directory request but still uses this archive overview.
        if (overviewRequest === overviewSequence.current && bindingId === bindingRef.current) setOverview(nextOverview);
        return nextOverview;
      });
      const [nextOverview, nextEntries] = await Promise.all([
        overviewRead,
        found.root ? readWithDeadline(() => adapter.listArchiveEntries(nextFolder, bindingId ?? undefined)) : [],
      ]);
      if (sequence !== listSequence.current || bindingId !== bindingRef.current) return;
      setEntries(nextEntries);
      return Boolean(found.root && !nextOverview.unavailableSections?.length);
    } catch (cause) {
      if (sequence === listSequence.current) setDirectoryError(directoryReadFailure(cause, phase, nextFolder));
      return false;
    } finally {
      if (sequence === listSequence.current) setDirectoryReadPhase(null);
    }
  };

  useEffect(() => {
    void refresh();
    return () => { listSequence.current += 1; overviewSequence.current += 1; searchSequence.current += 1; previewSequence.current += 1; };
  }, [adapter]);
  useEffect(() => {
    if (!active || !openRequest?.openSettings) return;
    const heading = archiveHeadingRef.current;
    const canMoveFocus = document.activeElement === document.body || document.activeElement === heading;
    if (!location) {
      if (canMoveFocus) (directoryRetryControl.current ?? heading)?.focus();
      return;
    }
    if (openRequest.openSettings === 'sync' || openRequest.openSettings === 'browse') {
      if (loadingEntries && openRequest.openSettings === 'sync') {
        if (canMoveFocus) heading?.focus();
        return;
      }
      const syncControl = openRequest.openSettings === 'sync' ? syncProjectsButton.current : null;
      if (canMoveFocus) (syncControl && !syncControl.disabled ? syncControl
        : directoryRetryControl.current ?? archiveLocationRecheck.current ?? heading)?.focus();
    } else {
      const settings = archiveSettingsRef.current;
      if (settings) {
        settings.open = true;
        if (canMoveFocus) (openRequest.openSettings === 'location' ? archivePathInput.current
          : settings.querySelector(':scope > summary'))?.focus();
      }
    }
    onOpenRequestHandled(openRequest.key);
  }, [active, openRequest?.key, location, directoryError, loadingEntries]);
  useEffect(() => {
    if (!openRequest || openRequest.openSettings || !location) return;
    if (!openRequest.relativePath) return;
    if (!location.root) {
      setError('请先绑定包含该来源的协作档案。');
      onOpenRequestHandled(openRequest.key);
      return;
    }
    void openSource(openRequest);
  }, [openRequest?.key, location?.bindingId]);

  const syncCards = async (bindingId, alreadyBusy = false, planDigest = undefined) => {
    if (typeof adapter.syncArchiveCards !== 'function' || (!alreadyBusy && busy)) return;
    if (!canSyncArchiveCards) { setSyncMessage('请先保存或放弃工作台草稿，再同步到总览。'); return; }
    if (!alreadyBusy) setBusy(true);
    setSyncMessage('');
    setSyncError('');
    setSyncRefreshError('');
    try {
      const result = await adapter.syncArchiveCards(bindingId, ...(planDigest ? [planDigest] : []));
      const collisions = result.ambiguousProjectNames ?? [];
      setSyncMessage(`已同步到总览。新增 ${result.created ?? 0} 张卡片，关联 ${result.matched ?? 0} 张。`
        + (result.skipped ? `有 ${result.skipped} 项未同步。` : '')
        + (collisions.length ? `请核对同名项目「${collisions.slice(0, 3).join('」「')}」${collisions.length > 3 ? `等 ${collisions.length} 项` : ''}。` : ''));
      try { await onCardsSynced(); }
      catch { setSyncRefreshError('卡片已同步，请刷新总览查看。'); }
      return true;
    } catch (cause) {
      if (cause?.message === 'archive-connection-plan-changed') {
        setSyncError('');
        setConnectionPlan(null);
        setConnectionPlanError('档案结构或来源已变化，请重新预览后再确认接入。');
      } else setSyncError(archiveError(cause));
      return false;
    } finally {
      if (!alreadyBusy) setBusy(false);
    }
  };

  const previewArchiveConnection = async () => {
    if (busy || loadingEntries || !location?.bindingId || typeof adapter.previewArchiveConnection !== 'function') return;
    if (!canSyncArchiveCards) { setConnectionPlanError('请先保存或放弃工作台草稿，再预览接入。'); return; }
    const sequence = ++connectionPlanSequence.current;
    const bindingId = location.bindingId;
    setBusy(true);
    setSyncMessage('');
    setSyncError('');
    setConnectionPlanError('');
    setConnectionPlan(null);
    try {
      const plan = await readWithDeadline(() => adapter.previewArchiveConnection(bindingId));
      if (sequence !== connectionPlanSequence.current || bindingRef.current !== bindingId) return;
      if (!plan || typeof plan.digest !== 'string' || !Array.isArray(plan.projects)
        || !Array.isArray(plan.sections) || !Array.isArray(plan.issues)) throw new Error('archive-connection-preview-incomplete');
      setConnectionPlan({ ...plan, bindingId });
    } catch (cause) {
      if (sequence === connectionPlanSequence.current && bindingRef.current === bindingId) {
        setConnectionPlanError(cause?.name === 'TimeoutError' ? '接入预览超时，请重试。' : archiveError(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmArchiveConnection = async () => {
    if (busy || !connectionPlan || !canSyncArchiveCards || connectionPlan.bindingId !== bindingRef.current) return;
    const plan = connectionPlan;
    const sequence = connectionPlanSequence.current;
    setBusy(true);
    setConnectionPlanError('');
    setSyncMessage('');
    setSyncError('');
    try {
      const synced = await syncCards(plan.bindingId, true, plan.digest);
      if (synced && sequence === connectionPlanSequence.current && bindingRef.current === plan.bindingId) setConnectionPlan(null);
    } finally {
      setBusy(false);
    }
  };

  const rereadArchive = async (event) => {
    if (busy || loadingEntries || readNotice) return;
    directoryRetryOrigin.current = event.currentTarget;
    setBindingMessage('');
    setSyncMessage('');
    setSyncError('');
    setSyncRefreshError('');
    if (await refresh({ nextFolder: folder, nextSection: activeSection })) setBindingMessage('当前目录已刷新。');
  };

  const matchArchiveCards = async () => {
    if (busy || loadingEntries) return;
    if (!canSyncArchiveCards) { setSyncMessage('请先保存或放弃工作台草稿，再同步到总览。'); return; }
    if (typeof adapter.previewArchiveConnection === 'function') {
      await previewArchiveConnection();
      return;
    }
    setBusy(true);
    setBindingMessage('');
    setSyncMessage('');
    try {
      if (await refresh()) await syncCards(location.bindingId, true);
    } finally { setBusy(false); }
  };

  const recheckArchiveLocation = async (event) => {
    directoryRetryOrigin.current = event.currentTarget;
    setBindingMessage('');
    if (await refresh()) setBindingMessage('档案已恢复读取。');
  };

  const verifyBinding = async (attempt, autoSync = false) => {
    let observed;
    const readable = await refresh({ observeLocation: current => { observed = current; } });
    if (!observed?.root || !observed.bindingId || archivePathKey(observed.root) !== archivePathKey(attempt.root)
      || (attempt.bindingId && observed.bindingId !== attempt.bindingId)) {
      setBindingCheck({ ...attempt, observed: Boolean(observed) });
      return;
    }
    setBindingCheck(null);
    setMovedArchive(false);
    setPathDraft(observed.root);
    setBindingMessage(readable ? attempt.message ?? '已核对，当前使用的是所选档案。'
      : '已核对所选档案的绑定。目录暂时无法完整读取。');
    if (readable && autoSync && canSyncArchiveCards && typeof adapter.previewArchiveConnection !== 'function') await syncCards(observed.bindingId, true);
    else if (readable && !canSyncArchiveCards) setSyncMessage('保存或放弃工作台草稿后，可以同步到总览。');
  };

  const checkBindingAgain = async () => {
    if (busy || !bindingCheck) return;
    setBusy(true);
    try { await verifyBinding(bindingCheck); }
    finally { setBusy(false); }
  };

  const changeArchiveLocation = async (root, write, describeSaved) => {
    if (busy || bindingCheck || !root) return;
    setPathDraft(root);
    ++previewSequence.current;
    ++searchSequence.current;
    ++listSequence.current;
    setSelected(null);
    setPreview(null);
    setSearchRead(null);
    setEntries([]);
    setBusy(true);
    setError('');
    setBindingMessage('');
    setSyncMessage('');
    setSyncError('');
    setSyncRefreshError('');
    try {
      const result = await readWithDeadline(write);
      await verifyBinding({ root: result?.root ?? root, bindingId: result?.bindingId, message: describeSaved(result) }, true);
    } catch (cause) {
      if (cause?.message?.startsWith('archive-')) {
        await refresh();
        setError(archiveError(cause));
      } else await verifyBinding({ root });
    }
    finally { setBusy(false); }
  };

  const bind = (moved = false, requestedPath = pathDraft) => {
    const root = requestedPath.trim();
    return changeArchiveLocation(root, () => adapter.bindArchiveLocation(root,
      { movedArchive: moved, switchArchive: moved && !location?.linkedPathCount }), () => '档案位置已绑定。');
  };

  const createDefault = () => changeArchiveLocation(location.defaultLocation, () => adapter.createArchiveLocation(), result =>
    result?.created === true ? '档案模板已创建并绑定。请打开「入口 → 00-开始这里.md」，查看新会话接续指令。'
      : result?.created === false ? '已绑定默认位置的现有档案，原文件保持不变。' : '默认档案位置已绑定。');

  const selectEntry = async (entry, passage = null, expectedBindingId = null) => {
    if (entry.type === 'directory') { await loadFolder(entry.relativePath); return; }
    const sequence = ++previewSequence.current;
    const bindingId = bindingRef.current;
    const previewBindingId = expectedBindingId ?? bindingId;
    previewOrigin.current = document.activeElement;
    setSelected(entry);
    setPreview(null);
    setPreviewIssue(null);
    if (!entry.readAllowed || !['markdown', 'text', 'image'].includes(entry.type)) return;
    try {
      const result = await readWithDeadline(() => previewBindingId
        ? adapter.previewArchiveEntry(entry.relativePath, previewBindingId)
        : adapter.previewArchiveEntry(entry.relativePath));
      if (sequence !== previewSequence.current || bindingId !== bindingRef.current) return;
      if (result?.relativePath !== entry.relativePath || typeof result.type !== 'string') throw new Error('archive-preview-incomplete');
      setPreview(passage ? { ...result, passage } : result);
    } catch (cause) {
      if (sequence !== previewSequence.current || bindingId !== bindingRef.current) return;
      const message = cause?.name === 'TimeoutError' ? '读取预览超时。' : `无法读取预览。${archiveError(cause)}`;
      const canRetry = !['archive-document-read-denied', 'archive-entry-preview-denied', 'archive-root-identity-changed',
        'archive-binding-changed-before-read', 'archive-binding-changed-during-preview'].includes(cause?.message);
      setPreviewIssue({ message, canRetry, passage, expectedBindingId: previewBindingId });
    }
  };

  const openSource = async (request, retryBindingId) => {
    if (!request?.relativePath || !location?.root) return;
    const sequence = ++listSequence.current;
    ++previewSequence.current;
    ++searchSequence.current;
    const bindingId = bindingRef.current;
    const expectedBindingId = request.expectedBindingId ?? request.passage?.bindingId ?? null;
    const parts = request.relativePath.split('/').filter(Boolean);
    const leaf = parts.pop();
    const parent = parts.join('/');
    setSearchRead(null);
    setSelected(null);
    setPreview(null);
    setEntries([]);
    setFolder(parent);
    setActiveSection('');
    setError('');
    setDirectoryError(null);
    if ((expectedBindingId && expectedBindingId !== bindingId) || (retryBindingId !== undefined && retryBindingId !== bindingId)) {
      setError('此来源属于此前绑定的档案，请核对档案位置。');
      setDirectoryReadPhase(null);
      onOpenRequestHandled(request.key);
      return;
    }
    const requestIsCurrent = () => sequence === listSequence.current && bindingId === bindingRef.current && openRequestKeyRef.current === request.key;
    const showLocationProblem = (current) => {
      const problem = ARCHIVE_LOCATION_PROBLEMS[current.accessDenied ? 'permission' : current.unavailableReason]
        ?? ARCHIVE_LOCATION_PROBLEMS.unknown;
      setDirectoryError({ message: problem.message, accessDenied: current.accessDenied,
        folder: parent, sourceRequest: request, sourceBindingId: bindingId });
      onOpenRequestHandled(request.key);
    };
    if (retryBindingId === undefined && archiveUnavailable) {
      showLocationProblem(location);
      setDirectoryReadPhase(null);
      return;
    }
    let phase = retryBindingId === undefined ? 'entries' : 'location';
    setDirectoryReadPhase(phase);
    try {
      if (phase === 'location') {
        const current = await readWithDeadline(() => adapter.getArchiveLocation());
        if (!requestIsCurrent()) return;
        if (!current.root || current.bindingId !== retryBindingId) {
          setError('此来源属于此前绑定的档案。请核对档案位置，再从原入口打开。');
          onOpenRequestHandled(request.key);
          return;
        }
        setLocation(current);
        publishBinding(current);
        if (current.identityValid === false) {
          showLocationProblem(current);
          return;
        }
        if (archiveUnavailable) {
          const overviewRequest = ++overviewSequence.current;
          void readWithDeadline(() => adapter.getArchiveOverview()).then((nextOverview) => {
            if (overviewRequest === overviewSequence.current && bindingId === bindingRef.current) setOverview(nextOverview);
          }, () => {});
        }
        phase = 'entries';
        setDirectoryReadPhase(phase);
      }
      const result = await readWithDeadline(() => adapter.listArchiveEntries(parent, expectedBindingId ?? bindingId ?? undefined));
      if (!requestIsCurrent()) return;
      setEntries(result);
      setDirectoryReadPhase(null);
      const entry = result.find((item) => item.relativePath === request.relativePath || !expectedBindingId && item.name === leaf);
      if (!entry) {
        setError('此来源已不在当前绑定档案中，可能位置已经变化。');
        onOpenRequestHandled(request.key);
        return;
      }
      const isLinkedFile = request.sourceKind === 'linked-file';
      const isMatchedDirectory = request.sourceKind === 'matched-source' && entry.type === 'directory';
      const canOpenSource = isLinkedFile ? entry.linkAllowed : isMatchedDirectory || entry.type === 'markdown' && entry.readAllowed;
      if (expectedBindingId && !canOpenSource) {
        setError(isLinkedFile ? '此文件已无法作为整份文件引用打开，请核对档案。'
          : request.sourceKind === 'matched-source' ? '此档案来源已不可打开，请核对目录和文件。'
            : '引用目标已无法作为 Markdown 原文预览，请核对档案。');
        onOpenRequestHandled(request.key);
        return;
      }
      if (entry.type === 'directory') await loadFolder(entry.relativePath);
      else {
        sourcePreviewFocus.current = { entry, origin: document.activeElement };
        await selectEntry(entry, request.passage, expectedBindingId);
      }
      if (openRequestKeyRef.current === request.key) onOpenRequestHandled(request.key);
    } catch (cause) {
      if (requestIsCurrent()) {
        setDirectoryError({ ...directoryReadFailure(cause, phase, parent), sourceRequest: request, sourceBindingId: bindingId });
        onOpenRequestHandled(request.key);
      }
    } finally {
      if (sequence === listSequence.current && bindingId === bindingRef.current) setDirectoryReadPhase(null);
    }
  };

  const runSearch = async (request) => {
    const sequence = ++searchSequence.current;
    ++previewSequence.current;
    const bindingId = bindingRef.current;
    searchOrigin.current = document.activeElement;
    setError('');
    setSelected(null);
    setPreview(null);
    setSearchRead({ status: 'loading', request });
    try {
      const result = await readWithDeadline(() => request.options
        ? adapter.searchArchiveEntries(request.text, request.options)
        : adapter.searchArchiveEntries(request.text));
      if (sequence !== searchSequence.current || bindingId !== bindingRef.current) return;
      if (!Array.isArray(result?.entries)) throw new Error('archive-search-incomplete');
      setSearchRead({ status: 'loaded', request, result });
    } catch (cause) {
      if (sequence !== searchSequence.current || bindingId !== bindingRef.current) return;
      const message = cause?.name === 'TimeoutError' ? '档案搜索超时。可重试，或缩小搜索范围。' : `档案搜索失败。${archiveError(cause)}`;
      setSearchRead({ status: 'failed', request, message });
    }
  };

  const search = (event) => {
    event.preventDefault();
    const text = query.trim();
    if (!text || busy) return;
    const options = searchContent ? { searchContent: true, relativePath: searchCurrentFolder ? folder : '' } : null;
    void runSearch({ text, options });
  };

  const changeSearchMode = (update) => {
    ++searchSequence.current;
    ++previewSequence.current;
    setSearchRead(null);
    setSelected(null);
    setPreview(null);
    setPreviewIssue(null);
    setError('');
    update();
  };

  const clearSearch = () => {
    ++searchSequence.current;
    ++previewSequence.current;
    setQuery('');
    setSearchRead(null);
    setSelected(null);
    setPreview(null);
    searchInputRef.current?.focus();
  };

  const link = async () => {
    if (!cardId || !selected?.linkAllowed || busy || links.phase !== 'loaded') return;
    setBusy(true);
    setError('');
    setLinkFeedback(null);
    try {
      links.replace(await adapter.saveCardArchiveLink(cardId, selected.relativePath, location.bindingId));
      setLinkFeedback({ scope: linkScope, message: '已关联所选条目。' });
    }
    catch (cause) {
      const message = archiveError(cause);
      setLinkFeedback({ scope: linkScope, error: true, message: cause?.message === 'archive-reference-binding-changed'
        ? message : `尚未确认关联结果。请刷新引用后核对。 ${message}` });
    }
    finally { setBusy(false); }
  };

  const removeLink = async (relativePath) => {
    if (!cardId || busy || links.phase !== 'loaded') return false;
    setBusy(true);
    setError('');
    setLinkFeedback(null);
    try {
      links.replace(await readWithDeadline(() => adapter.removeCardArchiveLink(cardId, relativePath, location.bindingId)));
      setLinkFeedback({ scope: linkScope, message: '已移除资料引用。' });
      return true;
    } catch { return false; }
    finally { setBusy(false); }
  };

  const crumbs = folder ? folder.split('/').filter(Boolean) : [];
  const searchResult = searchRead?.status === 'loaded' ? searchRead.result : null;
  const visibleEntries = searchRead ? searchResult?.entries ?? [] : entries;
  const currentCardLinks = links.items ?? [];
  const unavailableSections = overview.unavailableSections ?? [];
  const accessDenied = location?.accessDenied || directoryError?.accessDenied || unavailableSections.length > 0;
  const readNotice = directoryError?.message ?? (!loadingEntries && unavailableSections.length > 0
    ? `无法读取部分快捷视图（${unavailableSections.join('、')}）。${ARCHIVE_PERMISSION_MESSAGE}` : '');
  const bindingStatus = accessDenied ? '已绑定 · 读取受限'
    : archiveUnavailable ? '档案暂不可用' : loadingEntries ? '正在读取' : readNotice ? '档案读取失败' : '已绑定档案';
  const returnToSource = archiveReturn && <button className="button" type="button" disabled={busy}
    onClick={archiveReturn.onClick}>{archiveReturn.label}</button>;

  return <section className="archive-workspace wb-ui-surface" aria-label="协作档案">
    <header className="archive-heading"><div><h2 ref={archiveHeadingRef} tabIndex={-1}>协作档案</h2><p>从本机档案查找资料、预览内容或关联业务卡片。</p></div>
      <div className="archive-heading-actions">
        {!selected && returnToSource}
        {location?.root && <span className={`archive-binding-status${archiveUnavailable || readNotice ? ' is-invalid' : ''}`}>{bindingStatus}</span>}
        {location?.root && !archiveUnavailable && <>
          <button className="button button-primary" type="button" aria-disabled={busy || loadingEntries || Boolean(readNotice)} onClick={rereadArchive}>刷新档案</button>
          {typeof adapter.syncArchiveCards === 'function' && <button ref={syncProjectsButton} className="button" type="button"
            disabled={busy || loadingEntries || accessDenied || Boolean(readNotice) || pathDirty || !canSyncArchiveCards}
            onClick={() => void matchArchiveCards()}>{typeof adapter.previewArchiveConnection === 'function' ? '预览接入' : '同步到总览'}</button>}
        </>}
      </div>
    </header>
    {bindingMessage && <p className="notice notice-success" role="status">{bindingMessage}</p>}
    {bindingCheck && <div className="notice">
      <p role="status">{bindingCheck.observed ? '当前绑定与本次选择不一致。可核对绑定，或恢复原位置。'
        : '暂时无法确认绑定结果。所选目录已保留。'}</p>
      <button className="button" type="button" disabled={busy || loadingEntries} onClick={checkBindingAgain}>核对绑定结果</button>
    </div>}
    {syncMessage && <p className="notice notice-success" role="status">{syncMessage}</p>}
    {syncError && <p className="notice notice-error" role="alert">无法同步卡片。{syncError}</p>}
    {syncRefreshError && <p className="notice notice-error" role="alert">{syncRefreshError}</p>}
    {connectionPlanError && <p className="notice notice-error" role="alert">{connectionPlanError}</p>}
    {connectionPlan && <section className="archive-import-panel" aria-label="档案接入预览">
      <h3>接入预览</h3>
      <p role="status">将登记 {connectionPlan.sections.length + (connectionPlan.archiveCard ? 1 : 0)} 张共用档案卡片、识别 {connectionPlan.projects.length} 张项目卡片。接入前可核对每张卡片的说明和来源。</p>
      {connectionPlan.archiveCard && <article>
        <b>{connectionPlan.archiveCard.title}</b><p>{connectionPlan.archiveCard.description}</p>
        <p>说明来源：{connectionPlan.archiveCard.descriptionSource}</p>
        <ul className="archive-current-path">{connectionPlan.archiveCard.sources.map((source) =>
          <li key={source.relativePath}>{source.label} <code>{source.relativePath}</code></li>)}</ul>
      </article>}
      {connectionPlan.sections.length > 0 && <ul className="archive-current-path">
        {connectionPlan.sections.map((section) => <li key={section.relativePath}><b>{section.label}</b> <code>{section.relativePath}</code>
          <p>{section.description}</p><p>说明来源：{section.descriptionSource}</p></li>)}
      </ul>}
      {connectionPlan.projects.length > 0 && <details>
        <summary>查看项目及来源角色</summary>
        <ul className="archive-current-path">
          {connectionPlan.projects.map((project) => <li key={project.name}>
            <b>{project.name}</b>{project.blocked && <span> · 有来源冲突，暂不接入</span>}
            <p>{project.description}</p><p>说明来源：{project.descriptionSource ?? '系统默认说明'}</p>
            <ul>{project.sources.map((source) => <li key={source.relativePath}>{source.label} <code>{source.relativePath}</code></li>)}</ul>
          </li>)}
        </ul>
      </details>}
      {connectionPlan.issues.length > 0 && <div className="notice">
        <p>有 {connectionPlan.issues.length} 处需要核对。</p>
        <ul className="archive-current-path">{connectionPlan.issues.map((issue) =>
          <li key={JSON.stringify([issue.path, issue.code, issue.message])}><code>{issue.path || '档案根目录'}</code> · {issue.message}</li>)}</ul>
      </div>}
      <div className="archive-setting-actions">
        <button className="button button-primary" type="button" disabled={!active || busy || loadingEntries || accessDenied
          || Boolean(readNotice) || pathDirty || !canSyncArchiveCards
          || (connectionPlan.sections.length === 0 && !connectionPlan.projects.some((project) => !project.blocked))}
          onClick={() => void confirmArchiveConnection()}>确认接入</button>
        <button className="button" type="button" disabled={busy} onClick={() => {
          connectionPlanSequence.current += 1;
          setConnectionPlan(null);
          setConnectionPlanError('');
        }}>取消</button>
      </div>
    </section>}
    {loadingEntries && <p className="archive-loading" role="status">{directoryReadPhase === 'location' ? '正在检查档案位置…' : '正在读取目录…'}{slowDirectoryRead && ' 本机读取耗时较长，可先处理其他事项。'}</p>}
    {readNotice && (!bindingCheck || bindingCheck.observed) && <div className="notice notice-error">
      <p id={directoryErrorId} role="alert">{readNotice}</p>
      <button ref={directoryRetryControl} className="button" type="button" aria-describedby={directoryErrorId} disabled={busy || loadingEntries}
        onClick={(event) => {
          directoryRetryOrigin.current = event.currentTarget;
          if (directoryError?.sourceRequest) {
            void openSource({ ...directoryError.sourceRequest, key: openRequestKeyRef.current }, directoryError.sourceBindingId);
          } else void refresh({ nextFolder: directoryError?.folder ?? folder, nextSection: activeSection });
        }}>{directoryError?.sourceRequest ? '重新打开原文' : '重新读取档案'}</button>
    </div>}
    {archiveUnavailable && !directoryError && <div className="notice notice-error">
      <p id={`${directoryErrorId}-binding`} role="alert">{locationProblem.message}</p>
      <button ref={archiveLocationRecheck} className="button" type="button" aria-describedby={`${directoryErrorId}-binding`} disabled={busy || loadingEntries} onClick={recheckArchiveLocation}>重新检查档案位置</button>
    </div>}
    {location?.root && location.identityValid !== false && <div className="archive-explorer">
      <nav className="archive-sidebar" aria-label="档案快捷视图和目录">
        <div className="archive-sidebar-section"><h3>快捷视图</h3>
          <button type="button" disabled={busy} className={!activeSection && !folder && !searchRead ? 'is-active' : ''} onClick={() => void loadFolder('')}>完整目录</button>
          {overview.sections.map((section) => <button key={section.id} type="button" disabled={busy} className={activeSection === section.id ? 'is-active' : ''} onClick={() => void loadFolder(section.relativePath, section.id)}>{section.label}</button>)}
        </div>
        <div className="archive-sidebar-section archive-tree"><h3>当前位置</h3>
          {!loadingEntries && entries.filter((entry) => entry.type === 'directory').map((entry) => <button key={entry.relativePath} type="button" disabled={busy} onClick={() => void loadFolder(entry.relativePath)}>{entry.name}/</button>)}
          {!loadingEntries && !directoryError && !entries.some((entry) => entry.type === 'directory') && <small>此处没有子目录</small>}
        </div>
      </nav>

      <section className="archive-center" aria-label="档案条目">
        <form className="archive-search" onSubmit={search}>
          <label>{searchContent ? '搜索正文' : '搜索名称或路径'}<input ref={searchInputRef} type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={searchContent ? '输入 Markdown 或文本中的词语' : '搜索整个档案'} /></label>
          <button className="button" type="submit" disabled={busy || !query.trim()}>搜索</button>
          {searchRead && <button className="text-link" type="button" onClick={clearSearch}>返回目录</button>}
          <div className="archive-search-options">
            <label><input type="checkbox" checked={searchContent} onChange={(event) => changeSearchMode(() => setSearchContent(event.target.checked))} />搜索 Markdown/纯文本正文</label>
            {searchContent && <label><input type="checkbox" checked={searchCurrentFolder} onChange={(event) => changeSearchMode(() => setSearchCurrentFolder(event.target.checked))} />仅当前目录及其子目录</label>}
            {searchContent && <small>{searchCurrentFolder ? `搜索范围：${folder || '档案根目录'}及其子目录` : '搜索范围：整个档案'}；仅点击“搜索”时读取内容。</small>}
          </div>
        </form>
        <div className="archive-breadcrumbs" aria-label="当前位置">
          <button type="button" disabled={busy} onClick={() => void loadFolder('')}>档案根目录</button>
          {crumbs.map((crumb, index) => {
            const path = crumbs.slice(0, index + 1).join('/');
            return <React.Fragment key={path}><span>/</span><button type="button" disabled={busy} onClick={() => void loadFolder(path)}>{crumb}</button></React.Fragment>;
          })}
          {searchRead && <b>搜索结果</b>}
        </div>
        <p className="archive-search-status" role="status">{searchRead?.status === 'loading' ? '正在搜索档案…'
          : searchResult?.entries.length ? `显示 ${searchResult.entries.length} 条匹配`
            : searchResult ? '没有匹配项。可修改关键词，或返回目录。' : null}</p>
        {searchRead?.status === 'failed' && <div ref={searchFeedback} className="notice notice-error archive-search-error">
          <p role="alert">{searchRead.message}</p>
          <button className="button" type="button" disabled={busy} onClick={() => {
            searchInputRef.current?.focus();
            setQuery(searchRead.request.text);
            void runSearch(searchRead.request);
          }}>重试搜索</button>
        </div>}
        {searchResult?.truncated === true && <p className="archive-truncated">结果未完整显示，请缩小搜索范围。</p>}
        {searchResult?.skippedOversize === true && <p className="archive-truncated">部分文件超过单文件读取上限，已跳过这些文件；其他可读文件仍已搜索。</p>}
        {searchResult?.skippedUnreadable === true && <p className="archive-truncated">部分文件不是有效纯文本或编码无法读取，已跳过这些文件。</p>}
        <ul className="archive-entry-list">
          {visibleEntries.map((entry) => <li key={entry.relativePath}>
            <button type="button" disabled={busy} aria-current={selected?.relativePath === entry.relativePath ? 'true' : undefined}
              className={`archive-entry${selected?.relativePath === entry.relativePath ? ' is-selected' : ''}`} onClick={() => void selectEntry(entry)}>
              <span className="archive-entry-icon" aria-hidden="true">{entry.type === 'directory' ? '▰' : entry.type === 'markdown' ? '¶' : entry.type === 'image' ? '▧' : entry.type === 'text' ? '≡' : '▪'}</span>
              <span className="archive-entry-copy"><b>{entry.name}</b><small>{entry.relativePath}</small>{entry.matchLine && <small className="archive-match-snippet">第 {entry.matchLine} 行 · {entry.snippet}</small>}</span>
              <span className={`archive-type-badge${entry.restricted ? ' is-restricted' : ''}`}>{entry.restricted ? '仅登记' : typeLabel(entry)}</span>
            </button>
          </li>)}
          {!searchRead && !visibleEntries.length && !loadingEntries && !directoryError && <li className="archive-empty">此处没有可显示的条目。</li>}
        </ul>
      </section>

      <aside className="archive-inspector" aria-label="档案预览与卡片关联">
        {selected ? <>
          <div className="archive-inspector-heading">
            <span className="eyebrow">{typeLabel(selected)}</span>
            {returnToSource ? <div className="archive-source-title">
              <h3 ref={previewHeadingRef} tabIndex={-1}>{selected.name}</h3>{returnToSource}
            </div> : <h3 ref={previewHeadingRef} tabIndex={-1}>{selected.name}</h3>}
            <code>{selected.relativePath}</code>
          </div>
          {selected.size != null && <small className="archive-file-size">{formatSize(selected.size)}</small>}
          {selected.restricted
            ? <p className="archive-restricted-note">此位置属于受限区域，仅登记名称与位置；不能读取正文或关联业务卡片。</p>
            : !selected.readAllowed && <p className="archive-meta-only">此文件类型不支持预览；仅显示名称、位置和文件属性。</p>}
          {previewIssue && <div ref={previewFeedback} className="notice notice-error">
            <p role="alert">{previewIssue.message}</p>
            {previewIssue.canRetry && <button className="button" type="button" disabled={busy} onClick={() => {
              previewHeadingRef.current?.focus();
              void selectEntry(selected, previewIssue.passage, previewIssue.expectedBindingId);
            }}>重新读取预览</button>}
          </div>}
          {!preview && !previewIssue && selected.readAllowed && ['markdown', 'text', 'image'].includes(selected.type) && <p className="archive-meta-only" role="status">正在读取内容…</p>}
        </> : <p className="archive-inspector-empty">选择一个条目查看其正文或属性。</p>}
        {selected && <>
          {preview?.type === 'markdown'
            ? <ArchiveMarkdownPreview key={`${preview.relativePath}:${preview.passage?.id ?? ''}`} adapter={adapter} preview={preview} bindingId={location?.bindingId} cardId={cardId} busy={busy} onSaved={onPassageSaved} />
            : preview?.type === 'text' ? <div className="archive-text-preview"><pre tabIndex={0} aria-label="纯文本原文">{preview.text}</pre>{preview.truncated && <small>文件较长，显示内容已截断。</small>}</div>
            : preview?.type === 'image' && IMAGE_MIME_TYPES.has(preview.mimeType)
              ? <img className="archive-image-preview" src={`data:${preview.mimeType};base64,${preview.base64}`} alt={selected.name} />
              : preview?.previewAllowed === false
                ? <p className="archive-meta-only">{preview.type === 'image' && preview.readAllowed !== false
                  ? '图片超过预览大小上限；未加载图片内容。' : '此文件当前不开放预览。'}</p>
                : selected.readAllowed && !['markdown', 'text', 'image'].includes(selected.type) && <p className="archive-meta-only">此附件不支持预览，可查看文件类型与位置。</p>}
        </>}
        <section className="archive-card-links" aria-label="业务卡片关联">
          <h4>业务卡片关联</h4>
          <label>选择业务卡片<select value={cardId} disabled={busy} onChange={(event) => { setLinkFeedback(null); setCardId(event.target.value); }}><option value="">选择卡片</option>{cards.map((card) => <option key={card.id} value={card.id}>{[card.title, cardContexts.get(card.id)].filter(Boolean).join(' · ')}</option>)}</select></label>
          <button className="button button-primary" type="button" disabled={busy || links.phase !== 'loaded' || !selected?.linkAllowed || currentCardLinks.some((item) => item.relativePath === selected?.relativePath)} onClick={link}>关联所选条目</button>
          {selected && !selected.linkAllowed && <small>此条目不能关联业务卡片。</small>}
          {!selected && <small>选择允许关联的条目后，可将其链接到所选卡片。</small>}
          {cardId && <>
            {links.phase === 'loading' && <p role="status">正在读取文件引用…</p>}
            {links.phase === 'failed' && <p role="alert">文件引用读取{links.timedOut ? '超时' : '失败'}。{links.items && '下方保留上次读取结果。'}请刷新引用。</p>}
            {linkFeedback?.scope === linkScope && <p className={linkFeedback.error ? 'notice notice-error' : undefined} role={linkFeedback.error ? 'alert' : 'status'}>{linkFeedback.message}</p>}
            {currentCardLinks.length > 0 ? <ul aria-label="已关联条目">{currentCardLinks.map((item) => <li key={item.relativePath}>
              <span>{item.relativePath}</span>
              <ArchiveReferenceRemoval label="移除引用" source={item.relativePath} busy={busy || links.phase !== 'loaded'}
                onRemove={() => removeLink(item.relativePath)} returnFocus={linkRefreshControl} />
            </li>)}</ul> : links.phase === 'loaded' && <p className="empty">暂无整份文件引用。</p>}
            {links.phase !== 'idle' && <button ref={linkRefreshControl} className="text-link" type="button" aria-disabled={busy || links.phase === 'loading' || undefined}
              onClick={() => { if (!busy && links.phase !== 'loading') { setLinkFeedback(null); void links.reload(); } }}>刷新引用</button>}
          </>}
        </section>
      </aside>
    </div>}
    {location && <details ref={archiveSettingsRef} className="archive-settings" open={!location.root || location.identityValid === false || Boolean(bindingCheck)}>
      <summary className={location?.root ? 'has-bound-path' : ''}>{location?.root ? <><span>档案位置设置</span><code className="archive-settings-value" title={location.root}>{location.root}</code></> : '设置档案位置'}</summary>
      <div className="archive-settings-body">
        {!location.root && <p>已有协作档案时，选择存放档案的文件夹。绑定后可以在这里查看资料。</p>}
        <div className="archive-location-path">
          <label>档案目录<input ref={archivePathInput} value={pathDraft} disabled={busy || Boolean(bindingCheck)} onChange={(event) => { setPathDraft(event.target.value); setMovedArchive(false); }} placeholder="输入绝对路径，或选择文件夹" /></label>
          {(location.directoryPickerAvailable ?? overview.directoryPickerAvailable) === true && typeof adapter.chooseArchiveDirectory === 'function' && <button className="button" type="button" disabled={busy || Boolean(bindingCheck)} onClick={async () => {
            setBusy(true); setError('');
            try { const selectedPath = await adapter.chooseArchiveDirectory(); if (selectedPath) { setPathDraft(selectedPath); setMovedArchive(false); } }
            catch (cause) { setError(archiveError(cause)); }
            finally { setBusy(false); }
          }}>{busy ? '正在等待…' : '选择文件夹'}</button>}
        </div>
        {overview.suggestedLocation && overview.suggestedLocation !== location?.root && <div className="archive-suggestion"><span>检测到建议位置：<code>{overview.suggestedLocation}</code></span><button className="button" type="button" disabled={busy || Boolean(bindingCheck)} onClick={() => {
          if (!location?.root) void bind(false, overview.suggestedLocation);
          else { setPathDraft(overview.suggestedLocation); setMovedArchive(false); }
        }}>使用此档案</button></div>}
        {location?.root && <p className="archive-current-path">当前绑定：<code>{location.root}</code> {archiveUnavailable && <b>{locationProblem.label}</b>}</p>}
        {(locationPathDirty || bindingCheck) && <div className="archive-path-draft-note">
          {!bindingCheck && <p>新位置尚未保存。</p>}
          <button className="button" type="button" disabled={busy} onClick={() => { setPathDraft(savedPath); setMovedArchive(false); setBindingCheck(null); setError(''); }}>恢复原位置</button>
        </div>}
        {needsLocationConfirmation && <label className="archive-move-confirm"><input type="checkbox" checked={movedArchive} disabled={busy || Boolean(bindingCheck)} onChange={(event) => setMovedArchive(event.target.checked)} />{location.linkedPathCount ? '确认这是同一档案移动后的新位置；将检查现有卡片引用' : '确认明确切换档案工作区'}</label>}
        <div className="archive-setting-actions">
          <button className="button button-primary" type="button" disabled={busy || Boolean(bindingCheck) || !pathDraft.trim() || (needsLocationConfirmation && !movedArchive)} onClick={() => bind(movedArchive)}>绑定此档案位置</button>
          {!archiveUnavailable && typeof adapter.createArchiveLocation === 'function' && <button className="button" type="button" disabled={busy || Boolean(bindingCheck) || !location.defaultLocation} onClick={createDefault}>在默认文档位置新建并绑定</button>}
        </div>
        {location?.defaultLocation && <small className="archive-default-path">默认文档位置：{location.defaultLocation}</small>}
        {!location.defaultLocation && <small className="archive-default-path">默认文档位置不可用，可手动输入绝对路径。</small>}
      </div>
    </details>}
    {active && location?.bindingId && location.identityValid === true && !accessDenied
      && typeof adapter.getArchiveRecoveryState === 'function' &&
      <ArchiveRecoveryWorkspace key={`recovery:${location.bindingId}`} adapter={adapter} bindingId={location.bindingId} onRestored={onCardsSynced} onOpenRecoveredTask={onOpenRecoveredTask} />}
    {active && location?.bindingId && location.identityValid === true && !accessDenied
      && typeof adapter.checkArchiveStructure === 'function'
      && <ArchiveStructureCheck key={`${location.bindingId}:${location.root}`} adapter={adapter} bindingId={location.bindingId}
        disabled={busy || loadingEntries || pathDirty || Boolean(readNotice)} />}
    {active && location?.bindingId && location.identityValid === true && !accessDenied
      && typeof adapter.getArchiveHealthState === 'function'
      && <ArchiveHealthPanel key={`health:${location.bindingId}`} adapter={adapter} bindingId={location.bindingId}
        disabled={busy || loadingEntries || pathDirty || Boolean(readNotice)} />}
    {active && location?.bindingId && location.identityValid === true && !accessDenied
      && typeof adapter.getArchiveBatchState === 'function'
      && <ArchiveBatchPanel key={`batch:${location.bindingId}`} adapter={adapter} bindingId={location.bindingId}
        disabled={busy || loadingEntries || pathDirty || Boolean(readNotice)} />}
    {location?.identityValid && typeof adapter.getSemanticSearchStatus === 'function' && <OfflineSemanticSearchPanel key={location.bindingId} adapter={adapter} selectedPath={selected?.relativePath} onOpen={(hit) => openSource({ relativePath: hit.relativePath, passage: hit.passage, expectedBindingId: hit.bindingId, key: openRequestKeyRef.current })} onDraftDirtyChange={setSemanticDraftDirty} />}
    {typeof adapter.getImportedDocumentLibrary === 'function' && <details className="archive-import-panel" aria-label="本机资料导入" onToggle={(event) => { if (event.target === event.currentTarget && event.currentTarget.open) setImportLibraryOpened(true); }}>
      <summary><span>本机资料库</span><small>导入、预览与检索</small></summary>
      {importLibraryOpened && <LocalDocumentLibraryPanel adapter={adapter} onDraftDirtyChange={setImportDraftDirty} />}
    </details>}

    {error && <p className="notice notice-error" role="alert">{error}</p>}
  </section>;
}

function typeLabel(entry) {
  if (entry.type === 'directory') return '文件夹';
  if (entry.type === 'markdown') return 'Markdown';
  if (entry.type === 'text') return '文本';
  if (entry.type === 'image') return '图片';
  return entry.extension ? `${entry.extension.toUpperCase()} 文件` : '附件';
}

function formatSize(value) {
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
