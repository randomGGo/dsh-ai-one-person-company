import React, { useEffect, useRef, useState } from 'react';
import { LongTermServiceContractPanel, ModelTrialPanel, PageHeading, TopicExplorationPanel } from '../client/WorkspacePages.jsx';
import { SYNTHETIC_READ_CONTENTS, SYNTHETIC_READ_CONTENT_SHA256, SYNTHETIC_READ_PROJECT, SYNTHETIC_READ_RESOURCES } from '../shared/synthetic-read-grant.mjs';
import { buildSyntheticOfflineInput, SYNTHETIC_OFFLINE_CONTRACT, SYNTHETIC_OFFLINE_CONTRACT_ID, SYNTHETIC_OFFLINE_PROVIDER_ID, SYNTHETIC_OFFLINE_REPLY } from '../shared/synthetic-offline-trial.mjs';
import { MODEL_TRIAL_PROMPT, MODEL_TRIAL_PROMPT_ID } from '../shared/model-trial.mjs';
import { SYNTHETIC_ARCHIVE_FILE } from '../shared/synthetic-archive-drill.mjs';
import './development-acceptance.css';

export function DevelopmentAcceptancePage({ workspace, adapter, busy, run, setWorkspace, setMessage, setError, topicProps, modelTrialProps, longTermContractProps }) {
  const runSyntheticOfflineTrial = async (input = buildSyntheticOfflineInput()) => {
    let state = null;
    const saved = await run(async () => {
      setWorkspace((old) => ({ ...old, syntheticOfflineTrial: old.syntheticOfflineTrial ? { ...old.syntheticOfflineTrial, latestReceipt: null } : old.syntheticOfflineTrial }));
      try { state = await adapter.runSyntheticOfflineTrial(input); }
      catch { throw new Error('合成离线演练被拒绝；输入与异常细节未保留'); }
      const receipt = state?.latestReceipt;
      const receiptKeys = ['id', 'mode', 'providerId', 'contractId', 'promptId', 'status', 'simulatedRequestCount', 'actualRequestCount', 'realServiceContacted', 'summary', 'contract', 'createdAt'];
      if (!receipt || Object.keys(receipt).length !== receiptKeys.length || Object.keys(receipt).some((key) => !receiptKeys.includes(key))
        || receipt.mode !== 'synthetic_offline' || receipt.providerId !== SYNTHETIC_OFFLINE_PROVIDER_ID
        || receipt.contractId !== SYNTHETIC_OFFLINE_CONTRACT_ID || receipt.promptId !== MODEL_TRIAL_PROMPT_ID
        || receipt.status !== 'simulated' || receipt.simulatedRequestCount !== 1 || receipt.actualRequestCount !== 0
        || receipt.realServiceContacted !== false || receipt.summary !== SYNTHETIC_OFFLINE_REPLY
        || state.contract?.providerId !== SYNTHETIC_OFFLINE_CONTRACT.providerId
        || state.contract?.contractId !== SYNTHETIC_OFFLINE_CONTRACT.contractId
        || state.contract?.supplier !== SYNTHETIC_OFFLINE_CONTRACT.supplier
        || state.contract?.chargePolicy !== SYNTHETIC_OFFLINE_CONTRACT.chargePolicy
        || state.contract?.retentionPolicy !== SYNTHETIC_OFFLINE_CONTRACT.retentionPolicy) throw new Error('合成离线演练未返回安全白名单回执');
      setWorkspace((old) => ({ ...old, syntheticOfflineTrial: state }));
    }, '合成离线 transport 模拟 1 次，实际请求 0 次；未调用真实服务');
    return saved ? state : null;
  };

  const startSyntheticArchiveDrill = () => run(async () => {
    const record = await adapter.startSyntheticArchiveDrill();
    if (!record?.id || record.status !== 'proposed' || record.sampleFile !== 'sample.md') throw new Error('合成演练未返回有效样例回执');
    setWorkspace((old) => ({ ...old, syntheticArchiveDrill: record }));
  }, '新的合成样例已生成；之前未确认的提案已失效');

  const reviewSyntheticArchiveDrill = (input) => run(async () => {
    const record = await adapter.reviewSyntheticArchiveDrill(input);
    if (record?.id !== input.id || record.status !== 'reviewed' || record.review?.status !== 'synthetic_review_only') throw new Error('未收到合成审查回执');
    setWorkspace((old) => ({ ...old, syntheticArchiveDrill: record }));
  }, '合成规则审查已记录；这不是独立真人复核或正式批准');

  const confirmSyntheticArchiveDrill = (input) => run(async () => {
    const record = await adapter.confirmSyntheticArchiveDrill(input);
    if (record?.id !== input.id || !['written', 'write_readback_failed', 'write_failed'].includes(record.status)) throw new Error('合成写回未返回有效状态');
    setWorkspace((old) => ({ ...old, syntheticArchiveDrill: record }));
    if (record.status === 'written') setMessage('固定合成样例已写入并读回核对；仅限本次临时样例。');
    else setError(record.writeError || '写入未确认成功；保留备份并检查状态后再决定是否回滚。');
  });

  const rollbackSyntheticArchiveDrill = (input) => run(async () => {
    const record = await adapter.rollbackSyntheticArchiveDrill(input);
    if (record?.id !== input.id || !['rolled_back', 'rollback_readback_failed'].includes(record.status)) throw new Error('合成回滚未返回有效状态');
    setWorkspace((old) => ({ ...old, syntheticArchiveDrill: record }));
    if (record.status === 'rolled_back') setMessage('合成样例已按已写版本摘要冲突检查后恢复，并读回核对。');
    else setError(record.rollbackError || '回滚未确认完成；备份保留。');
  });

  const issueSyntheticReadGrant = (input) => run(async () => {
    const state = await adapter.issueSyntheticReadGrant(input);
    if (state?.grant?.status !== 'active' || state.grant.projectId !== 'synthetic-read-project-1'
      || state.grant.resourceIds.length !== input.resourceIds.length
      || input.resourceIds.some((id) => !state.grant.resourceIds.includes(id))) throw new Error('合成只读授权未返回有效范围回执');
    setWorkspace((old) => ({ ...old, syntheticRead: state }));
  }, '仅合成项目的已选文件获得 5 分钟内存只读演练范围；这不代表真实权限或隔离');

  const readSyntheticResource = async (input) => {
    const receipt = await adapter.readSyntheticResource(input);
    if (receipt?.grantId !== input.grantId || receipt.projectId !== 'synthetic-read-project-1'
      || receipt.resourceId !== input.resourceId || receipt.content !== SYNTHETIC_READ_CONTENTS[input.resourceId]
      || receipt.contentSha256 !== SYNTHETIC_READ_CONTENT_SHA256[input.resourceId]) throw new Error('合成只读内容或摘要不匹配；不显示返回内容');
    return receipt;
  };

  const revokeSyntheticReadGrant = (input) => run(async () => {
    const state = await adapter.revokeSyntheticReadGrant(input);
    if (state?.grant?.grantId !== input.grantId || state.grant.status !== 'revoked') throw new Error('撤销未返回有效状态');
    setWorkspace((old) => ({ ...old, syntheticRead: state }));
  }, '合成只读演练已撤销；页面会清除已显示样例');

  const refreshSyntheticArchiveDrill = () => run(async () => {
    const latest = await adapter.getWorkspace();
    if (!latest || !Object.hasOwn(latest, 'syntheticArchiveDrill')) throw new Error('恢复状态未返回；保留当前只读状态。');
    setWorkspace((old) => ({ ...old, syntheticArchiveDrill: latest.syntheticArchiveDrill ?? null }));
  }, '恢复状态已重新读取；没有执行写入、确认或回滚。');

  return <section className="workspace-page dev-acceptance-page wb-ui-surface">
    <PageHeading title="开发验收" description="本地预览开发用的合成演练、预检和草稿区。" />
    <details className="agent-management-info"><summary>开发草稿</summary>
      <TopicExplorationPanel {...topicProps} preview />
      <LongTermServiceContractPanel {...longTermContractProps} preview />
    </details>
    <ModelTrialPanel {...modelTrialProps} preview />
    <SyntheticOfflineTransportPanel state={workspace.syntheticOfflineTrial} busy={busy} onRun={runSyntheticOfflineTrial} preview />
    <SyntheticReadGrantPanel metadata={workspace.syntheticRead} busy={busy} onIssue={issueSyntheticReadGrant} onRead={readSyntheticResource} onRevoke={revokeSyntheticReadGrant} preview />
    <SyntheticArchiveDrillPanel drill={workspace.syntheticArchiveDrill} busy={busy} onStart={startSyntheticArchiveDrill} onRefresh={refreshSyntheticArchiveDrill}
      onReview={reviewSyntheticArchiveDrill} onConfirm={confirmSyntheticArchiveDrill} onRollback={rollbackSyntheticArchiveDrill} preview />
  </section>;
}

