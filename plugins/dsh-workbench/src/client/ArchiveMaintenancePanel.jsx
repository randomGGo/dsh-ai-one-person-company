import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArchiveRoutinePolicyPanel, shouldShowArchiveMaintenancePanel } from './ArchiveRoutinePolicyPanel.jsx';

const proposalStatuses = {
  proposed: '待审核或写回', writing: '正在写回', written: '已记录写回', write_uncertain: '写回结果待核对', stale: '已失效',
};
const decisionLabels = { approved: '通过', rework: '要求返工', rejected: '拒绝' };
const sourceLabels = { handoff: '已验收交办', goal_workflow: '已验收工作流', checkpoint: '治理检查点' };
const writeLabels = {
  'baseline-conflict': '基线冲突，未执行写入',
  'verified-write': '写入器回执已核验，写回后读回与提案一致',
  'write-uncertain': '上次写回尚无完整证据',
  'reconciled-written': '事后核对确认当前文件与提案一致',
  'reconciled-baseline': '事后核对确认当前文件仍是基线版本',
  'reconciled-conflict': '事后核对发现当前文件属于其他版本',
  'baseline-restored': '恢复后读回与基线一致',
};
const writeFailureLabels = { 'readback-mismatch': '写回后读回不匹配', 'writer-receipt-invalid': '写入器回执校验失败' };
const archiveErrorLabels = {
  'archive-maintenance-source-not-currently-accepted': '已验收的来源版本或结果已变化，请回到源任务核对。',
  'archive-maintenance-source-changed': '提案基线已过期，请按当前原文重新提案。',
  'archive-maintenance-binding-changed': '档案绑定已变化，请重新核对位置。',
  'archive-maintenance-persisted-read-grant-required': '现有档案读取范围不足，无法复核此提案。',
  'archive-maintenance-review-packet-current-stale': '独立审查读取的原文已变化，请重新核对提案和原文。',
  'archive-maintenance-cooperative-verification-required': '缺少当前文件的写入凭证，保留待核对状态。',
};

const sameProposal = (proposal, record) => proposal && record?.id === proposal.id && record.proposalDigest === proposal.proposalDigest;

export function ArchiveMaintenanceEvidence({ view, busy, onRefresh }) {
  const preview = view.changePreview;
  const written = view.writeEvidence;
  const versionLabel = view.currentMatchesBaseline ? '当前原文与提案基线一致。'
    : view.currentMatchesProposal ? '当前原文与提案一致，请结合写回回执判断。'
      : '当前原文与基线及提案均不同。请按最新版本重新核对。';
  return <section className="archive-maintenance-evidence" aria-label="版本对照及写回证据">
    <p role="status">{versionLabel}</p>
    {view.baselineReceiptId
      ? <p>基线已绑定维护任务的读取回执 <code>{view.baselineReceiptId}</code></p>
      : <p>基线来自提交提案时的原文核对。撰写前的读取回执未登记。</p>}
    {onRefresh && <button className="button" type="button" disabled={busy} onClick={onRefresh}>重新核对原文</button>}
    <details open><summary>提案与基线的变化范围</summary>
      {!preview ? <p>此历史提案缺少变更快照，当前原文已无法还原基线对照。</p>
        : preview.kind === 'unchanged' ? <p>提案正文与基线一致。</p>
          : preview.kind === 'line-endings' ? <p>换行格式或文末换行有变化。</p>
            : <div className="archive-maintenance-comparison">
              {[['基线范围', preview.before], ['提案范围', preview.after]].map(([label, part]) => <section key={label}>
                <p>{label} · 从第 {preview.startLine} 行起 · {part.count} 行</p>
                {part.count > 0 ? <pre tabIndex={0} aria-label={label}>{part.text}</pre> : <p>这一侧为空。</p>}
                {part.truncated && <small>范围较大，预览仅展示开头。</small>}
              </section>)}
            </div>}
    </details>
    {written ? <div>
      <p><b>写回记录</b>　{writeLabels[written.kind] ?? '结果待核对'}</p>
      {written.failure && writeFailureLabels[written.failure] && <p>{writeFailureLabels[written.failure]}</p>}
      <p>核对时间 {written.checkedAt}{written.assurance === 'cooperative' ? ' · 合作式写入' : ''}</p>
      {written.readbackDigest && <details><summary>核对时的文件指纹</summary><code>{written.readbackDigest}</code></details>}
    </div> : ['written', 'write_uncertain', 'stale'].includes(view.status) && <p>此记录暂无独立的写回核对详情，请结合状态和当前原文判断。</p>}
  </section>;
}

