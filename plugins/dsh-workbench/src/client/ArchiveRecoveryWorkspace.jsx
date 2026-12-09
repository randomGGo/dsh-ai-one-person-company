import React, { useEffect, useState } from 'react';
import { formatLocalDateTime } from '../shared/local-dates.mjs';

const labels = {
  projects: '项目、模块与进展', tasks: '任务与检查点', preferences: '个人设置与提醒',
  agents: 'Agent 与岗位配置', 'agent-instructions': 'Agent 指令草稿与自定义模板', 'archive-references': '档案与成果引用',
};

const conflictLabels = {
  'project:card': '项目卡', 'project:progress': '项目进展', 'project:operating-progress': '项目进展',
  'task:draft-target': '交办草稿', 'preference:setting': '工作台设置', 'agent:profile': 'Agent 配置',
};

const reviewStageLabels = { pending_review: '待独立复核', pending_user: '待本人签收', accepted: '已签收', rejected: '已退回', returned: '复核退回' };

const errors = {
  'recovery-task-file-preview-unavailable': '此成果不能完整预览，请按文件引用在本机核对。',
  'recovery-task-file-changed': '成果文件内容已变化，请重新核对档案。',
  'archive-recovery-manifest-changed': '清单已有变化，请重新读取后再操作。',
  'archive-recovery-conflict-missing': '当前档案绑定下找不到这条待核对版本。',
  'archive-recovery-binding-changed': '档案绑定已变化，请重新打开设置。',
  'recovery-task-evidence-changed': '来源证据或引用摘要已有变化，请重新打开任务详情。',
  'recovery-task-evidence-incomplete': '完整成果或可验证引用不足，不能通过或签收。',
  'recovery-task-review-stage-changed': '来源审核阶段已有变化，请重新读取任务详情。',
  'recovery-task-owner-stage-required': '任务尚未到本机 Owner 签收阶段。',
  'recovery-task-continuation-confirmation-required': '请确认来源任务已在记录的断点停止。',
  'recovery-task-continuation-evidence-incomplete': '来源断点或成果引用尚不足以恢复任务。',
  'recovery-task-card-unavailable': '原项目卡在本机不存在、已迁移或不可用，不能恢复续作。',
  'recovery-task-card-owner-unavailable': '原项目卡当前没有可用负责人，不能恢复续作。',
  'recovery-task-local-conflict': '本机已有不同来源的同编号任务，保留冲突并停止恢复。',
  'recovery-task-continuation-unavailable': '当前工作台版本不支持恢复任务续作。',
  'card-archived': '原项目卡已归档，不能用于恢复续作。',
  'agent-unavailable': '当前项目卡负责人不可用，不能恢复续作。',
};

const githubObservationLabels = { releases: '发行', stars: '星标', feedback: '反馈', traffic: '流量' };