export function SyntheticReadGrantPanel({ metadata, preview = false, busy, onIssue, onRead, onRevoke }) {
  const [selected, setSelected] = useState([]);
  const [readReceipt, setReadReceipt] = useState(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState('');
  const [, setLocalClock] = useState(0);
  const readSequence = useRef(0);
  const readInFlight = useRef(null);
  const deadlineByGrant = useRef(new Map());
  const metadataRef = useRef(metadata);
  metadataRef.current = metadata;
  const grant = metadata?.grant ?? null;
  const deadlineForGrant = (candidate) => {
    if (!candidate?.grantId) return null;
    const now = performance.now();
    const proposed = Number.isFinite(candidate.clientMonotonicDeadline)
      ? candidate.clientMonotonicDeadline
      : Number.isFinite(candidate.remainingMs) && candidate.remainingMs >= 0
        ? now + candidate.remainingMs
        : 0;
    const previous = deadlineByGrant.current.get(candidate.grantId);
    const earliest = previous === undefined ? proposed : Math.min(previous, proposed);
    deadlineByGrant.current.set(candidate.grantId, earliest);
    return earliest;
  };
  const grantDeadline = grant ? deadlineForGrant(grant) : null;
  const expireLocalGrant = (grantId, expectedDeadline) => {
    const latest = metadataRef.current?.grant;
    if (latest?.grantId !== grantId || latest.status !== 'active'
      || deadlineByGrant.current.get(grantId) !== expectedDeadline || performance.now() < expectedDeadline) return;
    readSequence.current += 1;
    readInFlight.current = null;
    setReading(false);
    setReadReceipt(null);
    setLocalClock((value) => value + 1);
  };

  useEffect(() => {
    readSequence.current += 1;
    readInFlight.current = null;
    setReading(false);
    setReadReceipt(null);
  }, [grant?.grantId, grant?.status]);

  useEffect(() => {
    if (!grant || grant.status !== 'active' || grantDeadline === null) return undefined;
    const grantId = grant.grantId;
    let timer;
    const checkExpiry = () => {
      const latest = metadataRef.current?.grant;
      if (latest?.grantId !== grantId || latest.status !== 'active') return;
      const latestDeadline = deadlineForGrant(latest);
      const remaining = latestDeadline - performance.now();
      if (remaining > 0) {
        timer = window.setTimeout(checkExpiry, Math.max(1, remaining));
        return;
      }
      expireLocalGrant(grantId, latestDeadline);
    };
    timer = window.setTimeout(checkExpiry, Math.max(0, grantDeadline - performance.now()));
    return () => window.clearTimeout(timer);
  }, [grant?.grantId, grant?.status, grantDeadline]);

  const isActive = Boolean(grant?.status === 'active' && grantDeadline !== null && performance.now() < grantDeadline);
  const allowedIds = new Set(grant?.resourceIds ?? []);
  const canShowRead = Boolean(readReceipt && isActive && readReceipt.grantId === grant?.grantId && allowedIds.has(readReceipt.resourceId));

  const setSelectedResource = (resourceId, checked) => setSelected((old) => checked
    ? [...new Set([...old, resourceId])]
    : old.filter((id) => id !== resourceId));

  const issue = async () => {
    if (!selected.length || readInFlight.current) return;
    readSequence.current += 1;
    readInFlight.current = null;
    setReading(false);
    setReadReceipt(null);
    await onIssue({ resourceIds: [...selected] });
  };

  const read = async (resourceId) => {
    const currentGrant = metadataRef.current?.grant;
    if (readInFlight.current !== null || !currentGrant || currentGrant.status !== 'active' || !currentGrant.resourceIds.includes(resourceId)) return;
    const currentDeadline = deadlineForGrant(currentGrant);
    if (currentDeadline === null || performance.now() >= currentDeadline) {
      if (currentDeadline !== null) expireLocalGrant(currentGrant.grantId, currentDeadline);
      return;
    }
    const sequence = ++readSequence.current;
    readInFlight.current = sequence;
    setReading(true);
    setReadError('');
    setReadReceipt(null);
    try {
      const receipt = await onRead({ grantId: currentGrant.grantId, projectId: SYNTHETIC_READ_PROJECT.id, resourceId, action: 'read' });
      const latest = metadataRef.current?.grant;
      const latestDeadline = latest?.grantId === currentGrant.grantId ? deadlineForGrant(latest) : null;
      const stillLive = latest?.status === 'active' && latest.grantId === currentGrant.grantId
        && latestDeadline !== null && performance.now() < latestDeadline;
      if (!stillLive && latest?.grantId === currentGrant.grantId && latest.status === 'active' && latestDeadline !== null) {
        expireLocalGrant(latest.grantId, latestDeadline);
      }
      if (!receipt || sequence !== readSequence.current || !stillLive) return;
      setReadReceipt(receipt);
    } catch (error) {
      if (sequence === readSequence.current) setReadError(error.message || '读取失败，可显式重试');
    } finally {
      if (readInFlight.current === sequence) {
        readInFlight.current = null;
        setReading(false);
      }
    }
  };

  const revoke = async () => {
    if (!grant || grant.status !== 'active') return;
    readSequence.current += 1;
    readInFlight.current = null;
    setReading(false);
    setReadReceipt(null);
    setReadError('');
    await onRevoke({ grantId: grant.grantId });
  };

  const status = !grant ? '无活动演练授权' : grant.status === 'active' && isActive ? '演练授权有效' : grant.status === 'revoked' ? '已撤销' : '已到期';
  return <section className="synthetic-read-panel" aria-label="合成资料只读授权演练">
    <div className="synthetic-read-heading"><div><p className="eyebrow">仅合成数据</p><h3>单项目短期只读授权演练</h3></div><span className="status-pill">{status}</span></div>
    <p className="synthetic-read-note">{preview ? '合成预览在浏览器内存模拟；' : 'Host 合成 broker 在进程内模拟；'}不读取磁盘，不连接真实档案或路径。此流程只演示一次、最多 5 分钟的单项目逐文件只读范围，不是实际授权或隔离证明；Host 重启后授权失效。</p>
    <div className="synthetic-read-project"><b>项目：{metadata?.project?.name ?? SYNTHETIC_READ_PROJECT.name}</b><small>固定项目 ID：<code>{metadata?.project?.id ?? SYNTHETIC_READ_PROJECT.id}</code></small></div>
    <fieldset className="synthetic-read-files" disabled={busy}>
      <legend>选择本次允许读取的固定文件（至少一项）</legend>
      {SYNTHETIC_READ_RESOURCES.map((resource) => {
        const listed = metadata?.resources?.find((item) => item.id === resource.id);
        const included = allowedIds.has(resource.id);
        return <div className="synthetic-read-file" key={resource.id}>
          <label><input type="checkbox" checked={selected.includes(resource.id)} onChange={(event) => setSelectedResource(resource.id, event.target.checked)} />
            <span><b>{resource.name}</b><small>{listed?.sensitivity ?? resource.sensitivity} · SHA-256 {listed?.sha256 ?? '—'}</small></span>
          </label>
          {included ? <button className="button" type="button" disabled={busy || reading || !isActive} onClick={() => { void read(resource.id); }}>{reading ? '读取中…' : '读取这个合成文件'}</button>
            : grant ? <small>{grant.status === 'active' && isActive ? '本次未授权' : '未授权'}</small> : null}
        </div>;
      })}
    </fieldset>
    <div className="synthetic-read-actions">
      <button className="button button-primary" type="button" disabled={busy || reading || !selected.length} onClick={() => { void issue(); }}>{grant?.status === 'active' && isActive ? '替换并发放本次范围' : '发放所选文件的 5 分钟演练范围'}</button>
      {grant?.status === 'active' && isActive && <button className="button" type="button" disabled={busy} onClick={() => { void revoke(); }}>撤销本次范围</button>}
      {grant && <small>范围：{grant.resourceIds.map((id) => SYNTHETIC_READ_RESOURCES.find((item) => item.id === id)?.name ?? id).join('、')} · 仅 read · 到期 {new Date(grant.expiresAt).toLocaleTimeString()}</small>}
    </div>
    {reading && <p role="status">正在读取固定合成样例…</p>}
    {readError && <p role="alert">读取失败：{readError}；可显式重试。</p>}
    {canShowRead && <div className="synthetic-read-result" role="status">
      <b>显式读取回执：{SYNTHETIC_READ_RESOURCES.find((item) => item.id === readReceipt.resourceId)?.name}</b>
      <small>授权 {readReceipt.grantId} · 内容 SHA-256 {readReceipt.contentSha256} · 固定样例前后摘要一致</small>
      <pre>{readReceipt.content}</pre>
    </div>}
  </section>;
}

export function SyntheticOfflineTransportPanel({
  state,
  preview = false,
  busy,
  onRun
}) {
  const [contractReviewed, setContractReviewed] = useState(false);
  const [failure, setFailure] = useState("");
  const receipt = state?.latestReceipt ?? null;
  const run = async () => {
    if (!contractReviewed) return;
    setFailure("");
    const result = await onRun(buildSyntheticOfflineInput());
    if (!result?.latestReceipt) {
      setFailure("没有收到安全模拟回执；未显示原始响应或异常内容。");
      return;
    }
  };
  return <section className="synthetic-offline-trial" aria-label="合成离线模型发送演练">
  {<div className="synthetic-offline-heading">
    {<div>
      {<p className="eyebrow">仅进程内模拟传输</p>}
      {<h3>合成输入离线发送演练</h3>}
    </div>}
    {<span className="status-pill">{receipt ? "已模拟" : "未发送"}</span>}
  </div>}
  {<p className="synthetic-offline-note">
    {preview ? "合成预览在浏览器内存执行；" : "Host 在进程内执行模拟传输；"}
    {"只使用固定合成提示和合成合同，不读取 B04 的 provider/model/金额输入或保存记录。真实 provider、会话、费用和外发均未发生。"}
  </p>}
  {<div className="synthetic-offline-contract">
    {<div>
      {<small>{"演练 Provider ID"}</small>}
      {<code>{SYNTHETIC_OFFLINE_CONTRACT.providerId}</code>}
    </div>}
    {<div>
      {<small>示例供应方（虚构）</small>}
      {<b>{SYNTHETIC_OFFLINE_CONTRACT.supplier}</b>}
    </div>}
    {<div>
      {<small>收费策略（仅示例）</small>}
      {<span>{SYNTHETIC_OFFLINE_CONTRACT.chargePolicy}</span>}
    </div>}
    {<div>
      {<small>保留策略（两层）</small>}
      {<span>{SYNTHETIC_OFFLINE_CONTRACT.retentionPolicy}</span>}
    </div>}
  </div>}
  {<div className="synthetic-offline-prompt">
    {<b>
      {"固定 Prompt ID · "}
      {MODEL_TRIAL_PROMPT_ID}
    </b>}
    {<code>{MODEL_TRIAL_PROMPT}</code>}
  </div>}
  {<p className="synthetic-offline-note">本合同适用范围仅限合成预检。真实服务及发送须单独审批。正式凭据由用户在获批服务本地配置；插件不提供凭据输入。</p>}
  {<label className="synthetic-offline-confirm">{<input type="checkbox" checked={contractReviewed} disabled={busy} onChange={event => setContractReviewed(event.target.checked)} />}我已核对：这是合成演练合同，不是服务选择或真实发送批准。</label>}
  {<button className="button button-primary" type="button" disabled={busy || !contractReviewed} onClick={() => {
      void run();
    }}>{"执行离线预检（模拟 1 次）"}</button>}
  {failure && <p className="synthetic-offline-error" role="status">{failure}</p>}
  {receipt && <div className="synthetic-offline-receipt" role="status">
    {<b>
      {"安全模拟回执 · "}
      {receipt.id}
    </b>}
    {<span>模拟发送：{receipt.simulatedRequestCount}{" 次 · 实际请求："}{receipt.actualRequestCount}{" 次 · 真实服务已触达：否"}</span>}
    {<span>Provider：{receipt.providerId}{" · Prompt："}{receipt.promptId}</span>}
    {<span>{receipt.summary}</span>}
  </div>}
</section>;
}
export function SyntheticArchiveDrillPanel({
  drill = null,
  preview = false,
  busy,
  onStart,
  onReview,
  onConfirm,
  onRollback,
  onRefresh = () => {}
}) {
  const [writeConfirmed, setWriteConfirmed] = useState(false);
  const [rollbackConfirmed, setRollbackConfirmed] = useState(false);
  useEffect(() => {
    setWriteConfirmed(false);
    setRollbackConfirmed(false);
  }, [drill?.id, drill?.status]);
  const statusLabels = {
    proposed: "待合成规则审查",
    reviewed: "待逐项确认",
    write_failed: "写入未完成，可按原基线重试",
    write_readback_failed: "写入后读回未确认",
    written: "已写入并读回",
    rollback_readback_failed: "回滚后读回未确认",
    rolled_back: "已恢复并读回",
    recovery_read_only: "中断记录 · 只读核对"
  };
  const startBlocked = drill && ["write_failed", "write_readback_failed", "written", "rollback_readback_failed"].includes(drill.status);
  const canConfirm = drill && ["reviewed", "write_failed", "write_readback_failed"].includes(drill.status);
  const canRollback = drill && ["written", "write_readback_failed", "rollback_readback_failed"].includes(drill.status);
  const review = () => onReview({
    id: drill.id,
    proposalDigest: drill.proposalDigest
  });
  const confirm = () => onConfirm({
    id: drill.id,
    proposalDigest: drill.proposalDigest,
    confirmed: true
  });
  const rollback = () => onRollback({
    id: drill.id,
    proposalDigest: drill.proposalDigest,
    confirmed: true
  });
  return <section className="archive-drill" aria-label="合成档案写回演练">
  {<div className="archive-drill-heading">
    {<div>
      {<p className="eyebrow">临时合成文件</p>}
      {<h3>合成档案写回演练</h3>}
    </div>}
    {<span className="status-pill">{drill ? statusLabels[drill.status] ?? drill.status : "尚未开始"}</span>}
  </div>}
  {<p className="archive-drill-note">
    {preview ? "合成预览只在内存中模拟，不写文件系统。" : "Host 只在私有临时目录创建固定 Markdown 样例。"}
    {"仅处理程序生成的 "}
    {<code>{SYNTHETIC_ARCHIVE_FILE}</code>}
    {"，没有路径或正文输入，不访问真实档案。Host 重启后旧批准失效；只读核对未完成操作。重建样例会使旧提案失效。"}
  </p>}
  {!drill && <button className="button button-primary" type="button" disabled={busy} onClick={onStart}>生成固定合成样例</button>}
  {drill && <>
    {<div className="archive-drill-versions">
      {<span>
        {"原文 SHA-256："}
        {<code>{drill.baselineDigest}</code>}
      </span>}
      {<span>
        {"提案 SHA-256："}
        {<code>{drill.proposalDigest}</code>}
      </span>}
      {drill.backupDigest ? <span>
        {"备份 SHA-256："}
        {<code>{drill.backupDigest}</code>}
      </span> : null}
      {drill.writtenDigest ? <span>
        {"写后读回 SHA-256："}
        {<code>{drill.writtenDigest}</code>}
      </span> : null}
      {drill.rollbackDigest ? <span>
        {"回滚读回 SHA-256："}
        {<code>{drill.rollbackDigest}</code>}
      </span> : null}
    </div>}
    {<details className="archive-drill-document">
      {<summary>查看固定原文</summary>}
      {<pre>{drill.baselineText}</pre>}
    </details>}
    {<details className="archive-drill-document">
      {<summary>查看固定候选版本</summary>}
      {<pre>{drill.proposalText}</pre>}
    </details>}
    {<div className="archive-drill-diff">
      {<b>精确提案差异</b>}
      {<pre>{drill.diff}</pre>}
    </div>}
    {drill.review && <div className="archive-drill-review" role="status">
      {<b>合成规则审查：{drill.review.label}</b>}
      {<span>{drill.review.note}</span>}
      {<span>
        {"绑定提案 SHA-256："}
        {drill.review.proposalDigest}
      </span>}
    </div>}
    {drill.writeError && <p className="archive-drill-error" role="status">{drill.writeError}</p>}
    {drill.rollbackError && <p className="archive-drill-error" role="status">{drill.rollbackError}</p>}
    {drill.status === "recovery_read_only" && ["writer-active", "writer-state-unknown"].includes(drill.recoveryOutcome)
      && <button className="button" type="button" disabled={busy} onClick={onRefresh}>重新读取恢复状态</button>}
    {drill.status === "proposed" && <button className="button" type="button" disabled={busy} onClick={review}>运行合成规则审查</button>}
    {canConfirm && <div className="archive-drill-confirmation">
      {<label>
        {<input type="checkbox" disabled={busy} checked={writeConfirmed} onChange={event => setWriteConfirmed(event.target.checked)} />}
        {drill.status === "write_readback_failed" ? "我确认重新读取这个固定样例，只在读回内容匹配提案时更新状态。" : "我确认只写入这个固定临时合成样例；这不是正式档案确认或授权。"}
      </label>}
      {<button className="button button-primary" type="button" disabled={busy || !writeConfirmed} onClick={confirm}>{drill.status === "write_readback_failed" ? "重新核对写入结果" : drill.status === "write_failed" ? "基线仍匹配，重试合成写入" : "确认写入这个合成样例"}</button>}
    </div>}
    {canRollback && <div className="archive-drill-confirmation">
      {<label>
        {<input type="checkbox" disabled={busy} checked={rollbackConfirmed} onChange={event => setRollbackConfirmed(event.target.checked)} />}
        {drill.status === "rollback_readback_failed" ? "我确认重新读取当前样例；仅当它匹配原文基线时完成回滚核对。" : "我确认仅在当前文件仍匹配提案版本时恢复备份。"}
      </label>}
      {<button className="button" type="button" disabled={busy || !rollbackConfirmed} onClick={rollback}>{drill.status === "rollback_readback_failed" ? "重试核对回滚结果" : "冲突检查并回滚"}</button>}
    </div>}
    {!startBlocked && <button className="button" type="button" disabled={busy} onClick={onStart}>{drill.status === "recovery_read_only" ? "开始新合成演练（旧样例与备份保留）" : "重建样例（旧提案失效）"}</button>}
    {<p className="archive-drill-note">页面中的“合成规则审查”是程序对固定文本的测试标记，不是独立真人审查；复核后还需本次显式确认。写入前保存原文备份，写入和回滚均读回核对；文件发生变化时拒绝覆盖。</p>}
  </>}
</section>;
}