export function ArchiveMaintenancePanel({ adapter, sourceHandoff, handoffs, agents = [], reviewRequests = [], onViewHandoff, archiveWriteCapability = false, refreshToken = 0 }) {
  const [opened, setOpened] = useState(false);
  const [sourceAccepted, setSourceAccepted] = useState(false);
  const [proposals, setProposals] = useState([]);
  const [proposalId, setProposalId] = useState('');
  const [loadedOwnerView, setOwnerView] = useState(null);
  const [reviewerAgentId, setReviewerAgentId] = useState('');
  const [ownerNote, setOwnerNote] = useState('');
  const [applyConfirmed, setApplyConfirmed] = useState(false);
  const [recoverConfirmed, setRecoverConfirmed] = useState(false);
  const [notice, setNotice] = useState('');
  const [dispatchResult, setDispatchResult] = useState(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const ownerViewSequence = useRef(0);
  const busy = actionBusy || refreshing;
  const selectedProposal = useMemo(() => proposals.find((item) => item.id === proposalId) ?? null, [proposals, proposalId]);
  const ownerView = sameProposal(selectedProposal, loadedOwnerView) ? loadedOwnerView : null;
  const reviewers = agents.filter((agent) => agent.status === 'enabled' && agent.projectName === sourceHandoff.snapshot.card.projectName
    && agent.id !== sourceHandoff.agentId && agent.id !== selectedProposal?.maintenanceAgentId);
  const strongWriterAvailable = archiveWriteCapability === true || archiveWriteCapability?.available === true
    || archiveWriteCapability?.strong?.available === true;
  const cooperativeCanPrepare = archiveWriteCapability?.cooperative?.canPreflight === true;
  const writeGrant = ownerView?.writeGrant ?? null;
  const requestedAssurance = writeGrant?.assurance ?? (strongWriterAvailable ? 'strong' : null);
  const writerAvailable = strongWriterAvailable || Boolean(writeGrant?.assurance === 'cooperative');
  const projectName = sourceHandoff.snapshot?.card?.projectName ?? null;
  const dispatchAvailable = typeof adapter.dispatchRequiredArchiveMaintenance === 'function' && (typeof projectName === 'string' && Boolean(projectName.trim()));
  const shouldRead = opened || !dispatchAvailable;
  const sourceTask = selectedProposal && handoffs.find((item) => item.id === selectedProposal.sourceId);
  const maintenanceTask = selectedProposal && handoffs.find((item) => item.id === selectedProposal.maintenanceHandoffId);
  const reviewsReady = ownerView?.reviewReadiness?.owner === true && ownerView?.reviewReadiness?.independentAgent === true;

  const clearOwnerView = () => {
    setOwnerView(null);
    setApplyConfirmed(false);
    setRecoverConfirmed(false);
    return ++ownerViewSequence.current;
  };

  const adoptProposalStatus = (summary) => {
    if (!Object.hasOwn(proposalStatuses, summary?.status)) return;
    setProposals((items) => items.map((item) => sameProposal(item, summary) ? { ...item, status: summary.status } : item));
  };

  const readOwnerView = async (id, sequence) => {
    const view = await adapter.getArchiveMaintenanceOwnerView(id);
    if (sequence === ownerViewSequence.current && view?.id === id) {
      setOwnerView(view);
      adoptProposalStatus(view);
    }
    return view;
  };

  const readProposals = async (preserveId, sequence) => {
    const nextProposals = await adapter.listArchiveMaintenanceProposals(sourceHandoff.id);
    if (sequence !== ownerViewSequence.current) return;
    let accepted = false;
    if (!dispatchAvailable && nextProposals.length === 0 && typeof adapter.getGoalWorkflow === 'function') {
      const workflow = await adapter.getGoalWorkflow(sourceHandoff.id);
      if (sequence !== ownerViewSequence.current) return;
      accepted = workflow?.handoffId === sourceHandoff.id && ['complete', 'archived'].includes(workflow.status)
        && Array.isArray(workflow.steps) && workflow.steps.length > 0 && workflow.steps.every((step) => step.status === 'accepted');
    }
    setSourceAccepted(accepted);
    setProposals(nextProposals);
    const nextId = nextProposals.some((item) => item.id === preserveId) ? preserveId : '';
    setProposalId(nextId);
    if (nextId) await readOwnerView(nextId, sequence);
  };
  const load = (preserveId = proposalId) => readProposals(preserveId, clearOwnerView());
  useEffect(() => {
    if (!shouldRead) return undefined;
    let active = true;
    setRefreshing(true); setNotice('');
    const sequence = clearOwnerView();
    readProposals(proposalId, sequence).catch((error) => {
      if (active && sequence === ownerViewSequence.current) setNotice(`操作未完成：${archiveErrorLabels[error.message] ?? error.message}`);
    }).finally(() => { if (active) setRefreshing(false); });
    return () => { active = false; ownerViewSequence.current += 1; };
  }, [adapter, dispatchAvailable, sourceHandoff.id, refreshToken, shouldRead]);

  const run = async (action) => {
    if (busy) return null;
    setActionBusy(true); setNotice('');
    try { return await action(); } catch (error) { setNotice(`操作未完成：${archiveErrorLabels[error.message] ?? error.message}`); return null; }
    finally { setActionBusy(false); }
  };
  const refreshEvidence = () => run(async () => {
    const proposal = selectedProposal;
    const sequence = clearOwnerView();
    const view = await readOwnerView(proposal.id, sequence).catch((error) => {
      if (error?.message === 'archive-maintenance-proposal-not-found') return null;
      throw error;
    });
    if (sequence === ownerViewSequence.current && !sameProposal(proposal, view)) await load(proposal.id);
  });
  const apply = () => run(async () => {
    const proposal = selectedProposal;
    const sequence = clearOwnerView();
    let receipt;
    let writeError;
    try {
      receipt = await adapter.applyArchiveMaintenanceProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
        confirmed: true, ...(requestedAssurance ? { assurance: requestedAssurance } : {}),
        ...(requestedAssurance === 'cooperative' && writeGrant ? { scopeVersion: writeGrant.scopeVersion, scopeDigest: writeGrant.scopeDigest } : {}) });
    } catch (error) { writeError = error; }
    if (sequence !== ownerViewSequence.current) return;
    const saved = sameProposal(proposal, receipt) && receipt.status === 'written';
    if (saved) adoptProposalStatus(receipt);

    const view = await readOwnerView(proposal.id, sequence).catch(() => null);
    if (sequence !== ownerViewSequence.current) return;
    let current = sameProposal(proposal, view) ? view : null;
    const detailsConfirmed = current?.status === 'written';
    if (!saved && !current) {
      const summaries = await adapter.listArchiveMaintenanceProposals(sourceHandoff.id).catch(() => []);
      if (sequence !== ownerViewSequence.current) return;
      current = summaries.find((item) => sameProposal(proposal, item));
      if (current) adoptProposalStatus(current);
    }
    if (saved || current?.status === 'written') {
      if (saved && !detailsConfirmed) {
        clearOwnerView();
        adoptProposalStatus(receipt);
      }
      setNotice(detailsConfirmed ? '写回已记录。' : '写回已记录，暂时无法读取核验详情。可重新打开 Owner 核验视图。');
    } else if (!current || ['writing', 'write_uncertain'].includes(current.status)) {
      setNotice('写回结果待核对。请刷新状态或使用上次写回核对入口。');
    } else if (writeError) throw writeError;
    else setNotice('当前提案未记录成功写回，请核对提案状态。');
  });
  const assignment = ownerView?.reviewAssignment;
  const reviewHandoff = assignment?.reviewHandoffId ? handoffs.find((item) => item.id === assignment.reviewHandoffId) : null;
  const acceptedReview = reviewHandoff && reviewRequests.find((item) => item.handoffId === reviewHandoff.id && item.status === 'accepted' && item.resultBinding !== 'stale');
  const reviewCanReassign = !assignment || (reviewHandoff && !['pending', 'queued', 'queued_paused', 'starting', 'running'].includes(reviewHandoff.execution?.status));
  const createIndependentReview = () => run(async () => {
    const proposal = selectedProposal;
    const sequence = clearOwnerView();
    const task = await adapter.createArchiveMaintenanceReviewHandoff({ proposalId: proposal.id, reviewerAgentId }).catch(() => null);
    if (sequence !== ownerViewSequence.current) return;
    const view = await readOwnerView(proposal.id, sequence).catch(() => null);
    if (sequence !== ownerViewSequence.current) return;
    const saved = sameProposal(proposal, view) ? view.reviewAssignment : null;
    const savedForReviewer = saved?.proposalDigest === proposal.proposalDigest && saved?.reviewerAgentId === reviewerAgentId;
    const confirmedTask = Boolean(typeof task?.id === 'string' && task.id && task.agentId === reviewerAgentId && task.cardId === sourceHandoff.cardId
      && (!view || (savedForReviewer && saved.reviewHandoffId === task.id)));

    if (confirmedTask) {
      setNotice(view ? '独立审查任务已创建或已存在。' : '独立审查任务已保存。提案详情暂时无法读取，可重新打开 Owner 核验视图。');
      await onViewHandoff?.(task);
    } else if (savedForReviewer && saved.reviewHandoffId && saved.reviewHandoffId !== assignment?.reviewHandoffId) {
      setNotice('已读回独立审查任务，可打开任务核对。');
    } else if (saved?.reviewHandoffId && saved.reviewHandoffId !== assignment?.reviewHandoffId) {
      setNotice('独立审查分配已变化，请核对当前任务。');
    } else {
      setNotice('本次创建结果待核对。请先核对当前提案和审核分配。');
    }
  });
  const openIndependentReview = () => run(async () => {
    if (assignment.proposalDigest !== selectedProposal.proposalDigest) throw new Error('审核任务分配与当前提案不一致。');
    const task = reviewHandoff ?? await adapter.getHandoff(assignment.reviewHandoffId);
    if (task?.id !== assignment.reviewHandoffId || task.agentId !== assignment.reviewerAgentId || task.cardId !== sourceHandoff.cardId) {
      throw new Error('审核任务详情暂时无法核对。');
    }
    await onViewHandoff(task);
  });
  if (!shouldShowArchiveMaintenancePanel(sourceAccepted, proposals) && !dispatchAvailable) return null;

  return <details className="team-workflow-details archive-maintenance-panel wb-ui-surface" onToggle={(event) => { if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true); }}>
    <summary>归档维护提案</summary>
    <p>只显示当前来源关联的提案。提案由已授权的维护任务提交；Host仍会验证来源和读取授权，Owner核验、独立Agent审查和正式写入分别留有记录。</p>
    {dispatchAvailable && <section>
      <p>仅扫描当前来源所属项目的待治理队列，并为可派发来源创建待处理的档案维护任务；不会启动任务。</p>
      <button className="button" type="button" disabled={busy} onClick={() => run(async () => {
        const result = await adapter.dispatchRequiredArchiveMaintenance({ projectName, limit: 100 });
        setDispatchResult(result);
      })}>扫描并创建本项目待处理档案任务</button>
      {dispatchResult && <p role="status">扫描结果：新建 {dispatchResult.createdCount ?? 0} 项，已存在 {dispatchResult.existingCount ?? 0} 项，受阻 {dispatchResult.blockedCount ?? 0} 项。{(dispatchResult.items ?? []).map((item) => item.assignment?.archiveHandoffId).filter(Boolean).join('、')}</p>}
    </section>}
    <label>已保存提案<select value={proposalId} onChange={(event) => {
      const id = event.target.value; setProposalId(id);
      const sequence = clearOwnerView();
      setOwnerNote(''); setReviewerAgentId('');
      if (id) run(() => readOwnerView(id, sequence));
    }} disabled={busy}>
      <option value="">选择提案</option>{proposals.map((item) => <option key={item.id} value={item.id}>{item.relativePath} · {proposalStatuses[item.status] ?? item.status} · {item.createdAt}</option>)}
    </select></label>
    {selectedProposal && <section>
      <div>
        <p>{proposalStatuses[selectedProposal.status] ?? selectedProposal.status} · {sourceLabels[selectedProposal.sourceKind] ?? '已登记来源'}
          {selectedProposal.checkpointVersion != null && ` · 检查点第 ${selectedProposal.checkpointVersion} 版`}</p>
        <div className="button-row">
          {sourceTask && <button className="text-link" type="button" disabled={busy} onClick={() => onViewHandoff?.(sourceTask)}>查看来源任务</button>}
          {maintenanceTask && <button className="text-link" type="button" disabled={busy} onClick={() => onViewHandoff?.(maintenanceTask)}>查看维护任务及读取记录</button>}
        </div>
        <details><summary>来源和版本指纹</summary>
          <p>来源结果 <code>{selectedProposal.sourceDigest}</code></p><p>提案基线 <code>{selectedProposal.baselineDigest}</code></p>
          <p>拟写回内容 <code>{selectedProposal.proposalDigest}</code></p>
        </details>
      </div>
      {!ownerView && <button className="button" type="button" disabled={busy} onClick={() => run(() => readOwnerView(selectedProposal.id, clearOwnerView()))}>打开Owner核验视图</button>}
      {ownerView && <div className="archive-maintenance-owner-view">
        <p><b>目标路径：</b><code>{ownerView.relativePath}</code></p>
        {cooperativeCanPrepare && selectedProposal.status === 'proposed' && !writeGrant && <>
          <p>准备写入会在目标目录创建并清理无正文临时探针，验证原子不覆盖、元数据副本和清理能力；同时保留一个空的协议锁文件供合作写入者协调。cooperative只检测遵守应用协议的写入冲突；不防同UID恶意进程或不参与协议的手工编辑器并发改写。</p>
          <button className="button" type="button" disabled={busy || !ownerView.currentMatchesBaseline} onClick={() => run(async () => {
            await adapter.prepareArchiveMaintenanceWriteGrant({ id: selectedProposal.id, assurance: 'cooperative', confirmed: true });
            await load(selectedProposal.id);
          })}>Owner确认并预检 cooperative 写入</button>
        </>}
        {writeGrant && <p>当前写入授权：cooperative v{writeGrant.scopeVersion}，已绑定目标和文件系统预检摘要。残余风险：不阻止同UID恶意进程或不遵守协议的程序同时改写。</p>}
        <ArchiveMaintenanceEvidence view={ownerView} busy={busy} onRefresh={refreshEvidence} />
        <details><summary>当前内容指纹</summary><code>{ownerView.currentDigest}</code></details>
        {ownerView.baselineText !== null && <details><summary>查看基线原文</summary><pre>{ownerView.baselineText}</pre></details>}
        <details><summary>查看当前授权文件</summary><pre>{ownerView.currentText}</pre></details>
        <details><summary>查看完整提案正文</summary><pre>{ownerView.proposalText}</pre></details>
        {selectedProposal.status === 'proposed' && <>
          <label>Owner核验说明<textarea value={ownerNote} onChange={(event) => setOwnerNote(event.target.value)} maxLength={2000} disabled={busy} /></label>
          <div className="button-row">{['approved', 'rework', 'rejected'].map((decision) => <button className="button" key={decision} type="button" disabled={busy || !ownerView.currentMatchesBaseline || (decision === 'approved' && !requestedAssurance)} onClick={() => run(async () => {
            await adapter.reviewArchiveMaintenanceByOwner({ id: selectedProposal.id, proposalDigest: selectedProposal.proposalDigest, decision, note: ownerNote,
              ...(requestedAssurance ? { assurance: requestedAssurance } : {}),
              ...(requestedAssurance === 'cooperative' && writeGrant ? { scopeVersion: writeGrant.scopeVersion, scopeDigest: writeGrant.scopeDigest } : {}) });
            await load(selectedProposal.id);
          })}>{decision === 'approved' ? 'Owner批准' : decision === 'rework' ? '要求返工' : '拒绝提案'}</button>)}</div>
          <p>独立审查任务必须在自己的受管Session内调用档案治理工具读取本提案包；纯文本答复和Owner核验不能替代这项证据。</p>
          {reviewCanReassign && <>
            <label>独立审查员工<select value={reviewerAgentId} onChange={(event) => setReviewerAgentId(event.target.value)} disabled={busy}>
              <option value="">选择同项目员工</option>{reviewers.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select></label>
            <button className="button" type="button" disabled={busy || !reviewerAgentId} onClick={createIndependentReview}>{assignment ? '重新创建独立审查任务' : '创建独立审查任务'}</button>
          </>}
          {assignment && <p>独立审查任务：{assignment.reviewerAgentId} · {reviewHandoff?.execution?.status ?? '任务状态待回读'}
            {onViewHandoff && (reviewHandoff || typeof adapter.getHandoff === 'function') && <> <button className="button" type="button" disabled={busy} onClick={openIndependentReview}>打开任务</button></>}</p>}
          {acceptedReview && <button className="button" type="button" disabled={busy} onClick={() => run(async () => {
            await adapter.recordArchiveMaintenanceIndependentReview({ proposalId: selectedProposal.id, reviewHandoffId: reviewHandoff.id });
            await load(selectedProposal.id);
          })}>记录已接受的独立审查结果</button>}
        </>}
        <details className="archive-maintenance-reviews"><summary>审核记录</summary>
          {ownerView.reviews?.length ? <ul>{ownerView.reviews.map((item) => <li key={item.reviewType}>
            <p>{item.reviewType === 'owner' ? 'Owner 核验' : '独立 Agent 审查'} · {decisionLabels[item.decision] ?? item.decision} · {item.reviewedAt}</p>
            {(item.evidence?.note || item.evidence?.notes) && <p>{item.evidence.note ?? item.evidence.notes}</p>}
          </li>)}</ul> : <p>尚无审核记录。</p>}
          {ownerView.reviewPacket && <p>独立审查读取提案包 · {ownerView.reviewPacket.readAt}
            {ownerView.reviewPacket.currentDigest !== ownerView.baselineDigest && ' · 审查时的原文已偏离基线'}</p>}
        </details>
        {typeof adapter.listArchiveRoutineWriterPolicies === 'function'
          && typeof adapter.issueArchiveRoutineWriterPolicy === 'function'
          && typeof adapter.revokeArchiveRoutineWriterPolicy === 'function'
          && <ArchiveRoutinePolicyPanel key={`${ownerView.id}:${ownerView.proposalDigest}`} adapter={adapter}
            projectName={projectName} ownerView={ownerView} />}
        {selectedProposal.status === 'proposed' && <>
          {writerAvailable ? <>
            {!reviewsReady && <p>Owner 核验与独立审查均通过后可应用。</p>}
            <label><input type="checkbox" checked={applyConfirmed} disabled={busy || !reviewsReady || !ownerView.currentMatchesBaseline} onChange={(event) => setApplyConfirmed(event.target.checked)} />我已核对路径、当前文件与提案，确认应用此提案。</label>
            <button className="button button-primary" type="button" disabled={busy || !applyConfirmed || !ownerView.currentMatchesBaseline || !reviewsReady} onClick={apply}>确认应用此提案</button>
          </> : <p>当前平台没有已核验的归档写入器；提案保持未写入。</p>}
        </>}
      </div>}
      {selectedProposal.status === 'write_uncertain' && <div>
        <p>上次写入状态不确定。恢复目标由已保存的事务记录绑定：<code>{selectedProposal.relativePath}</code> · 基线 <code>{selectedProposal.baselineDigest}</code> · 提案 <code>{selectedProposal.proposalDigest}</code></p>
        {typeof adapter.reconcileArchiveMaintenanceProposal === 'function' && <button className="button" type="button" disabled={busy} onClick={() => run(async () => {
          clearOwnerView();
          await adapter.reconcileArchiveMaintenanceProposal(selectedProposal.id);
          await load(selectedProposal.id);
        })}>核对上次写回状态</button>}
        {writerAvailable ? <>
          <label><input type="checkbox" checked={recoverConfirmed} disabled={busy} onChange={(event) => setRecoverConfirmed(event.target.checked)} />我已核对保存的路径和摘要，并明确确认尝试恢复至基线。</label>
          <button className="button" type="button" disabled={busy || !recoverConfirmed} onClick={() => run(async () => {
            clearOwnerView();
            await adapter.recoverArchiveMaintenanceProposal({ id: selectedProposal.id, confirmed: true });
            await load(selectedProposal.id);
          })}>确认恢复至基线</button>
        </> : <p>当前平台无法提供归档恢复能力。</p>}
      </div>}
    </section>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
