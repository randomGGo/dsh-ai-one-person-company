import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArchiveRoutinePolicyPanel, shouldShowArchiveMaintenancePanel } from './ArchiveRoutinePolicyPanel.jsx';

const proposalStatuses = {
  proposed: '待审核或保存', writing: '正在保存到档案', written: '已保存到档案', write_uncertain: '保存结果待确认', stale: '内容已变化',
};
const decisionLabels = { approved: '通过', rework: '要求返工', rejected: '拒绝' };
const sourceLabels = { handoff: '已验收交办', goal_workflow: '已验收工作流', checkpoint: '项目维护记录' };
const writeLabels = {
  'baseline-conflict': '基线冲突，未执行写入',
  'verified-write': '档案已更新，内容与确认的建议一致',
  'write-uncertain': '上次更新结果暂时无法确认',
  'reconciled-written': '再次查看后确认档案内容与建议一致',
  'reconciled-baseline': '再次查看后确认档案仍是原来的版本',
  'reconciled-conflict': '当前档案内容与建议和原版本均不同',
  'baseline-restored': '档案已恢复为原来的版本',
};
const writeFailureLabels = { 'readback-mismatch': '保存后的档案内容与建议不一致', 'writer-receipt-invalid': '无法确认档案是否保存成功' };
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
  const versionLabel = view.currentMatchesBaseline ? '当前档案内容与提交建议时一致。'
    : view.currentMatchesProposal ? '当前档案内容与建议一致，请查看保存记录。'
      : '档案内容自提交建议后已变化，请按当前版本重新确认。';
  return <section className="archive-maintenance-evidence" aria-label="版本对照及写回证据">
    <p role="status">{versionLabel}</p>
    {view.baselineReceiptId
      ? <p>检查原档案时的记录 <code>{view.baselineReceiptId}</code></p>
      : <p>已在提交建议时核对原档案，暂无更早的查阅记录。</p>}
    {onRefresh && <button className="button" type="button" disabled={busy} onClick={onRefresh}>重新查看档案内容</button>}
    <details open><summary>建议内容与原档案的差异</summary>
      {!preview ? <p>未保存提交时的内容快照，无法与当前档案对照。</p>
        : preview.kind === 'unchanged' ? <p>建议内容与原档案相同。</p>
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
      <p>确认时间 {written.checkedAt}{written.assurance === 'cooperative' ? ' · 与工作台内其他写入任务协调' : ''}</p>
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
      setNotice(detailsConfirmed ? '档案已保存。' : '档案已保存，暂时无法读取保存详情。可以重新打开负责人审核页面查看。');
    } else if (!current || ['writing', 'write_uncertain'].includes(current.status)) {
      setNotice('暂时无法确认档案是否已保存。请刷新状态或查看上次保存记录。');
    } else if (writeError) throw writeError;
    else setNotice('这次没有确认档案已保存。请刷新状态并查看建议。');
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
    <summary>查看档案修改建议</summary>
    <p>这里显示与当前任务有关的档案修改建议。建议由已授权的维护任务提交。负责人确认、独立成员审核和写入过程都会保留记录。</p>
    {dispatchAvailable && <section>
      <p>为当前项目符合条件的事项创建待处理档案任务。创建后任务不会自动开始。</p>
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
          {selectedProposal.checkpointVersion != null && ` · 项目维护记录第 ${selectedProposal.checkpointVersion} 版`}</p>
        <div className="button-row">
          {sourceTask && <button className="text-link" type="button" disabled={busy} onClick={() => onViewHandoff?.(sourceTask)}>查看来源任务</button>}
          {maintenanceTask && <button className="text-link" type="button" disabled={busy} onClick={() => onViewHandoff?.(maintenanceTask)}>查看维护任务及读取记录</button>}
        </div>
        <details><summary>来源与版本信息</summary>
          <p>来源内容 <code>{selectedProposal.sourceDigest}</code></p><p>提交建议时的档案版本 <code>{selectedProposal.baselineDigest}</code></p>
          <p>建议保存的内容 <code>{selectedProposal.proposalDigest}</code></p>
        </details>
      </div>
      {!ownerView && <button className="button" type="button" disabled={busy} onClick={() => run(() => readOwnerView(selectedProposal.id, clearOwnerView()))}>查看并确认建议内容</button>}
      {ownerView && <div className="archive-maintenance-owner-view">
        <p><b>目标路径：</b><code>{ownerView.relativePath}</code></p>
        {cooperativeCanPrepare && selectedProposal.status === 'proposed' && !writeGrant && <>
          <p>开始保存前，工作台会确认目标目录可安全保存文件，并与其他工作台写入任务协调。此方式无法阻止同一账户下的其他程序同时修改档案。</p>
          <button className="button" type="button" disabled={busy || !ownerView.currentMatchesBaseline} onClick={() => run(async () => {
            await adapter.prepareArchiveMaintenanceWriteGrant({ id: selectedProposal.id, assurance: 'cooperative', confirmed: true });
            await load(selectedProposal.id);
          })}>负责人确认并检查写入条件</button>
        </>}
        {writeGrant && <p>当前已允许工作台协调写入。其他程序仍可能同时修改同一份档案。</p>}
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
          <p>独立审核成员需要打开这份建议并阅读档案内容。只填写文字答复或由负责人查看，不能代替这一步。</p>
          {reviewCanReassign && <>
            <label>独立审核成员<select value={reviewerAgentId} onChange={(event) => setReviewerAgentId(event.target.value)} disabled={busy}>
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
          </> : <p>此平台暂不支持写入档案，建议会继续保留为未写入状态。</p>}
        </>}
      </div>}
      {selectedProposal.status === 'write_uncertain' && <div>
        <p>上次写入状态不确定。恢复目标由已保存的事务记录绑定：<code>{selectedProposal.relativePath}</code> · 基线 <code>{selectedProposal.baselineDigest}</code> · 提案 <code>{selectedProposal.proposalDigest}</code></p>
        {typeof adapter.reconcileArchiveMaintenanceProposal === 'function' && <button className="button" type="button" disabled={busy} onClick={() => run(async () => {
          clearOwnerView();
          await adapter.reconcileArchiveMaintenanceProposal(selectedProposal.id);
          await load(selectedProposal.id);
        })}>查看上次保存结果</button>}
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
