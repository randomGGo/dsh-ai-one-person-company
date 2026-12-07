import React, { useEffect, useId, useRef, useState } from 'react';
import { completedResultForHandoff } from './actions.mjs';
import { deliveryReviewLayout, resultPreviewLayout } from './delivery-review-layout.mjs';
import { buildTaskReviewEvidenceDraft, deliveryAcceptanceId } from './task-review-evidence.mjs';
import { reviewedDeliveryAttempt } from '../shared/workflow-delivery-acceptance.mjs';
import { WorkflowLocalTestEvidence, WorkflowRunReproduction } from './WorkflowRunReproduction.jsx';
import { workflowHistoricalFileReports, workflowRunChecks } from '../shared/workflow-run-reproduction.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { workflowReviewActivity } from './workspace-navigation.mjs';
import { LocalDateTime } from './LocalDateTime.jsx';

const statusLabel = {
  pending_review: '待独立复核',
  pending_user: '待用户决策',
  accepted: '已接受',
  rejected: '已驳回',
  stale: '历史凭证（成果已变化）',
};

const artifactReasonLabel = {
  'unsafe-path': '路径含不安全的 Windows 别名字符，未读取',
  'path-or-reparse-point': '路径或重解析点，未读取',
  'file-too-large': '文件过大，未读取',
  'binary-file': '二进制文件，未读取',
  'binary-diff': '二进制差异，未展示',
  'path-changed': '读取期间路径发生变化',
  'file-changed-during-read': '读取期间文件内容发生变化',
  'git-index-changed-during-read': '读取期间暂存区发生变化，请重新查看',
  'git-diff-unavailable': '差异无法安全读取',
  'not-a-file': '不是普通文件，未读取',
  'configured-filter-not-supported': '仓库配置了内容过滤器，本次未读取文件或生成差异',
  'workspace-binding-missing': '执行任务未登记独立 Git 工作区。可在该任务的「代码工作区与修改范围」核对登记。',
  'workspace-binding-not-verified': '当前任务工作区绑定无法核验',
  'workspace-binding-changed': '当前任务工作区绑定已变化，请重新核验',
  'workspace-binding-unavailable': '当前任务工作区不可用',
  'workspace-binding-changed-during-read': '读取期间工作区绑定发生变化',
  'workflow-delivery-file-binding-changed': '交付轮次、结果或文件关联已变化，请刷新任务后重新预览',
  'file-outside-workspace-scope': '文件未在任务绑定的工作区范围内',
  'file-not-in-observed-changes': '当前绑定范围内没有观测到此路径的改动',
  'file-not-in-workspace-evidence': '未在绑定仓库中找到该文件',
  'registered-test-evidence-digest-mismatch': '当前本地报告与登记指纹不一致，请查回原始报告',
  'historical-required-file-unverified': '无法按该轮报告和 Git 提交核验原文件。可展开该轮运行报告查看登记证据。',
  'accepted-original-file-digest-mismatch': '该报告对应的原文件与终验指纹不一致。可核对终验时的文件指纹。',
  'git-inspection-failed': 'Git 只读检查失败',
  'inspection-timeout': '工作区读取超过 15 秒，请重试',
  'inspection-failed': '文件与差异检查失败',
};

function ReadOnlyArtifactText({ artifact, file, openByDefault = false, label = '查看文件内容（限量，只读文本）' }) {
  if (artifact.status !== 'verified') return null;
  if (typeof artifact.preview !== 'string') return <p role="status">没有可展示的受限文本预览。</p>;
  return <details open={openByDefault || undefined}>
    <summary>{label}</summary>
    <pre tabIndex={0} aria-label={`文件内容：${file}`}>{artifact.preview}</pre>
    {artifact.previewTruncated && <p>这里只显示文件开头，指纹对应完整文件。</p>}
  </details>;
}