export function ArchiveRecoveryWorkspace({ adapter, bindingId, onRestored, onOpenRecoveredTask }) {
  const [state, setState] = useState(null);
  const [scopes, setScopes] = useState(() => Object.keys(labels).filter(scope => scope !== 'agent-instructions'));
  const [mode, setMode] = useState('incremental');
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [summary, setSummary] = useState(null);
  const [conflictPreview, setConflictPreview] = useState(null);
  const [evidence, setEvidence] = useState(null);
  const [taskEvidenceDetail, setTaskEvidenceDetail] = useState(null);
  const [evidenceFile, setEvidenceFile] = useState(null);
  const [taskReviewReason, setTaskReviewReason] = useState('');
  const [taskReviewConfirmed, setTaskReviewConfirmed] = useState(false);
  const [sourceStoppedConfirmed, setSourceStoppedConfirmed] = useState(false);
  const [attachmentName, setAttachmentName] = useState('');
  const [attachmentChecks, setAttachmentChecks] = useState({});
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setState(null);
    setAttachmentName('');
    setAttachmentChecks({});
    setSummary(null);
  }, [adapter, bindingId]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setAttachmentChecks({});
    adapter.getArchiveRecoveryState({ bindingId }).then(next => { if (live) setState(next); },
      () => { if (live) setMessage('暂时无法读取当前档案。'); });
    return () => { live = false; };
  }, [adapter, bindingId, open]);

  const run = async (action) => {
    setBusy(true);
    setMessage('');
    try {
      await action();
    } catch (error) {
      setMessage(Object.entries(errors).find(([key]) => error.message.includes(key))?.[1] ?? '操作暂未完成，可重新读取后重试。');
    } finally {
      setBusy(false);
    }
  };
  const input = { bindingId, scopes, fingerprint: state?.manifest?.fingerprint ?? null };
  const localReview = taskEvidenceDetail?.localReview;
  const sourceReviewStatus = taskEvidenceDetail?.sourceEvidence?.review?.status;
  const sourceReviewStage = reviewStageLabels[sourceReviewStatus];
  const waitingOwnerSignoff = localReview?.reviewDecision?.status === 'passed' && !localReview?.ownerDecision;
  const localReviewClosed = Boolean(localReview?.ownerDecision || localReview?.reviewDecision?.status === 'returned');
  const canOpenReview = sourceReviewStatus === 'pending_review' && !localReview?.reviewDecision;
  const canOpenOwnerSignoff = (sourceReviewStatus === 'pending_user' && !localReview?.ownerDecision) || waitingOwnerSignoff;

  const openEvidenceTask = item => run(async () => {
    setTaskReviewReason('');
    setTaskReviewConfirmed(false);
    setSourceStoppedConfirmed(false);
    setEvidenceFile(null);
    setTaskEvidenceDetail(null);
    setTaskEvidenceDetail(await adapter.readArchiveRecoveryEvidenceTask({ bindingId, taskId: item.id,
      sourceBindingId: item.sourceBindingId, sourceManifestDigest: item.sourceManifestDigest }));
  });

  const previewEvidenceFile = file => run(async () => {
    setEvidenceFile(null);
    const preview = await adapter.previewArchiveEntry(file.path, bindingId);
    if (preview?.truncated !== false || typeof preview.text !== 'string' || typeof preview.contentSha256 !== 'string') {
      throw new Error('recovery-task-file-preview-unavailable');
    }
    if (preview.contentSha256 !== file.digest) {
      setTaskReviewConfirmed(false);
      setSourceStoppedConfirmed(false);
      setTaskEvidenceDetail(detail => ({ ...detail, evidenceReady: false, continuationReady: false,
        continuationBlockers: ['来源成果引用无法在当前绑定档案中核实'],
        referenceChecks: detail.referenceChecks.map(reference => reference.path === file.path
          ? { ...reference, verified: false } : reference) }));
      throw new Error('recovery-task-file-changed');
    }
    setEvidenceFile({ path: file.path, text: preview.text });
  });

  const renderConflicts = (conflicts, fingerprint = null) => <ul>{conflicts.map(item => {
    const key = `${fingerprint ?? 'saved'}:${item.conflictId ?? item.type + ':' + item.id}`;
    return <li key={key}>{conflictLabels[item.type] ?? '恢复记录'} · {item.id} {item.updatedAt ? `· ${formatLocalDateTime(item.updatedAt)}` : ''}
      {item.reason && <p>{item.reason}</p>}
      {typeof adapter.readArchiveRecoveryConflict === 'function' && <button className="button" type="button" disabled={busy}
        onClick={() => run(async () => {
          setConflictPreview(null);
          const selection = item.conflictId ? { conflictId: item.conflictId } : { fingerprint, type: item.type, id: item.id };
          const result = await adapter.readArchiveRecoveryConflict({ bindingId, ...selection });
          setConflictPreview({ key, ...result });
        })}>查看传入记录</button>}
      {conflictPreview?.key === key && <section aria-label="恢复冲突详情">
        <h5>传入版本</h5><pre className="operation-import-record">{conflictPreview.preview}</pre>
        {conflictPreview.localPreview && <><h5>本机当前版本</h5><pre className="operation-import-record">{conflictPreview.localPreview}</pre></>}
      </section>}
    </li>;
  })}</ul>;

  return <details className="archive-recovery" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>工作台备份与恢复</summary>
    {state?.error && <p role="alert">{state.error === 'incompatible' ? '恢复清单版本较新，请更新工作台后再恢复。' : '恢复清单无法读取，请在档案中核对原文件。'}</p>}
    {state?.manifest && <p>备份时间 {formatLocalDateTime(state.manifest.generatedAt)} · {state.manifest.count} 条记录 ·
      {' '}{state.manifest.coverage.map(scope => labels[scope]).join('、')}</p>}
    {state?.pending && <p role="status">后台更新待补写。上一份有效清单可继续使用。</p>}
    <fieldset disabled={busy || !state || Boolean(state.error)}>
      <legend>选择范围</legend>
      {scopes.includes('agent-instructions') && <p>备份包含已验证版本的指令正文与本机自定义模板。恢复后可在 Agent 设置中核对并选择采用。</p>}
      {Object.entries(labels).map(([scope, label]) => <label key={scope}>
        <input type="checkbox" checked={scopes.includes(scope)} onChange={event => {
          setConfirmRestore(false);
          setScopes(items => event.target.checked ? [...items, scope] : items.filter(item => item !== scope));
        }} />{label}
      </label>)}
      <div className="button-row">
        <button className="button" type="button" disabled={!scopes.length} onClick={() =>
          run(async () => { setState(await adapter.backupArchiveRecovery(input)); setAttachmentChecks({}); })}>生成备份</button>
        <button className="button" type="button" disabled={!state?.autoUpdate && !scopes.length} onClick={() =>
          run(async () => setState(await adapter.setArchiveRecoveryAutoUpdate({ ...input, enabled: !state.autoUpdate })))}>
          {state?.autoUpdate ? '停止后台更新' : '启用后台更新'}
        </button>
      </div>
      {state?.manifest && <>
        <label>恢复方式<select value={mode} onChange={event => { setMode(event.target.value); setConfirmRestore(false); }}>
          <option value="incremental">增量合并</option><option value="overwrite">覆盖所选范围</option>
        </select></label>
        <label><input type="checkbox" checked={confirmRestore} onChange={event => setConfirmRestore(event.target.checked)} />
          {mode === 'overwrite' ? '确认覆盖所选范围内有可靠记录的项目' : '确认把所选记录合并到当前工作台'}</label>
        <button className="button" type="button" disabled={!confirmRestore || !scopes.some(scope => state.manifest.coverage.includes(scope))}
          onClick={() => run(async () => {
            const result = await adapter.restoreArchiveRecovery({ ...input, mode, confirmed: true });
            setSummary(result);
            setConflictPreview(null);
            setConfirmRestore(false);
            await onRestored?.();
          })}>恢复所选记录</button>
      </>}
    </fieldset>
    <section aria-label="手动纳入档案外成果">
      <h4>手动纳入档案外成果</h4>
      <p>把你已导出的单个 ZIP（代码库或会话导出）或 MP4 手动复制到此目录。请在下方输入文件名；工作台不枚举目录。单个文件不超过 1 GiB，最多登记 100 项。点击“登记附件”后只读取所选文件计算摘要并写入恢复清单。恢复不会解包、执行或导入附件内容。</p>
      {state?.attachments?.directory && <p>专用目录：<code>{state.attachments.directory}</code></p>}
      {!state?.attachments?.directoryUnavailable && state?.attachments?.directory && <p>目录尚未建立时，请在绑定档案根目录下手动创建同名目录后再复制文件。</p>}
      {state?.attachments?.directoryUnavailable && <p role="status">专用目录当前不可读取；请检查档案内该目录是否为普通目录。</p>}
      <label>ZIP 或 MP4 文件名<input value={attachmentName} maxLength={180} onChange={event => setAttachmentName(event.target.value)} placeholder="例如 项目导出.zip 或 成片.mp4" /></label>
      <button className="button" type="button" disabled={busy || !state?.manifest?.fingerprint || !attachmentName.trim()
        || state?.attachments?.directoryUnavailable || typeof adapter.registerArchiveRecoveryAttachment !== 'function'}
        onClick={() => run(async () => {
          setState(await adapter.registerArchiveRecoveryAttachment({ bindingId,
            relativePath: `工作台手动备份附件/${attachmentName.trim()}`, fingerprint: state.manifest.fingerprint }));
          setAttachmentChecks({});
          setAttachmentName('');
        })}>登记附件</button>
      {state?.attachments?.attachments?.length > 0 && <ul aria-label="已登记附件">
        {state.attachments.attachments.map((item, index) => <li key={item.relativePath ?? `invalid-${index}`}>
          {item.relativePath ? <>{item.displayName || item.relativePath} · <span aria-live="polite">{({ matched: '摘要匹配', missing: '文件缺失', changed: '内容已变化', unavailable: '无法核对', pending: '尚未核对', 'metadata-invalid': '附件登记信息无效' })[attachmentChecks[item.relativePath]?.fingerprint === state?.manifest?.fingerprint ? attachmentChecks[item.relativePath]?.status : item.status] || '待核对'}</span>
            {item.status !== 'metadata-invalid' && <button className="button" type="button" disabled={busy || !state?.manifest?.fingerprint
              || typeof adapter.verifyArchiveRecoveryAttachment !== 'function'}
              onClick={() => run(async () => {
                const result = await adapter.verifyArchiveRecoveryAttachment({ bindingId, relativePath: item.relativePath,
                  fingerprint: state.manifest.fingerprint });
                setAttachmentChecks(previous => ({ ...previous, [item.relativePath]: result }));
              })}>核对附件</button>}
            {item.status !== 'metadata-invalid' && <button className="button" type="button" disabled={busy || !state?.manifest?.fingerprint
              || typeof adapter.unregisterArchiveRecoveryAttachment !== 'function'}
              onClick={() => run(async () => {
                setState(await adapter.unregisterArchiveRecoveryAttachment({ bindingId, relativePath: item.relativePath,
                  fingerprint: state.manifest.fingerprint }));
                setAttachmentChecks(previous => { const next = { ...previous }; delete next[item.relativePath]; return next; });
              })}>取消登记</button>}
          </> : <>附件登记信息无效。恢复记录仍可单独核对。</>}
        </li>)}
      </ul>}
      {state?.attachments?.attachments?.length === 0 && <p>尚无已登记附件。</p>}
      {!state?.manifest && <p>请先生成一份恢复清单，再登记附件。</p>}
    </section>
    <button className="text-link" type="button" disabled={busy} onClick={() =>
      run(async () => { setAttachmentChecks({}); setState(await adapter.getArchiveRecoveryState({ bindingId })); setConfirmRestore(false); })}>重新读取清单</button>
    {typeof adapter.listArchiveRecoveryEvidence === 'function' && <button className="text-link" type="button" disabled={busy}
      onClick={() => run(async () => {
        setConflictPreview(null);
        setEvidence(await adapter.listArchiveRecoveryEvidence({ bindingId }));
      })}>查看本机已保存的待核对证据</button>}
    {evidence && <section className="archive-recovery-evidence" aria-label="本机恢复待核对证据">
      <h4>本机保存的待核对证据</h4>
      <p>以下内容不会进入执行队列，也不会修改 Agent 当前配置。</p>
      {evidence.conflicts?.length > 0 && <details><summary>本机已保存的冲突版本（{evidence.conflicts.length}）</summary>
        {renderConflicts(evidence.conflicts)}</details>}
      {evidence.tasks.length > 0 && <details open><summary>普通任务摘要（{evidence.tasks.length}）</summary><ul>
        {evidence.tasks.map(item => <li key={`${item.sourceBindingId}:${item.sourceManifestDigest}:${item.id}`}>
          <b>{item.goal}</b><p>档案来源任务编号 <input aria-label="原任务编号" readOnly value={item.id} onClick={event => event.currentTarget.select()} /> · 来源状态 {reviewStageLabels[item.sourceEvidence?.review?.status] ?? (item.sourceStatus === 'pending' ? '待启动' : item.sourceEvidence?.sourceState?.status ?? item.sourceStatus)} · {item.reason}</p>
          <button className="button" type="button" disabled={busy || typeof adapter.readArchiveRecoveryEvidenceTask !== 'function'}
            onClick={() => openEvidenceTask(item)}>
            按原任务编号回查</button>
        </li>)}
      </ul></details>}
      {taskEvidenceDetail && <section aria-label="原任务只读恢复详情">
        <h4>原任务只读详情：{taskEvidenceDetail.id}</h4>
        <p role="note">以下内容来自恢复档案，未经本机核验；来源签收、成果和文件记录都不构成本机签收或执行授权。本机恢复回执只记录证据复核，不创建任务、不排队执行，也不恢复旧 Session 或权限。</p>
        <p>来源任务编号 <code>{taskEvidenceDetail.id}</code> · 原状态 {taskEvidenceDetail.sourceStatus === 'pending' ? '待启动' : taskEvidenceDetail.sourceStatus} · 创建时间 {taskEvidenceDetail.createdAt || '未记录'}</p>
        <p>{taskEvidenceDetail.reason}</p>
        {taskEvidenceDetail.sourceStatus !== 'pending' && !sourceReviewStage && taskEvidenceDetail.sourceEvidence?.sourceState?.kind && <p>任务类型 {taskEvidenceDetail.sourceEvidence.sourceState.kind} · 来源阶段 {taskEvidenceDetail.sourceEvidence.sourceState.status ?? '未知'}</p>}
        {taskEvidenceDetail.sourceEvidence?.githubObservations && <>
          <h5>原交办采用的 GitHub 观察</h5>
          <p>仓库 <code>{taskEvidenceDetail.sourceEvidence.githubObservations.repository}</code></p>
          <ul>{taskEvidenceDetail.sourceEvidence.githubObservations.observations.map(({ id, metric, capturedAt }) =>
            <li key={id}>{githubObservationLabels[metric]} · 取数时间 <time dateTime={capturedAt}>{capturedAt}</time> · 观察编号 <code>{id}</code></li>)}</ul>
        </>}
        {taskEvidenceDetail.sourceEvidence?.checkpoint?.stage && <><h5>来源进度检查点</h5>
          <p>阶段：{taskEvidenceDetail.sourceEvidence.checkpoint.stage}</p>
          {taskEvidenceDetail.sourceEvidence.checkpoint.progress && <p>进展：{taskEvidenceDetail.sourceEvidence.checkpoint.progress}</p>}
          {taskEvidenceDetail.sourceEvidence.checkpoint.nextStep && <p>下一步：{taskEvidenceDetail.sourceEvidence.checkpoint.nextStep}</p>}
          {taskEvidenceDetail.sourceEvidence.checkpoint.blockers?.length > 0 && <><p>待处理项：</p><ul>{taskEvidenceDetail.sourceEvidence.checkpoint.blockers.map((item, index) => <li key={index}>{item}</li>)}</ul></>}
          {taskEvidenceDetail.sourceEvidence.checkpoint.evidenceRefs?.length > 0 && <><p>来源证据引用：</p><ul>{taskEvidenceDetail.sourceEvidence.checkpoint.evidenceRefs.map(ref => <li key={ref}><code>{ref}</code></li>)}</ul></>}
        </>}
        {taskEvidenceDetail.sourceEvidence?.execution?.summary && <><h5>来源成果摘要</h5><p>{taskEvidenceDetail.sourceEvidence.execution.summary}</p></>}
        {taskEvidenceDetail.sourceEvidence?.execution?.result?.metrics?.length > 0 && <><h5>来源成果数据</h5>
          <pre className="operation-import-record">{JSON.stringify(taskEvidenceDetail.sourceEvidence.execution.result.metrics, null, 2)}</pre></>}
        {taskEvidenceDetail.sourceEvidence?.review?.status && <><h5>来源审核记录（待本机核证）</h5>
          <p>来源状态 {sourceReviewStage ?? taskEvidenceDetail.sourceEvidence.review.status} · 风险级别 {taskEvidenceDetail.sourceEvidence.review.risk ?? '未记录'} · 时间 {taskEvidenceDetail.sourceEvidence.review.decidedAt ?? '未记录'}</p>
          {taskEvidenceDetail.sourceEvidence.review.resultSummary && <p>验收摘要：{taskEvidenceDetail.sourceEvidence.review.resultSummary}</p>}
          {taskEvidenceDetail.sourceEvidence.review.rationale && <p>依据：{taskEvidenceDetail.sourceEvidence.review.rationale}</p>}
          {taskEvidenceDetail.sourceEvidence.review.reason && <p>结论说明：{taskEvidenceDetail.sourceEvidence.review.reason}</p>}
        </>}
        {taskEvidenceDetail.sourceEvidence?.deliverables?.length > 0 && <><h5>成果文件引用</h5><ul>
          {taskEvidenceDetail.sourceEvidence.deliverables.map(file => {
            const verified = taskEvidenceDetail.referenceChecks?.some(item => item.path === file.path && item.digest === file.digest && item.verified);
            const previewable = verified && /\.(md|txt|text|csv|tsv)$/i.test(file.path) && typeof adapter.previewArchiveEntry === 'function';
            return <li key={`${file.path}:${file.digest}`}>
              <code>{file.path}</code> · 来源状态 {file.status} · SHA-256 {file.digest} · 当前档案核验 {verified ? '匹配' : '未匹配'}
              {previewable && <button className="text-link" type="button" disabled={busy}
                aria-label={`预览已核验成果 ${file.path.split(/[\\/]/u).at(-1)}`}
                onClick={() => previewEvidenceFile(file)}>预览成果</button>}
            </li>;
          })}
        </ul></>}
        {evidenceFile && <section aria-label="已核验成果预览"><h5>{evidenceFile.path}</h5>
          <div className="archive-text-preview"><pre tabIndex={0}>{evidenceFile.text}</pre></div>
        </section>}
        {!sourceReviewStage && <section aria-label="恢复原任务手动续作">
          <h5>按原任务编号恢复手动续作</h5>
          <p>这只会在本机建立待启动任务，不会排队、授权或执行。{taskEvidenceDetail.sourceEvidence?.operatingVideo === true
            ? '之后请在原任务中重新选择本机素材和输出目录，并由 Owner 确认后手动生成成片。'
            : '之后仍需在原任务详情中重新选择当前模型与权限范围，并由 Owner 明确授权后手动启动。'}</p>
          {taskEvidenceDetail.continuationReady
            ? <p>{taskEvidenceDetail.sourceStatus === 'pending'
              ? '已找到原任务编号、创建时间、项目卡和负责人，来源记录显示尚未启动。'
              : '原任务编号、创建时间、项目卡、停止状态、检查点及当前档案成果引用均可核对。'}</p>
            : <><p>当前证据不足，不能创建续作任务：</p><ul>{(taskEvidenceDetail.continuationBlockers ?? ['尚未获得可靠恢复断点']).map((reason, index) => <li key={index}>{reason}</li>)}</ul></>}
          <label><input type="checkbox" checked={sourceStoppedConfirmed} onChange={event => setSourceStoppedConfirmed(event.target.checked)} />{taskEvidenceDetail.sourceStatus === 'pending'
            ? '我已确认来源任务仍未启动'
            : '我已确认来源任务已停止在上述断点。恢复后需要在本机重新确认权限与执行范围。'}</label>
          <button className="button button-primary" type="button" disabled={busy || !taskEvidenceDetail.continuationReady || !sourceStoppedConfirmed
            || typeof adapter.prepareArchiveRecoveryTaskContinuation !== 'function' || typeof onOpenRecoveredTask !== 'function'}
            onClick={event => {
              const trigger = event.currentTarget;
              void run(async () => {
                const handoff = await adapter.prepareArchiveRecoveryTaskContinuation({ bindingId, taskId: taskEvidenceDetail.id,
                  sourceBindingId: taskEvidenceDetail.sourceBindingId, sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest,
                  expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest, sourceStoppedConfirmed: true });
                if (!await onOpenRecoveredTask(handoff, trigger)) {
                  setMessage(`原任务 ${handoff.id} 已恢复，可在此重试打开。`);
                }
              });
            }}>恢复为原编号待启动任务</button>
        </section>}
        {localReview?.reviewDecision && <p role="status">本机恢复复核回执：{localReview.reviewDecision.status === 'passed' ? '复核通过，待 Owner 签收' : '复核退回'} · {localReview.reviewDecision.decidedAt} · {localReview.reviewDecision.reason}</p>}
        {localReview?.ownerDecision && <p role="status">本机 Owner 决定：{localReview.ownerDecision.status === 'accepted' ? '确认来源证据' : '退回待核对'} · {localReview.ownerDecision.decidedAt} · {localReview.ownerDecision.reason}</p>}
        {taskEvidenceDetail.importedHistory?.length > 0 && <details><summary>档案中的历史恢复回执（只读来源记录）</summary><ul>
          {taskEvidenceDetail.importedHistory.map((receipt, index) => <li key={`${receipt.phase}:${receipt.decidedAt}:${index}`}>
            {receipt.phase === 'review' ? '历史复核' : '历史 Owner 决定'} · {receipt.status} · {receipt.decidedAt} · {receipt.reason}
            <p>{receipt.resultSummary}</p><small>来源结果摘要 SHA-256 {receipt.resultDigest} · 回执绑定摘要 {receipt.evidenceDigest}</small>
          </li>)}
        </ul></details>}
        {!localReviewClosed && (canOpenReview || canOpenOwnerSignoff) && <section aria-label="本机恢复证据复核">
            <h5>{canOpenOwnerSignoff ? '本机 Owner 签收' : '本机人工复核'}</h5>
            <p>{taskEvidenceDetail.evidenceReady ? '成果摘要和当前档案中的引用均可核验。' : '完整成果缺失或引用未能在当前档案核验；只能退回待核对，不能通过或签收。'}</p>
            <label>本机处理理由<textarea value={taskReviewReason} maxLength={1000} onChange={event => setTaskReviewReason(event.target.value)} /></label>
            <label><input type="checkbox" checked={taskReviewConfirmed} onChange={event => setTaskReviewConfirmed(event.target.checked)} />我已核对上方档案来源内容；本机回执只审核这些证据，不恢复旧 Session 或授权</label>
            {canOpenOwnerSignoff
              ? <div className="button-row">
                <button className="button" type="button" disabled={busy || typeof adapter.decideArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim() || !taskEvidenceDetail.evidenceReady}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.decideArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'accept', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机确认来源证据</button>
                <button className="button" type="button" disabled={busy || typeof adapter.decideArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim()}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.decideArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'reject', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机退回待核对</button>
              </div>
              : <div className="button-row">
                <button className="button" type="button" disabled={busy || typeof adapter.reviewArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim() || !taskEvidenceDetail.evidenceReady}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.reviewArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'pass', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机复核通过，转 Owner 签收</button>
                <button className="button" type="button" disabled={busy || typeof adapter.reviewArchiveRecoveryTaskEvidence !== 'function' || !taskReviewConfirmed || !taskReviewReason.trim()}
                  onClick={() => run(async () => { setTaskEvidenceDetail(await adapter.reviewArchiveRecoveryTaskEvidence({
                    bindingId, taskId: taskEvidenceDetail.id, sourceBindingId: taskEvidenceDetail.sourceBindingId,
                    sourceManifestDigest: taskEvidenceDetail.sourceManifestDigest, expectedEvidenceDigest: taskEvidenceDetail.evidenceDigest,
                    decision: 'return', reason: taskReviewReason.trim(), confirmed: true })); setTaskReviewReason(''); setTaskReviewConfirmed(false); })}>本机退回复核</button>
              </div>}
          </section>}
      </section>}
      {evidence.agentInstructions.length > 0 && <details><summary>Agent 待采用指令草稿（{evidence.agentInstructions.length}）</summary><ul>
        {evidence.agentInstructions.map(item => <li key={`${item.sourceBindingId}:${item.sourceManifestDigest}:${item.agentId}:${item.sourceVersionId}`}>
          <details><summary>{item.sourceAgentName} · 版本 {item.sourceVersionNumber} · {item.instructionsDigest.slice(0, 12)}</summary>
            <p>这是不可变版本的待采用副本。请先人工核对，再自行决定是否在 Agent 配置中采用。</p>
            <pre className="operation-import-record">{item.instructions}</pre>
          </details>
        </li>)}
      </ul></details>}
      {evidence.tasks.length === 0 && evidence.agentInstructions.length === 0 && !evidence.conflicts?.length && <p>当前绑定下没有已保存的待核对证据。</p>}
    </section>}
    {summary && <>
      <p role="status">已导入 {summary.imported} 条 · 保留本机 {summary.keptLocal} 条 · 待核对 {summary.conflicts.length} 条
        {summary.restoredConflictEvidence > 0 && ` · 恢复历史待核对版本 ${summary.restoredConflictEvidence} 条`}</p>
      {summary.conflicts.length > 0 && <details><summary>待核对记录</summary>
        {renderConflicts(summary.conflicts, summary.fingerprint)}</details>}
    </>}
    {message && <p role="alert">{message}</p>}
  </details>;
}
