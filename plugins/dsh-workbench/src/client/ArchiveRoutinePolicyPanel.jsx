import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const MAX_ATTEMPTS = 20;
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const SECTION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function localDateTime(value) {
  const date = new Date(value);
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

export function policyStatus(policy) {
  if (policy.revokedAt) return '已撤销';
  if (!Number.isFinite(Date.parse(policy.expiresAt)) || Date.parse(policy.expiresAt) <= Date.now()) return '已过期';
  if (policy.attempts >= policy.maxAttempts) return '次数已用完';
  return '生效中';
}

function findRoutineSections(text) {
  if (typeof text !== 'string') return [];
  const sections = [];
  const marker = /<!-- archive-routine:([a-z0-9][a-z0-9-]{0,39}):begin -->/g;
  for (const match of text.matchAll(marker)) {
    const sectionId = match[1];
    const start = match[0];
    const end = `<!-- archive-routine:${sectionId}:end -->`;
    const endAt = text.indexOf(end, match.index + start.length);
    if (!SECTION_ID.test(sectionId) || endAt < 0
      || text.indexOf(start, match.index + start.length) !== -1
      || text.indexOf(end, endAt + end.length) !== -1) continue;
    sections.push({ sectionId, label: sectionId });
  }
  return sections;
}

export function routineProofFromOwnerView(ownerView, projectName) {
  if (!ownerView || ownerView.status !== 'written' || ownerView.currentMatchesProposal !== true
    || typeof ownerView.id !== 'string' || typeof ownerView.proposalDigest !== 'string'
    || typeof ownerView.archiveBindingId !== 'string' || typeof ownerView.relativePath !== 'string'
    || !ownerView.relativePath.endsWith('.md') || typeof projectName !== 'string' || !projectName.trim()) return null;
  const sections = findRoutineSections(ownerView.proposalText);
  if (sections.length === 0) return null;
  return { proposalId: ownerView.id, proposalDigest: ownerView.proposalDigest,
    projectName, bindingId: ownerView.archiveBindingId, relativePath: ownerView.relativePath,
    ...(ownerView.writeGrant?.assurance === 'cooperative' ? { assurance: 'cooperative',
      scopeVersion: ownerView.writeGrant.scopeVersion, scopeDigest: ownerView.writeGrant.scopeDigest } : { assurance: 'strong' }),
    status: ownerView.status, currentReadbackMatch: ownerView.currentMatchesProposal, proposalText: ownerView.proposalText, sections };
}

export function routinePolicyIssueInput(proof, sectionId, expiresAt, maxAttempts) {
  return { proposalId: proof.proposalId, sectionId, expiresAt, maxAttempts, assurance: proof.assurance,
    ...(proof.assurance === 'cooperative' ? { scopeVersion: proof.scopeVersion, scopeDigest: proof.scopeDigest } : {}) };
}

export function routinePolicyRevokeInput(policy) {
  return { policyId: policy.policyId };
}

export async function listRoutinePolicyMetadata(adapter, projectName) {
  const next = await adapter.listArchiveRoutineWriterPolicies({ projectName });
  if (!Array.isArray(next)) throw new Error('授权列表读回结果无效');
  return next;
}

export function issueRoutinePolicy(adapter, proof, sectionId, expiresAt, maxAttempts) {
  return adapter.issueArchiveRoutineWriterPolicy(routinePolicyIssueInput(proof, sectionId, expiresAt, maxAttempts));
}

export function revokeRoutinePolicy(adapter, policy) {
  return adapter.revokeArchiveRoutineWriterPolicy(routinePolicyRevokeInput(policy));
}

export function shouldShowArchiveMaintenancePanel(sourceAccepted, proposals) {
  return sourceAccepted === true || (Array.isArray(proposals) && proposals.length > 0);
}

export function ArchiveRoutinePolicyPanel({ projectName, ownerView, adapter }) {
  const adapterReady = Boolean(adapter && typeof adapter.listArchiveRoutineWriterPolicies === 'function'
    && typeof adapter.issueArchiveRoutineWriterPolicy === 'function'
    && typeof adapter.revokeArchiveRoutineWriterPolicy === 'function');
  const proof = useMemo(() => routineProofFromOwnerView(ownerView, projectName), [ownerView, projectName]);
  const bindingId = ownerView?.archiveBindingId ?? null;
  const [opened, setOpened] = useState(false);
  const [read, setRead] = useState(null);
  const [sectionId, setSectionId] = useState('');
  const [expiresAt, setExpiresAt] = useState(() => localDateTime(Date.now() + 7 * 24 * 60 * 60 * 1000));
  const [maxAttempts, setMaxAttempts] = useState(1);
  const inFlight = useRef(null);
  const scope = useMemo(() => ({ adapter, projectName }), [adapter, projectName, bindingId]);
  const currentRead = read?.scope === scope ? read : null;
  const policies = currentRead?.policies;
  const error = currentRead?.error;
  const notice = currentRead?.notice;
  const busy = opened && (!currentRead || currentRead.pending);
  const canMutate = opened && Boolean(policies) && !error && !busy;
  const sections = proof?.sections ?? [];
  const proofUsable = proof?.status === 'written' && proof.currentReadbackMatch === true
    && proof.proposalId && proof.proposalDigest && proof.projectName === projectName && proof.bindingId === bindingId
    && sections.length > 0 && (proof.assurance !== 'cooperative' || (proof.scopeVersion === 1 && /^[a-f0-9]{64}$/.test(proof.scopeDigest ?? '')));
  const scopedPolicies = (policies ?? []).filter((policy) => policy.projectName === projectName && policy.bindingId === bindingId)
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
  const now = Date.now();
  const expiryMs = Date.parse(expiresAt);
  const expiryValid = Number.isFinite(expiryMs) && expiryMs > now && expiryMs <= now + MAX_LIFETIME_MS;

  const readPolicies = useCallback(async (action, verify) => {
    if (inFlight.current?.scope === scope) return;
    const operation = { scope };
    inFlight.current = operation;
    setRead({ scope, pending: true });
    let result;
    let actionError;
    try { if (action) result = await action(); }
    catch (reason) { actionError = reason; }
    if (inFlight.current !== operation) return;

    let next;
    let confirmed = false;
    let error;
    try {
      next = await listRoutinePolicyMetadata(scope.adapter, scope.projectName);
      confirmed = Boolean(action && verify(result, next));
    } catch (reason) { error = reason?.message ?? '读取授权列表失败'; }
    if (inFlight.current !== operation) return;
    inFlight.current = null;
    if (!error && action && !confirmed) error = actionError?.message ?? '操作结果尚未从授权列表确认';
    setRead({ scope, policies: next, error, notice: confirmed ? '已从服务读回最新授权状态' : null });
  }, [scope]);

  useEffect(() => () => {
    if (inFlight.current?.scope === scope) inFlight.current = null;
  }, [scope]);
  useEffect(() => {
    if (opened && adapterReady) void readPolicies();
  }, [opened, adapterReady, readPolicies]);

  useEffect(() => {
    setSectionId(proofUsable ? sections[0]?.sectionId ?? '' : '');
  }, [proof?.proposalId, proof?.proposalDigest, proofUsable]);

  const issue = () => canMutate && readPolicies(() => issueRoutinePolicy(adapter, proof, sectionId, new Date(expiryMs).toISOString(), maxAttempts),
    (result, next) => typeof result?.policyId === 'string' && next.some((policy) => policy.policyId === result.policyId
      && policy.projectName === projectName && policy.bindingId === bindingId && policy.relativePath === proof?.relativePath
      && policy.sectionId === sectionId && policy.proofProposalId === proof?.proposalId
      && policy.proofProposalDigest === proof?.proposalDigest && policyStatus(policy) === '生效中'));

  const revoke = (policy) => canMutate && readPolicies(() => revokeRoutinePolicy(adapter, policy),
    (_result, next) => next.some((item) => item.policyId === policy.policyId && item.projectName === projectName
      && item.bindingId === bindingId && Boolean(item.revokedAt)));

  const maxExpiry = localDateTime(now + MAX_LIFETIME_MS);
  const minExpiry = localDateTime(now + 60_000);

  if (!adapterReady) return null;

  return <details className="team-workflow-details archive-routine-policy-panel wb-ui-surface" onToggle={(event) => {
    if (event.target !== event.currentTarget) return;
    const next = event.currentTarget.open;
    if (next && !inFlight.current) setRead(null);
    setOpened(next);
  }}>
    <summary>例行写回授权</summary>
    <p>授权只适用于此处已加载且当前读回一致的提案、指定路径和标记区块。后续每次写回仍需独立 Agent 审查；失败或结果未知也可能占用尝试次数。</p>
    {proof?.assurance === 'cooperative' && <p>此例行授权继承 cooperative 范围；每次实际写回仍需新的 Owner确认、独立审查和绑定当前提案的预检。它不防同UID恶意进程或不遵守应用协议的编辑程序。</p>}
    {busy && <p role="status">正在读取或更新授权…</p>}
    {error && <p role="alert">操作失败或状态未确认：{error}</p>}
    {error && <button className="button" type="button" disabled={busy} onClick={() => void readPolicies()}>重新读取授权</button>}
    {notice && <p role="status">{notice}</p>}
    {!proofUsable && <p>当前 Owner 视图不是已写入且读回一致的提案，不能据此签发例行授权。</p>}
    {proofUsable && <section>
      <p><b>授权证明：</b>{proof.projectName} · <code>{proof.relativePath}</code></p>
      <details><summary>查看绑定与摘要</summary><p>档案绑定 <code>{proof.bindingId}</code> · 提案 <code>{proof.proposalId}</code> · 摘要 <code>{proof.proposalDigest}</code></p></details>
      <label>授权区块<select value={sectionId} disabled={!canMutate} onChange={(event) => setSectionId(event.target.value)}>
        {sections.map((section) => <option key={section.sectionId} value={section.sectionId}>{section.label}</option>)}
      </select></label>
      <label>授权期限<input type="datetime-local" value={expiresAt} min={minExpiry} max={maxExpiry} disabled={!canMutate}
        onChange={(event) => setExpiresAt(event.target.value)} /></label>
      <label>最多尝试次数<input type="number" min="1" max={MAX_ATTEMPTS} step="1" value={maxAttempts} disabled={!canMutate}
        onChange={(event) => setMaxAttempts(Number(event.target.value))} /></label>
      <button className="button button-primary" type="button" disabled={!canMutate || !sectionId || !expiryValid
        || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS}
        onClick={() => void issue()}>授予此范围的例行授权</button>
    </section>}
    {scopedPolicies.length > 0 && <section>
      <h4>已记录授权</h4>
      {scopedPolicies.map((policy) => {
        const status = policyStatus(policy);
        return <div key={policy.policyId}>
          <p><b>{policy.relativePath}</b> · 区块 {policy.sectionId} · {status}</p>
          <p>期限 {policy.expiresAt} · 已尝试 {policy.attempts}/{policy.maxAttempts}</p>
          <details><summary>查看绑定与证明摘要</summary><p>项目 {policy.projectName} · 档案绑定 <code>{policy.bindingId}</code> · 证明 <code>{policy.proofProposalId}</code> · 摘要 <code>{policy.proofProposalDigest}</code></p></details>
          {!policy.revokedAt && status !== '已过期' && <button className="button" type="button" disabled={!canMutate}
            onClick={() => void revoke(policy)}>撤销授权</button>}
        </div>;
      })}
    </section>}
    {policies && !error && scopedPolicies.length === 0 && <p>此项目和档案绑定下尚无授权；已过期授权不会开放新的尝试。</p>}
  </details>;
}