function WorkflowFilePreview({ file, onPreview, label, fileControlId, olderRevision, registeredLogDigest, acceptedDigest, reproduction, onObservation, onOpenWorkspace, nextAction, disabled }) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const pending = useRef(null);
  useEffect(() => () => {
    const controller = pending.current;
    pending.current = null;
    controller?.abort();
  }, []);
  const preview = async () => {
    if (disabled || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setResult(null);
    onObservation?.(file, null);
    try {
      const observation = await readWithDeadline(() => onPreview(file), controller);
      if (pending.current !== controller) return;
      setResult(observation);
      if (observation.status === 'verified' && observation.file?.status === 'verified' && /^[a-f0-9]{64}$/.test(observation.file.digest ?? '')
        && Number.isSafeInteger(observation.version?.revision) && observation.version.revision > 0) {
        onObservation?.(file, { path: file, digest: observation.file.digest, revision: observation.version.revision,
          ...(observation.version.snapshotId && { snapshotId: observation.version.snapshotId }) });
      }
    } catch (error) {
      if (pending.current === controller) setResult({ status: 'unavailable',
        reason: error?.name === 'TimeoutError' ? 'inspection-timeout' : 'inspection-failed' });
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  };
  const observed = result?.file;
  const version = result?.version;
  const digestMismatch = registeredLogDigest && observed?.status === 'verified' && observed.digest !== registeredLogDigest;
  const acceptanceMismatch = acceptedDigest && observed?.digest && acceptedDigest !== observed.digest;
  const reason = digestMismatch ? 'registered-test-evidence-digest-mismatch' : observed?.reason ?? result?.reason;
  const canShowFile = !digestMismatch && ['verified', 'deleted'].includes(observed?.status);
  const canCheckWorkspace = onOpenWorkspace && [
    'workspace-binding-missing', 'workspace-binding-not-verified', 'workspace-binding-changed', 'workspace-binding-unavailable',
  ].includes(reason);
  const reportMatches = canShowFile && registeredLogDigest === observed.digest && Object.hasOwn(observed, 'localTestEvidence');
  const hasStructuredReport = reportMatches && Boolean(observed.localTestEvidence);
  let notice;
  if (loading) notice = '正在读取工作区文件…';
  else if (result && !canShowFile) notice = artifactReasonLabel[reason] ?? '当前无法预览该文件。';
  else if (observed?.status === 'deleted') notice = '文件当前不存在。';
  else if (registeredLogDigest && observed?.digest) notice = '当前日志与登记指纹一致。';
  else if (acceptedDigest && observed?.digest) {
    notice = acceptanceMismatch ? '本次预览与终验时的文件指纹不同。展开校验信息可对照。'
      : '本次预览与终验时的文件指纹一致。';
  } else if (observed?.status === 'verified') notice = '已读取文件。';
  const previewButton = <button id={fileControlId} type="button" className="button workflow-file-read" aria-label={`${label}：${file}`}
    aria-describedby={olderRevision ? `${fileControlId}-older` : undefined} disabled={disabled} aria-disabled={loading || undefined} onClick={preview}>{label}</button>;
  return <div className={fileControlId ? 'workflow-file-preview workflow-file-compact' : 'workflow-file-preview'}>
    {fileControlId ? <div className="workflow-file-controls">
      <div className="workflow-file-name"><code>{file}</code>
        {olderRevision && <small id={`${fileControlId}-older`}>来自旧工作区版本，请重新预览</small>}
      </div>
      {previewButton}
    </div> : previewButton}
    <p className="workflow-file-status" role="status">{notice}</p>
    {nextAction}
    {canCheckWorkspace && <button type="button" className="button" aria-label={`查看执行任务的工作区：${file}`}
      disabled={disabled} onClick={event => onOpenWorkspace(event.currentTarget)}>查看执行任务的工作区</button>}
    {canShowFile && <>
      <ArtifactChangeSummary artifact={observed} />
      {reportMatches && <WorkflowLocalTestEvidence report={observed.localTestEvidence} reproduction={reproduction} />}
      <ReadOnlyArtifactText artifact={observed} file={file} openByDefault={!hasStructuredReport}
        label={hasStructuredReport ? '查看原始报告（只读）' : '只读文本预览'} />
      {(version || observed.digest) && <details>
        <summary>文件版本与校验信息</summary>
        {version?.snapshotId && <p>第 {version.revision} 轮复核时保存的必交文件</p>}
        {version && !version.snapshotId && <>
          <p>绑定版本 {version.revision} · {version.branch}</p>
          {version.baseCommit === version.currentCommit
            ? <p>基线与登记提交相同 <code>{version.baseCommit}</code></p>
            : <><p>基线 <code>{version.baseCommit}</code></p><p>登记提交 <code>{version.currentCommit}</code></p></>}
        </>}
        {observed.digest && <p>本次读取的文件指纹 <code>{observed.digest}</code></p>}
        {acceptanceMismatch && <p>终验时的文件指纹 <code>{acceptedDigest}</code></p>}
      </details>}
      <ArtifactDiff artifact={observed} />
    </>}
  </div>;
}

function ArtifactChangeSummary({ artifact }) {
  const { impact } = artifact;
  if (!impact) return null;
  const label = ({ added: '新增文件', modified: '修改文件', deleted: '文件已缺失', untracked: '未跟踪文件', unchanged: '未观测到差异' })[impact.kind];
  const unstaged = impact.unstaged === undefined ? (impact.workingTree ? ' · 含工作区变动' : '') : (impact.unstaged ? ' · 含未暂存变动' : '');
  return <p>单文件影响 · {label}{impact.committed && ' · 含已提交差异'}{impact.staged && ' · 含已暂存差异'}
    {unstaged}
    {impact.bindingChange === 'present' ? '。绑定时此路径已有未提交变动。'
      : impact.workingTree && impact.bindingChange === 'unknown' ? '。绑定时此路径的变动状态未知。' : ''}</p>;
}

function ArtifactDiff({ artifact }) {
  if (artifact.diffStatus === 'too-large') return <p>差异过大，未展示。</p>;
  if (artifact.diffStatus === 'untracked') return <p>未跟踪文件；展示受限文件预览，不提供 Git 差异。</p>;
  if (artifact.diffStatus === 'no-diff') return <p>绑定基线到当前工作树之间无可展示差异。</p>;
  if (artifact.diffStatus !== 'available' || !artifact.diff) return null;
  const committedEnd = artifact.impact?.committedTextLength;
  const stagedLength = artifact.impact?.stagedTextLength;
  const sections = [{ label: '文件差异', text: artifact.diff }];
  if (Number.isSafeInteger(committedEnd)) {
    sections[0] = { label: '基线到登记提交', text: artifact.diff.slice(0, committedEnd) };
    if (Number.isSafeInteger(stagedLength)) {
      const stagedEnd = committedEnd + stagedLength;
      sections.push({ label: '登记提交到暂存区', text: artifact.diff.slice(committedEnd, stagedEnd) },
        { label: '暂存区到工作区', text: artifact.diff.slice(stagedEnd) });
    } else {
      sections.push({ label: '登记提交到工作区', text: artifact.diff.slice(committedEnd) });
    }
  }
  return <details><summary>查看安全差异</summary>{sections.filter(section => section.text).map(section => <div key={section.label}>
    <b>{section.label}</b><pre tabIndex={0} aria-label={`${section.label}：${artifact.path}`}>{section.text}</pre>
  </div>)}</details>;
}

export function WorkflowCheckScenario({ scenario }) {
  if (!scenario) return null;
  return <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
    <p><b>输入或前置条件</b> {scenario.input}</p>
    <p><b>操作</b> {scenario.action}</p>
    <p><b>预期结果</b> {scenario.expected}</p>
  </div>;
}

function WorkflowCheckEvidence({ check, onPreviewFile }) {
  const reference = check.runEvidence?.reference;
  const logDigest = check.runEvidence?.logDigest;
  return <>
    <p>受查文件版本 {check.fileVersion ? <code>{check.fileVersion}</code> : '未登记'}</p>
    {check.runEvidence && <p>运行状态 · {reviewCheckRunLabel(check)}</p>}
    {check.runEvidence?.environment && <p>运行环境 · {check.runEvidence.environment}</p>}
    <WorkflowRunReproduction value={check.runEvidence?.reproduction} />
    {reference && <p>运行记录位置 · <code>{reference}</code></p>}
    {reference && <p>{check.runEvidence.logDigest
      ? <>原始运行日志登记指纹 <code>{check.runEvidence.logDigest}</code></>
      : '原始日志指纹未登记，具体运行来源待核验。'}</p>}
    {onPreviewFile && reference && !/^[\\/]|:/.test(reference) && /^[a-f0-9]{64}$/.test(logDigest ?? '') &&
      <WorkflowFilePreview key={`${reference}:${logDigest}`} file={reference} registeredLogDigest={logDigest}
        reproduction={check.runEvidence.reproduction} label="在绑定工作区预览运行记录"
        onPreview={file => onPreviewFile(file, logDigest)} />}
    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>检查记录 {check.evidence}</p>
  </>;
}

export function WorkflowReviewChecks({ review, acceptanceItems, statusText, onPreviewFile }) {
  if (!review.checks?.length) return null;
  return <ul className="workflow-review-results">{review.checks.map((check) => <li key={check.itemId}>
    <details>
      <summary><span>{check.criterion}</span>{' · '}<strong>{statusText(check.status)}</strong>{' · '}
        <small>{check.method === 'run' && check.fileVersion ? 'Owner 登记的运行结果，待独立核验' : reviewCheckRunLabel(check)}</small>
      </summary>
      <WorkflowCheckScenario scenario={acceptanceItems?.find((item) => item.id === check.itemId)?.scenario} />
      <WorkflowRoleGuideSnapshot guide={acceptanceItems?.find((item) => item.id === check.itemId)?.roleGuide} />
      {review.resultDigest && <p>交付结果指纹 <code>{review.resultDigest}</code></p>}
      <WorkflowCheckEvidence check={check} onPreviewFile={onPreviewFile} />
    </details>
  </li>)}</ul>;
}

export function WorkflowHistoricalReview({ attempt, current, acceptanceItems, requiredFiles, statusText, onPreviewAttemptFile }) {
  const { review, attempt: number, resultDigest } = attempt;
  if (!review) return null;
  const onPreviewFile = onPreviewAttemptFile && resultDigest
    ? (file, logDigest) => onPreviewAttemptFile({ attempt: number, resultDigest, file, logDigest }) : undefined;
  const renderChecks = entry => <WorkflowReviewChecks review={entry} acceptanceItems={acceptanceItems} statusText={statusText}
    onPreviewFile={entry.attempt === number && entry.resultDigest === resultDigest ? onPreviewFile : undefined} />;
  return <>
    <p>复核：{statusText(review.decision)}{review.note && <> · {review.note}</>}</p>
    {!current && renderChecks(review)}
    {!current && <HistoricalRequiredFiles attempt={attempt} files={requiredFiles} onPreview={onPreviewAttemptFile} />}
    {review.history?.map((entry, index) => <details key={index}>
      <summary>此前复核：{statusText(entry.decision)}{entry.note && <> · {entry.note}</>}</summary>
      {renderChecks(entry)}
    </details>)}
  </>;
}

function HistoricalRequiredFiles({ attempt, files, onPreview, acceptance = false }) {
  const id = useId();
  const [selectedReportId, setSelectedReportId] = useState(null);
  if (!files?.length || !onPreview || !attempt.childHandoffId) return null;
  const reports = workflowHistoricalFileReports(attempt.review, attempt);
  const snapshot = attempt.review?.fileDelivery?.snapshotId;
  if (!snapshot && !reports.length) return acceptance ? null : <p>该轮没有可用于核对原文件的已登记报告。</p>;
  const report = reports.find(item => item.id === selectedReportId) ?? reports[0];
  return <details>
    <summary>{acceptance ? `预览第 ${attempt.attempt} 轮终验原文件` : `预览第 ${attempt.attempt} 轮必交原文件`}</summary>
    {!snapshot && reports.length > 1 && <label>用于核对原文件的报告
      <select style={{ maxInlineSize: '100%' }} value={report.id} onChange={event => setSelectedReportId(event.target.value)}>
        {reports.map(item => <option key={item.id} value={item.id}>
          {item.reference.split('/').at(-2)} · 指纹 {item.logDigest.slice(0, 12)}
        </option>)}
      </select>
    </label>}
    <section key={snapshot ?? report.id} aria-label={snapshot ? '复核时保存的必交文件' : '所选报告登记的必交文件'}>
      {files.map((file, index) => <WorkflowFilePreview key={file} file={file} fileControlId={`${id}-${index}`}
        label="预览此轮原文件" onPreview={() => onPreview({ file, ...(!snapshot && { reportReference: report.reference, logDigest: report.logDigest }),
          attempt: attempt.attempt, resultDigest: attempt.resultDigest })} />)}
    </section>
  </details>;
}

export function WorkflowRoleGuideSnapshot({ guide }) {
  if (!guide) return null;
  return <details>
    <summary>已保存的岗位指南 · {guide.roleLabel} v{guide.version}</summary>
    <p>接收 {guide.input}</p><p>交付 {guide.deliverable}</p><p>审核 {guide.review}</p>
    <p>交用户决定 {guide.escalation}</p><small>参考 {guide.source}</small>
  </details>;
}

function reviewCheckRunLabel(check) {
  const labels = { passed: '登记通过', failed: '登记失败', skipped: '已跳过', not_run: '未运行' };
  const run = labels[check.runEvidence?.status];
  if (run) return check.method === 'static' ? `静态审阅 · ${run}` : run;
  return check.method === 'static' ? '静态审阅，运行待核验' : '运行待核验';
}

function ReworkCheckResult({ check, runCheck, attempt, statusText, onPreviewFile }) {
  return <section aria-label={`第 ${attempt} 轮检查`}>
    <h6>第 {attempt} 轮</h6>
    {check ? <>
      <p>{statusText(check.status)}</p>
      <WorkflowCheckEvidence check={check} onPreviewFile={onPreviewFile} />
    </> : <p>该轮没有记录这一项的结果。</p>}
    {runCheck && runCheck !== check && <details>
      <summary><span>负责人登记的运行记录</span><small> · {reviewCheckRunLabel(runCheck)}</small></summary>
      <WorkflowCheckEvidence check={runCheck} onPreviewFile={onPreviewFile} />
    </details>}
  </section>;
}

export function WorkflowResultPreview({ text, label = '交付结果' }) {
  const resultText = text || '已提交';
  const preview = [...resultText.replace(/\s+/gu, ' ').trim()];
  if (preview.length <= 90 && resultText.trim().split(/\r?\n/u).length <= 3) {
    return <p><b>{label}</b> · {resultText}</p>;
  }
  return <div className="delivery-result-preview">
    <details>
      <summary><b>{label}</b> <small>展开全文</small></summary>
      <p>{resultText}</p>
    </details>
    <p>{preview.slice(0, 90).join('')}{preview.length > 90 && '…'}</p>
  </div>;
}

function WorkflowReworkComparison({ step, statusText, onPreviewFile, onPreviewHistoricalFile }) {
  const prior = step.attempts?.find(attempt => attempt.attempt === step.attempt - 1);
  const current = step.attempts?.at(-1);
  if (!prior || prior.review?.decision !== 'rework' || current?.attempt !== step.attempt) return null;
  const currentState = ({ rework: '退回返工', accept: '复核通过', pending_verification: '待核验', check_failed: '检查失败' })[current.review?.decision]
    ?? (current.result || current.resultDigest ? '待复核' : '待提交');
  const priorChecks = new Map(prior.review.checks?.map(check => [check.itemId, check]));
  const currentChecks = new Map(current.review?.checks?.map(check => [check.itemId, check]));
  const priorRuns = new Map(workflowRunChecks(prior.review, prior, { preferExecuted: true }).map(check => [check.itemId, check]));
  const currentRuns = new Map(workflowRunChecks(current.review, current, { preferExecuted: true }).map(check => [check.itemId, check]));
  const items = (step.acceptanceItems ?? []).filter(item => priorChecks.has(item.id) || currentChecks.has(item.id));
  return <details className="workflow-rework">
    <summary><b>对照返工前后</b><small>第 {prior.attempt} 轮退回返工 · 第 {current.attempt} 轮{currentState}</small></summary>
    {prior.review.note && <p><b>退回原因</b> · {prior.review.note}</p>}
    <div className="workflow-rework-comparison">
      {[prior, current].map(attempt => <section key={attempt.attempt} aria-label={`第 ${attempt.attempt} 轮成果记录`}>
        <h6>第 {attempt.attempt} 轮 · {attempt === prior ? '退回返工' : currentState}</h6>
        {attempt === current && attempt.review?.note && <p><b>复核说明</b> · {attempt.review.note}</p>}
        {(attempt.result || attempt.resultDigest) && <WorkflowResultPreview text={attempt.result?.summary} />}
        {attempt.review && <>
          {!items.length && <WorkflowReviewChecks review={attempt.review} acceptanceItems={step.acceptanceItems} statusText={statusText} />}
        </>}
        {attempt.resultDigest && <details>
          <summary>交付结果指纹</summary><code>{attempt.resultDigest}</code>
        </details>}
        {attempt === prior && <HistoricalRequiredFiles attempt={attempt} files={step.requiredFiles} onPreview={onPreviewHistoricalFile} />}
      </section>)}
    </div>
    {items.length > 0 && <ul className="workflow-review-results">{items.map(item => {
      const before = priorChecks.get(item.id);
      const after = currentChecks.get(item.id);
      const beforeRun = priorRuns.get(item.id) ?? before;
      const afterRun = currentRuns.get(item.id) ?? after;
      const runBefore = beforeRun?.runEvidence?.status;
      const runAfter = afterRun?.runEvidence?.status;
      const transition = item.scenario && beforeRun?.fileVersion && afterRun?.fileVersion
        && (runBefore === 'failed' && runAfter === 'passed' ? '登记运行结果由失败转为通过'
        : runBefore === 'passed' && runAfter === 'failed' ? '登记运行结果由通过转为失败' : null);
      return <li key={item.id}><details>
        <summary>{item.criterion}{transition && <strong> · {transition}</strong>}</summary>
        {item.scenario ? <WorkflowCheckScenario scenario={item.scenario} /> : <p>旧计划未保存固定输入及预期，以下按验收条件并列。</p>}
        <WorkflowRoleGuideSnapshot guide={item.roleGuide} />
        <div className="workflow-rework-comparison">
          <ReworkCheckResult check={before} runCheck={beforeRun} attempt={prior.attempt} statusText={statusText}
            onPreviewFile={prior.resultDigest && onPreviewHistoricalFile
              ? (file, logDigest) => onPreviewHistoricalFile({ file, logDigest, attempt: prior.attempt, resultDigest: prior.resultDigest }) : undefined} />
          <ReworkCheckResult check={after} runCheck={afterRun} attempt={current.attempt} statusText={statusText} onPreviewFile={onPreviewFile} />
        </div>
      </details></li>;
    })}</ul>}
  </details>;
}

export function focusDeliveryAcceptance(acceptance, onFocusReceipt) {
  if (!acceptance) return false;
  const filesId = acceptance.dataset.deliveryFiles;
  const target = filesId ? acceptance.ownerDocument.getElementById(filesId) : acceptance;
  if (!target) return false;
  if (target.tagName === 'DETAILS') target.open = true;
  const control = target.tagName === 'DETAILS' ? target.querySelector(':scope > summary')
    : target.tagName === 'DIV' ? target.querySelector(':scope > h6') ?? target : target;
  const receipt = target.tagName === 'DIV' ? target.closest('.delivery-review-decision') : null;
  if (control && onFocusReceipt) {
    onFocusReceipt(control, receipt ?? control, { block: receipt ? 'start' : 'center', withinTaskPane: true });
    return true;
  }
  control?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  control?.focus({ preventScroll: true });
  return Boolean(control);
}

function WorkflowDeliveryAcceptance({ step, attempt, files, filesReady, fileTargetId, previewUnavailable, busy, onAccept, onRefresh, note, onNoteChange, acceptanceRef, onOpenAcceptance, inlineConfirmation, inlineResult }) {
  const fileRequirementId = useId();
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const recheckButton = useRef(null);
  const actionControl = useRef(null);
  const receipt = attempt.deliveryAcceptance?.resultDigest === attempt.resultDigest ? attempt.deliveryAcceptance : null;
  const stale = /goal-workflow-(?:binding-changed|rework-files-changed|delivery-(?:acceptance-binding-changed|file-version-changed|acceptance-already-recorded|already-archived))/.test(error);
  useEffect(() => {
    if (!error || busy || submitting || refreshing || !actionControl.current) return;
    const control = actionControl.current;
    actionControl.current = null;
    const active = control.ownerDocument.activeElement;
    if (active === control || active === control.ownerDocument.body) recheckButton.current?.focus();
  }, [error, busy, submitting, refreshing]);
  const submit = async (event) => {
    if (busy || submitting || error) return;
    const control = event.currentTarget;
    if (control === control.ownerDocument.activeElement) actionControl.current = control;
    setError('');
    setSubmitting(true);
    try {
      await onAccept({ stepId: step.id, attempt: attempt.attempt, resultDigest: attempt.resultDigest,
        ...(files.length ? { fileEvidence: { revision: files[0].revision, ...(files[0].snapshotId && { snapshotId: files[0].snapshotId }), files: files.map(({ path, digest }) => ({ path, digest })) } } : {}),
        ...(note.trim() ? { note: note.trim() } : {}) }, control);
    } catch (reason) {
      setError(reason?.name === 'TimeoutError' ? 'delivery-save-timeout'
        : String(reason?.message ?? reason) || 'goal-workflow-delivery-acceptance-unconfirmed');
    } finally { setSubmitting(false); }
  };
  const reload = async (event) => {
    const control = event.currentTarget;
    if (control === control.ownerDocument.activeElement) actionControl.current = control;
    setRefreshing(true);
    try { await onRefresh(control); }
    catch { setError('goal-workflow-delivery-refresh-failed'); }
    finally { setRefreshing(false); }
  };
  if (receipt) return <div ref={acceptanceRef} id={deliveryAcceptanceId(step.id)} tabIndex={-1}>
    <p><b>用户接受</b> · 已确认第 {attempt.attempt} 轮交付</p>
    <p>确认时间 <LocalDateTime value={receipt.acceptedAt} /></p>
    {receipt.note && <p className="delivery-receipt-note">交付小结 · {receipt.note}</p>}
    {note.trim() && note.trim() !== receipt.note && <details>
      <summary>本窗口未登记的小结</summary>
      <p className="note">本轮已有终验回执。可复制下方草稿，退出工作台会丢失。</p>
      <p className="delivery-receipt-note">{note}</p>
    </details>}
    {receipt.fileVersion && <p>历史手工登记版本 <code>{receipt.fileVersion}</code></p>}
    {receipt.fileEvidence && <details><summary>终验时核对的文件指纹</summary>
      <ul className="delivery-receipt-files">{receipt.fileEvidence.files.map(file =>
        <li key={file.path}><code>{file.path}</code><code>{file.digest}</code></li>)}</ul>
    </details>}
  </div>;
  const Confirmation = inlineConfirmation ? 'div' : 'details';
  const confirmation = onAccept && <Confirmation ref={acceptanceRef} id={deliveryAcceptanceId(step.id)} data-delivery-files={filesReady ? undefined : fileTargetId}>
      {inlineConfirmation ? <h6 tabIndex={-1}>确认接受本轮交付</h6> : <summary>确认接受本轮交付</summary>}
      {inlineResult}
      <p>本次确认对应第 {attempt.attempt} 轮的成果。</p>
      {files.length > 0 && (filesReady ? <p>保存时会重新核对文件版本。</p> : <p>
        <span id={fileRequirementId}>{previewUnavailable ? '当前无法预览必交文件，暂不能终验。' : '请先预览同一工作区版本的全部必交文件。'}</span>{' '}
        <button type="button" className="text-link" aria-describedby={fileRequirementId} onClick={onOpenAcceptance}>
          {previewUnavailable ? '核对文件来源' : '前往必交文件'}</button>
      </p>)}
      <label>交付小结（可选）<textarea disabled={busy} readOnly={Boolean(error) || submitting || refreshing} rows={2} maxLength={1000} value={note}
        onFocus={event => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
        onChange={event => onNoteChange(event.target.value)} placeholder="留下采用结果或后续注意事项" /></label>
      {note.length > 0 && !submitting && !refreshing && <p className="note">{error
        ? '小结保留在当前工作台。核对终验结果后可继续。'
        : '终验小结未提交，仅保留在当前工作台。刷新或退出会丢失。'}</p>}
      {(submitting || refreshing) && <p role="status">{submitting ? '正在保存终验…' : '正在核对终验结果…'}</p>}
      {error && !refreshing && <p role="alert">{stale ? '成果或验收记录已更新，请打开当前成果重新核对。'
        : error === 'delivery-save-timeout' ? '终验保存超过 15 秒仍未确认。请先核对当前成果。'
          : error === 'goal-workflow-delivery-refresh-failed' ? '当前成果读取失败，请重试。' : '终验保存结果待核对，请先读取当前成果。'}</p>}
      {error && onRefresh &&
        <button type="button" ref={recheckButton} className="button" disabled={busy || refreshing} onClick={reload}>打开当前成果</button>}
      <button type="button" className="button button-primary" disabled={busy || submitting || refreshing || !filesReady || Boolean(error)}
        onClick={submit}>接受此版本</button>
    </Confirmation>;
  if (inlineConfirmation) return confirmation;
  return <div>
    <p><b>用户接受</b> · {onAccept ? '待确认' : '未登记（当前只读）'}</p>
    {confirmation}
  </div>;
}

function WorkflowDeliveryReturn({ step, attempt, affectedSteps, busy, note, onNoteChange, onReturn, onRefresh }) {
  const [activity, setActivity] = useState(null);
  const inFlight = useRef(false);
  const [error, setError] = useState(false);
  const unavailable = busy || Boolean(activity);
  const submit = async (event) => {
    if (inFlight.current || unavailable || error || !note.trim()) return;
    inFlight.current = true;
    setActivity('正在保存退回意见…');
    try {
      await onReturn({ stepId: step.id, attempt: attempt.attempt, resultDigest: attempt.resultDigest, note: note.trim() }, event.currentTarget);
    } catch { setError(true); }
    finally { inFlight.current = false; setActivity(null); }
  };
  const reload = async (event) => {
    if (inFlight.current || unavailable) return;
    inFlight.current = true;
    setActivity('正在读取当前成果…');
    try { await onRefresh(event.currentTarget); setError(false); } catch { setError(true); }
    finally { inFlight.current = false; setActivity(null); }
  };
  return <details>
    <summary>退回返工</summary>
    <p>记录第 {attempt.attempt} 轮的退回意见。开始返工前需要安排执行。</p>
    {affectedSteps.length > 1 && <p>还会把 {affectedSteps.slice(1).map(item => item.title).join('、')} 标为待返工。</p>}
    <label>退回意见<textarea rows={3} maxLength={1000} value={note} readOnly={unavailable || error}
      onChange={event => onNoteChange(event.target.value)} placeholder="指出需要修正的差异" /></label>
    {activity && <p role="status">{activity}</p>}
    {error && <p role="alert">退回暂未确认。请先打开当前成果，核对轮次与状态。</p>}
    {error && onRefresh && <button className="button" type="button" disabled={unavailable} onClick={reload}>打开当前成果</button>}
    <button className="button" type="button" disabled={unavailable || error || !note.trim()} onClick={submit}>记录退回</button>
  </details>;
}

export function WorkflowDeliveryDetail({ step, review, source, agents, statusText, onViewDeliverables, onViewWorkspace, onAccept, onPreviewFile,
  onPreviewHistoricalFile, onRefresh, onFocusReceipt, acceptanceNote = '', onAcceptanceNoteChange, onReturn, deliveryReturnSteps = [],
  returnNote = '', onReturnNoteChange, nextDeliveryAction, allowInlineAcceptance = false, busy = false }) {
  const [fileObservations, setFileObservations] = useState(() => new Map());
  const acceptanceRef = useRef(null);
  const openAcceptance = () => focusDeliveryAcceptance(acceptanceRef.current, onFocusReceipt);
  const observeFile = (file, observation) => setFileObservations((old) => {
    const next = new Map(old);
    next.delete(file);
    if (observation) next.set(file, observation);
    return next;
  });
  const attempt = step.attempts?.at(-1);
  const artifactAttempt = step.result && Number.isInteger(step.attempt) && step.attempt > 0 &&
    attempt?.attempt === step.attempt && /^[a-f0-9]{64}$/.test(attempt.resultDigest ?? '') ? attempt : null;
  const artifactTaskId = artifactAttempt?.childHandoffId && artifactAttempt.childHandoffId === step.childHandoffId
    ? artifactAttempt.childHandoffId : null;
  const reviewed = Boolean(reviewedDeliveryAttempt(step, review));
  const accepted = reviewed && attempt.deliveryAcceptance?.resultDigest === attempt.resultDigest;
  const acceptedFiles = accepted ? attempt.deliveryAcceptance.fileEvidence?.files ?? [] : [];
  const requiredFiles = step.requiredFiles ?? [];
  const files = requiredFiles.map(file => fileObservations.get(file));
  const previewedFiles = files.filter(Boolean).length;
  const latestRevision = Math.max(0, ...files.map(file => file?.revision ?? 0));
  const filesReady = files.every(file => file?.revision === latestRevision && file?.snapshotId === files[0]?.snapshotId);
  const missingCount = requiredFiles.length - previewedFiles;
  const olderCount = files.filter(file => file && file.revision < latestRevision).length;
  const needsPreview = missingCount
    ? files.findIndex(file => !file)
    : files.findIndex(file => file?.revision !== latestRevision);
  const lastPreviewedFile = [...fileObservations.keys()].at(-1);
  const previewUnavailable = requiredFiles.length > 0 && !onPreviewFile;
  const acceptanceId = deliveryAcceptanceId(step.id);
  const filesId = `${acceptanceId}-files`;
  const sourceId = `${acceptanceId}-source`;
  const fileTargetId = previewUnavailable ? sourceId : previewedFiles && needsPreview >= 0 ? `${filesId}-file-${needsPreview}` : filesId;
  const canConfirm = reviewed && !accepted && Boolean(onAccept);
  const inlineConfirmation = canConfirm && allowInlineAcceptance && !requiredFiles.length;
  const executionSource = source?.id && source.id === step.childHandoffId ? source : null;
  const assignment = step.reviewAssignment;
  const currentReviewer = attempt?.resultDigest && assignment && assignment.attempt === step.attempt
    && assignment.resultDigest === attempt.resultDigest ? assignment : null;
  const agentName = id => agents.find(agent => agent.id === id)?.name ?? id;
  let next = '负责人准备派发';
  if (step.status === 'rework') next = step.assigneeId
    ? `负责人安排返工 · 上轮执行人 ${agentName(step.assigneeId)}` : '负责人安排返工';
  if (step.status === 'dispatched') {
    next = source?.execution?.status === 'completed' ? '负责人核对并提交成果'
      : ['failed', 'interrupted', 'cancelled'].includes(source?.execution?.status) ? '负责人核对执行记录'
      : step.assigneeId ? `${agentName(step.assigneeId)}处理交付` : '负责人核对执行任务';
  }
  const [reviewLabel, reviewNext] = (currentReviewer && step.status === 'submitted'
    ? workflowReviewActivity(currentReviewer.status, agents.find(agent => agent.id === currentReviewer.reviewerAgentId)?.name || undefined) : null) ?? [];
  if (step.status === 'submitted') {
    next = reviewNext ?? (currentReviewer || review ? '负责人核对复核记录与待核验项' : '选择独立复核或自行复核');
  }
  if (step.status === 'accepted') {
    next = canConfirm ? (filesReady ? '确认是否接受本轮成果'
      : previewUnavailable ? '先核对必交文件的来源' : '预览必交文件后，再确认是否接受')
      : reviewed ? null : '核对当前复核记录和成果轮次';
  }
  const checks = review?.checks ?? [];
  const runChecks = attempt ? workflowRunChecks(review, attempt) : [];
  const historicalRuns = attempt ? workflowRunChecks(review, attempt, { preferExecuted: true }).filter(check => !checks.includes(check)) : [];
  const runItemIds = new Set(runChecks.map(check => check.itemId));
  const runCounts = [['passed', '登记通过'], ['failed', '登记失败'], ['skipped', '跳过'], ['not_run', '未运行']].flatMap(([status, label]) => {
    const count = runChecks.filter(check => check.runEvidence.status === status).length;
    return count ? [`${label} ${count} 项`] : [];
  });

  const reviewState = accepted ? `已接受第 ${step.attempt} 轮` : reviewed ? (onAccept ? '待你终验' : '终验未登记 · 当前只读')
    : step.status === 'accepted' ? '复核与成果待核对'
    : step.status === 'rework' ? '待返工'
    : reviewLabel ? reviewLabel
    : review?.decision === 'pending_verification' ? '复核有待核验项'
    : review?.decision === 'check_failed' ? '复核检查失败'
    : step.result ? '本轮复核待确认' : '尚无交付';
  const result = step.result && <WorkflowResultPreview text={step.result.summary} />;
  const decisionLabel = accepted ? '终验回执' : '终验决定';
  const decision = reviewed && <section key="decision" className="delivery-review-decision" aria-label={decisionLabel}>
    {!inlineConfirmation && <h6>{decisionLabel}</h6>}
    {canConfirm && !inlineConfirmation && result}
    <WorkflowDeliveryAcceptance key={`${attempt.attempt}:${attempt.resultDigest}`} step={step} attempt={attempt}
      files={files} filesReady={filesReady} fileTargetId={fileTargetId} previewUnavailable={previewUnavailable}
      busy={busy} onAccept={onAccept} onRefresh={onRefresh}
      inlineConfirmation={inlineConfirmation} inlineResult={inlineConfirmation ? result : null}
      note={acceptanceNote} onNoteChange={onAcceptanceNoteChange} acceptanceRef={acceptanceRef} onOpenAcceptance={openAcceptance} />
    {canConfirm && onReturn && <WorkflowDeliveryReturn step={step} attempt={attempt} affectedSteps={deliveryReturnSteps}
      busy={busy} note={returnNote} onNoteChange={onReturnNoteChange} onReturn={onReturn} onRefresh={onRefresh} />}
    {accepted && nextDeliveryAction}
    {accepted && <HistoricalRequiredFiles attempt={attempt} acceptance onPreview={onPreviewHistoricalFile}
      files={acceptedFiles.filter(file => requiredFiles.includes(file.path)).map(file => file.path)} />}
  </section>;
  const evidence = <section key="evidence" className="delivery-review-evidence" aria-label="核对本轮证据">
    <h6>证据与审核</h6>
    {accepted && result}
    {!step.result && !step.requiredFiles?.length && <p>提交成果后可在这里核对。</p>}
    {requiredFiles.length > 0 && <section aria-label="必交文件">
      <h6 id={filesId} tabIndex={-1}>必交文件（{requiredFiles.length}）</h6>
      {previewUnavailable && <p>当前没有已绑定的只读预览入口。可在「文件登记与执行任务」核对交付来源。</p>}
      {canConfirm && <p role="status">已预览 {previewedFiles} / {requiredFiles.length} 个必交文件。
        {filesReady ? ' 文件来自同一工作区版本，可以继续终验。'
          : !previewUnavailable && <>
            {missingCount > 0 && ` 还有 ${missingCount} 个待预览。`}
            {olderCount > 0 && ` 文件来自不同工作区版本，${olderCount} 个需重新预览。`}
          </>}</p>}
      <ul className="workflow-delivery-files">{requiredFiles.map((file, index) => <li key={file}>
        {onPreviewFile ? <WorkflowFilePreview file={file} onPreview={onPreviewFile} label="预览此文件" fileControlId={`${filesId}-file-${index}`}
          olderRevision={canConfirm && files[index] && files[index].revision < latestRevision}
          onOpenWorkspace={executionSource && onViewWorkspace ? trigger => onViewWorkspace(executionSource, trigger) : undefined}
          nextAction={canConfirm && file === lastPreviewedFile && (filesReady
            ? <button type="button" className="button button-primary" aria-controls={acceptanceId}
              disabled={busy} onClick={openAcceptance}>继续终验</button>
            : needsPreview >= 0 && index !== needsPreview &&
              <button type="button" className="text-link" aria-label={`核对下一份文件：${requiredFiles[needsPreview]}`}
                aria-controls={fileTargetId} disabled={busy} onClick={openAcceptance}>核对下一份文件</button>)}
          acceptedDigest={acceptedFiles.find(item => item.path === file)?.digest} onObservation={observeFile} disabled={busy} /> : <code>{file}</code>}
      </li>)}</ul>
    </section>}
    {executionSource && <button type="button" className="button"
      onClick={event => onViewDeliverables(executionSource, event.currentTarget)}>打开执行任务的成果与差异</button>}
    {(requiredFiles.length > 0 || executionSource) && <details id={sourceId}>
      <summary>文件登记与执行任务</summary>
      {requiredFiles.length > 0 && <>
        <p>文件清单来自交付登记。{previewUnavailable ? '请核对登记轮次和关联执行任务。' : '打开文件预览可核对当前内容和版本。'}</p>
        <dl aria-label="文件来源">
          <div><dt>工作流步骤</dt><dd>{step.title || step.id || '未知'}</dd></div>
          <div><dt>登记的交付轮次</dt><dd>{artifactAttempt ? `第 ${artifactAttempt.attempt} 轮` : '未登记可核对的本轮成果'}</dd></div>
          <div><dt>关联执行任务</dt><dd>{artifactTaskId ? <code>{artifactTaskId}</code> : '未知或未绑定'}</dd></div>
        </dl>
      </>}
      {executionSource && <p><b>执行任务</b> · {executionSource.goal}</p>}
    </details>}
    {review ? <details key={review.reviewedAt}>
      <summary>{review.reviewTask ? '本轮独立审核' : '本轮审核'} · {statusText(review.decision)}</summary>
      {review.note && <p>{review.note}</p>}
      <WorkflowReviewChecks review={review} acceptanceItems={step.acceptanceItems} statusText={statusText} onPreviewFile={onPreviewFile} />
    </details> : step.result && <p>本轮审核与逐项检查待核对。</p>}
    {step.result && <p><b>运行记录</b> · {runCounts.join('，') || '未登记'}
      {runCounts.length > 0 && checks.some(check => check.status === 'pending_verification' && !runItemIds.has(check.itemId))
        && '，另有项目待核验'}</p>}
  </section>;
  return <section aria-label="交付详情" className="task-deliverables workflow-delivery delivery-review">
    <style>{deliveryReviewLayout}</style>
    <header className="delivery-review-summary">
      <h5>交付详情{!accepted && ` · 第 ${step.attempt} 轮`}</h5>
      <span className="delivery-review-state">{reviewState}</span>
      {reviewed && <p><b>{review?.reviewTask ? '独立审核结论' : '审核结论'}</b> · {statusText(review.decision)}</p>}
      {step.status === 'rework' && review?.ownerDeliveryReturn && <div>
        <p className="delivery-receipt-note"><b>终验退回意见</b> · {review.note}</p>
        {review.history?.at(-1)?.note && <details><summary>退回前的复核结论</summary>
          <p className="delivery-receipt-note">{review.history.at(-1).note}</p>
        </details>}
      </div>}
      {step.result && !artifactAttempt && <p>当前成果的指纹待核对。</p>}
      {!accepted && !inlineConfirmation && next && <p className="workflow-delivery-next"><b>下一步</b> · {next}</p>}
      {(canConfirm && !inlineConfirmation || accepted) && <button className={canConfirm ? 'button button-primary' : 'button'} type="button"
        aria-controls={canConfirm && !filesReady ? fileTargetId : acceptanceId} onClick={openAcceptance}>
        {accepted ? '查看终验回执' : filesReady ? '前往终验确认' : previewUnavailable ? '核对文件来源' : '先核对必交文件'}</button>}
      {!accepted && !canConfirm && result}
    </header>
    {accepted || inlineConfirmation ? [decision, evidence] : [evidence, decision]}
    {attempt?.resultDigest && <details><summary>第 {step.attempt} 轮 · 交付结果指纹</summary><code>{attempt.resultDigest}</code></details>}
    {historicalRuns.length > 0 && <details>
      <summary>负责人登记的运行记录</summary>
      <WorkflowReviewChecks review={{ resultDigest: attempt.resultDigest, checks: historicalRuns }}
        acceptanceItems={step.acceptanceItems} statusText={statusText} onPreviewFile={onPreviewFile} />
    </details>}
    <WorkflowReworkComparison step={step} statusText={statusText} onPreviewFile={onPreviewFile} onPreviewHistoricalFile={onPreviewHistoricalFile} />
  </section>;
}

function TaskArtifactEvidence({ artifact }) {
  return <>
    {artifact.status === 'deleted' ? '已删除' : artifact.status === 'verified' ? '已核验' : '未核验'}
    {artifact.status === 'verified' && /^[a-f0-9]{64}$/.test(artifact.digest ?? '') && <details>
      <summary>本次核验的文件指纹（SHA-256）</summary><code>{artifact.digest}</code>
    </details>}
    {artifact.reason && <p>{artifactReasonLabel[artifact.reason] ?? artifact.reason}</p>}
    <ArtifactChangeSummary artifact={artifact} />
    <ArtifactDiff artifact={artifact} />
    <ReadOnlyArtifactText artifact={artifact} file={artifact.path} />
  </>;
}

function ArtifactInspectionFeedback({ pending, result, progress = '正在核验文件…', className = '', showPath = false }) {
  return <p className={`task-artifact-feedback ${className}`.trim()} role="status">
    {pending ? progress : result && result.status !== 'verified' ? <>
      {showPath && result.file && <><code>{result.file}</code> · </>}工作区证据未核验：{artifactReasonLabel[result.reason] ?? result.reason ?? result.status}
    </> : null}
  </p>;
}

export function TaskDeliverablesPanel({ handoff, reviewRequests = [], workspaceRevision = null, onInspectArtifacts, includeReturnedMetrics = false, onReturnToOverview, workflowStepAction }) {
  const [pendingInspection, setPendingInspection] = useState(null);
  const [listResult, setListResult] = useState(null);
  const [fileResult, setFileResult] = useState(null);
  const [filePath, setFilePath] = useState('');
  const inspectionRef = useRef(0);
  const inspectListControl = useRef(null);
  const execution = handoff?.execution ?? {};
  const resultKey = JSON.stringify(execution.result ?? null);
  const taskSnapshotKey = JSON.stringify([handoff?.id, handoff?.goal, execution.status, execution.sessionId, execution.requestId, resultKey, workspaceRevision]);
  const pending = pendingInspection?.taskSnapshot === taskSnapshotKey ? pendingInspection : null;
  const loading = Boolean(pending);
  const list = listResult?.taskSnapshot === taskSnapshotKey ? listResult : null;
  const hasList = list?.status === 'verified';
  const refreshingList = pending?.target === 'list';
  const listForReference = hasList && (refreshingList || Boolean(list.refreshFailure));
  const fileInspection = fileResult?.taskSnapshot === taskSnapshotKey ? fileResult : null;
  const observedFile = fileInspection?.status === 'verified' ? fileInspection.artifacts[0] : null;
  const verified = fileInspection?.status === 'verified' ? fileInspection : hasList && !listForReference ? list : null;
  const rowRemoved = fileInspection?.target === 'row' && !list?.artifacts?.some(artifact => artifact.path === fileInspection.file);
  const activeTaskSnapshot = useRef(taskSnapshotKey);
  activeTaskSnapshot.current = taskSnapshotKey;
  const requests = reviewRequests.filter((item) => item.handoffId === handoff?.id);

  useEffect(() => {
    inspectionRef.current += 1;
    setListResult(null);
    setFileResult(null);
    setPendingInspection(null);
    return () => { inspectionRef.current += 1; };
  }, [taskSnapshotKey]);

  const inspectArtifacts = async (file, fileRowControl) => {
    if (loading || typeof onInspectArtifacts !== 'function') return;
    const request = ++inspectionRef.current;
    const taskId = handoff.id;
    const capturedTaskSnapshot = taskSnapshotKey;
    const listing = file === undefined;
    const target = listing ? 'list' : fileRowControl ? 'row' : 'path';
    const context = { target, file, taskSnapshot: capturedTaskSnapshot };
    const setResult = listing ? setListResult : setFileResult;
    setPendingInspection(context);
    setFileResult(null);
    try {
      const result = await readWithDeadline(() => onInspectArtifacts(taskId, listing ? { listOnly: true } : file));
      if (inspectionRef.current === request && activeTaskSnapshot.current === capturedTaskSnapshot) {
        if (!listing && (result.status === 'changed' || (result.binding && list?.binding
          && (result.binding.id !== list.binding.id || result.binding.revision !== list.binding.revision)))) {
          if (fileRowControl && fileRowControl.ownerDocument.activeElement === fileRowControl) inspectListControl.current?.focus();
          setListResult(null);
        }
        const inspection = { ...result, ...context, checkedAt: new Date().toISOString() };
        setResult(listing && hasList && result.status === 'unavailable' && result.reason === 'git-inspection-failed'
          ? { ...list, refreshFailure: inspection } : inspection);
      }
    } catch (reason) {
      if (inspectionRef.current === request && activeTaskSnapshot.current === capturedTaskSnapshot) {
        const timedOut = reason?.name === 'TimeoutError';
        const failure = { status: 'unavailable', reason: timedOut ? 'inspection-timeout' : 'inspection-failed', ...context };
        setResult(listing && hasList ? { ...list, refreshFailure: failure } : failure);
      }
    } finally {
      if (inspectionRef.current === request && activeTaskSnapshot.current === capturedTaskSnapshot) setPendingInspection(null);
    }
  };

  const completedResult = includeReturnedMetrics ? completedResultForHandoff(handoff) : null;
  const summary = execution.result?.summary;
  const listAction = list?.refreshFailure || (list && !hasList) ? '重试读取变更列表' : hasList ? '刷新变更列表' : '查看变更文件';
  return <details className="task-deliverables" id={handoff?.id ? `task-diagnostic-deliverables-${handoff.id}` : undefined}>
    <summary>成果、审阅与履历{requests.length ? ` · ${requests.length} 条验收记录` : ''}</summary>
    {onReturnToOverview && <button className="button" type="button" aria-label="从成果回到任务概况"
      onClick={onReturnToOverview}>回到任务概况</button>}
    <section className="task-output-summary" aria-label="任务成果摘要">
      <h4>任务成果</h4>
      {typeof summary === 'string' && summary.trim() ? <>
        <style>{resultPreviewLayout}</style>
        <WorkflowResultPreview text={summary} label="结果摘要" />
      </> : <p>尚无已回读的结果摘要。</p>}
      {completedResult?.metrics.map((metric) => <p key={metric.id}>
        {metric.name}：{metric.value == null ? '暂无数据' : `${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`} · {metric.period || '未返回统计期间'}
      </p>)}
      {(execution.error || execution.status === 'failed' || execution.status === 'interrupted') &&
        <p className="note">执行遇到问题。请先查看任务状态提示，详细记录在本页的「运行记录与诊断」。</p>}
      {workflowStepAction}
    </section>

    <section className="task-artifact-review" aria-label="工作区成果文件与差异">
      <h4 tabIndex={-1}>成果文件与实际改动</h4>
      <p className="note">只读核验绑定工作区。文件归属需结合交付记录核对，列表可能包含原有改动。</p>
      {typeof onInspectArtifacts === 'function' && <>
        <button ref={inspectListControl} className="button" type="button" aria-disabled={loading || undefined} onClick={() => inspectArtifacts()}>
          {listAction}
        </button>
        <ArtifactInspectionFeedback className="task-artifact-list-feedback" pending={refreshingList}
          result={rowRemoved ? fileInspection : list?.refreshFailure ?? list} progress="正在读取变更列表…" showPath />
        <details className="task-artifact-path">
          <summary>按路径核验文件</summary>
          <form className="button-row" onSubmit={event => { event.preventDefault(); if (filePath.trim()) void inspectArtifacts(filePath); }}>
            <label>变更文件的仓库相对路径<input type="text" maxLength={500} value={filePath} readOnly={loading}
              onChange={event => setFilePath(event.target.value)} placeholder="例如 src/result.txt" /></label>
            <button className="button" type="submit" disabled={!filePath.trim()} aria-disabled={loading || undefined}>核验此文件</button>
          </form>
          <ArtifactInspectionFeedback pending={pending?.target === 'path'}
            result={fileInspection?.target === 'path' ? fileInspection : null} showPath />
        </details>
      </>}
      {(verified || listForReference) && <>
        {verified?.workspaceState?.submodulesExcluded && <p>子模块内容未检查，需单独绑定；此处清单不覆盖子模块内部文件。</p>}
        {(verified?.conflicts ?? []).length > 0 && <p role="status">存在 {verified.conflicts.length} 项修改范围交叉，请在工作区面板协调；以下只读证据不代表可以并行修改或已经验收。</p>}
        {listForReference && <p className="note">上次读取的变更列表 · <LocalDateTime value={list.checkedAt} /> · 仅供参考</p>}
        {hasList && (list.artifacts.length ? <ul className="task-artifact-list">{list.artifacts.map(artifact => <li key={artifact.path}>
          <div className="task-artifact-row">
            <code>{artifact.path}</code>{artifact.status === 'candidate' &&
              <button type="button" className="button" aria-disabled={loading || undefined} aria-label={`核验 ${artifact.path}`}
                onClick={(event) => inspectArtifacts(artifact.path, event.currentTarget)}>
                {observedFile?.path === artifact.path ? '重新核验' : '核验文件'}
              </button>}
          </div>
          {artifact.status === 'candidate' && <ArtifactInspectionFeedback pending={pending?.target === 'row' && pending.file === artifact.path}
            result={fileInspection?.target === 'row' && fileInspection.file === artifact.path ? fileInspection : null} />}
          {observedFile?.path === artifact.path && artifact.status === 'candidate' && <TaskArtifactEvidence artifact={observedFile} />}
          {artifact.status !== 'candidate' && !listForReference && <TaskArtifactEvidence artifact={artifact} />}
        </li>)}</ul> : <p>{listForReference ? '上次读取未发现变更文件。' : '当前绑定范围内没有发现变更文件。'}</p>)}
        {list?.truncated && <p>列表显示前 25 项。可按相对路径核验其他变更文件。</p>}
        {observedFile && !list?.artifacts?.some(artifact => artifact.path === observedFile.path && artifact.status === 'candidate')
          && <div><code>{observedFile.path}</code> · <TaskArtifactEvidence artifact={observedFile} /></div>}
      </>}
      {!onInspectArtifacts && <p>当前没有已绑定工作区的只读检查入口。</p>}
      <details className="task-artifact-scope">
        <summary>检查范围与工作区版本</summary>
        <p>{handoff?.id ? <>任务 <code>{handoff.id}</code> 的绑定工作区</> : '未登记执行任务'}</p>
        {verified && <>
          {list?.status === 'verified' && <p>列表时间：<LocalDateTime value={list.checkedAt} /></p>}
          {observedFile && <p>文件核验时间：<LocalDateTime value={fileInspection.checkedAt} /></p>}
          <p>分支 {verified.binding.branch} · {verified.binding.baseCommit.slice(0, 8)} → {verified.binding.currentCommit.slice(0, 8)}</p>
          <p>工作区状态：{verified.workspaceState?.clean === true ? '干净' : verified.workspaceState?.clean === false ? '存在未提交改动' : '未知'}</p>
          <small>任务结果、会话或工作区绑定变化时，核验结果失效。</small>
        </>}
      </details>
    </section>

    <section aria-label="现有审核与验收记录">
      <h4>现有审核与验收</h4>
      {requests.length ? <ol>{requests.slice(0, 20).map((request) => {
        const status = request.resultBinding === 'stale' ? 'stale' : request.status;
        return <li key={request.id}>
          {statusLabel[status] ?? status} · {request.risk} · <LocalDateTime value={request.createdAt} fallback="时间未知" />
          {request.decidedAt && <p>决定时间：<LocalDateTime value={request.decidedAt} /></p>}
          {request.resultSummary && <p>绑定结果摘要：{request.resultSummary}</p>}
          {request.reason && <p>决定理由：{request.reason}</p>}
          {request.rationale && <p>申请理由：{request.rationale}</p>}
          {request.reviewerId && <p>复核人：{request.reviewerId}</p>}
          {request.reviewEvidence && <p>复核凭证：{request.reviewEvidence}</p>}
          {request.resultBinding === 'stale' && <p>旧请求保留为历史凭证，不能代表当前成果已验收。</p>}
        </li>;
      })}</ol> : <p>尚无验收请求。</p>}
      {requests.length > 20 && <p>另有 {requests.length - 20} 条较早记录未在此展开。</p>}
      <p>验收状态沿用既有审核记录；任务结果或模型自述不代表已验收。</p>
      <details>
        <summary>准备验收证据草稿</summary>
        <p>可选中文本复制后填写，交给现有审阅流程；这里不会提交、验签或改变验收状态。</p>
        <textarea aria-label="验收证据草稿" readOnly rows={12} value={buildTaskReviewEvidenceDraft(handoff, workspaceRevision)} />
      </details>
    </section>

    <details className="task-execution-history" aria-label="任务执行履历">
      <summary>运行记录与诊断</summary>
      <p>逐项检查及运行证据可在「分工与连续推进」的审核记录中查看。</p>
      <p>任务状态：{execution.status ?? '未知'}{execution.sessionId ? ` · Session ${execution.sessionId}` : ''}</p>
      {(execution.startedAt || execution.completedAt) && <p>执行时间：<LocalDateTime value={execution.startedAt} /> → {execution.completedAt
        ? <LocalDateTime value={execution.completedAt} /> : '未结束'}</p>}
      {execution.error && <details><summary>{execution.status === 'interrupted' ? '中断记录' : '失败记录'}</summary><pre>{execution.error.slice(0, 2000)}</pre></details>}
      {execution.diagnostic?.reasonKind && <p>失败类型：{execution.diagnostic.reasonKind}{execution.diagnostic.code ? ` · ${execution.diagnostic.code}` : ''}{Number.isSafeInteger(execution.diagnostic.retry) ? ` · 第 ${execution.diagnostic.retry + 1} 次尝试` : ''}</p>}
      {execution.requestId && <p>请求：<code>{execution.requestId}</code></p>}
    </details>

  </details>;
}
