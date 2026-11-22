import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

import { createArchiveMaintenanceService } from '../src/host/archive-maintenance.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { archiveChangePreview } from '../src/host/archive-change-preview.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../src/shared/default-organization.mjs';

const temporary = [];
const databases = [];
const RELATIVE_PATH = '02-项目档案/合成项目/说明.md';
const BINDING_ID = 'isolated-binding';
const SOURCE_ID = 'accepted-source-handoff';
const MAINTENANCE_ID = 'pending-maintenance-handoff';
const REVIEW_ID = 'pending-independent-review-handoff';
const BASELINE = '# 合成档案\n原始版本\n';
const PROPOSAL = '# 合成档案\n已审阅的更新\n';

function hash(text) { return createHash('sha256').update(text, 'utf8').digest('hex'); }

async function fixture({ accepted = true, authorized = true, cooperative = false, strongWriter = true, resolveBaselineReceipt = null } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-maintenance-'));
  temporary.push(root);
  const target = path.join(root, ...RELATIVE_PATH.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, BASELINE, 'utf8');
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('CREATE TABLE archive_workspace_card_links(card_id TEXT NOT NULL, rel_path TEXT NOT NULL, PRIMARY KEY(card_id,rel_path)); CREATE TABLE workbench_agent_profiles(agent_id TEXT PRIMARY KEY, config_json TEXT NOT NULL); CREATE TABLE workbench_cards(id TEXT PRIMARY KEY, project_name TEXT, deleted_at TEXT); CREATE TABLE archive_workspace_location(id INTEGER PRIMARY KEY,root_dev TEXT,root_ino TEXT,binding_id TEXT)');
  const rootStat = await fs.stat(root, { bigint: true });
  db.prepare('INSERT INTO archive_workspace_location(id,root_dev,root_ino,binding_id) VALUES(1,?,?,?)').run(String(rootStat.dev), String(rootStat.ino), BINDING_ID);
  db.prepare('INSERT INTO workbench_cards(id,project_name,deleted_at) VALUES(?,?,NULL)').run('maintenance-card', '合成项目');
  db.prepare('INSERT INTO archive_workspace_card_links(card_id,rel_path) VALUES(?,?)').run('maintenance-card', RELATIVE_PATH);
  db.prepare('INSERT INTO workbench_agent_profiles(agent_id,config_json) VALUES(?,?)').run(DEFAULT_ARCHIVE_AGENT_ID, JSON.stringify({ archiveGrants: authorized ? [{ archiveBindingId: BINDING_ID, path: '02-项目档案/合成项目', operations: ['read'] }] : [] }));
  const sourceHandoff = {
    id: SOURCE_ID, agentId: 'source-agent', cardId: 'source-card', goal: '只处理合成档案任务',
    snapshot: { card: { projectName: '合成项目' } }, execution: { status: 'completed' },
  };
  const maintenanceHandoff = {
    id: MAINTENANCE_ID, agentId: DEFAULT_ARCHIVE_AGENT_ID, cardId: 'maintenance-card', goal: '在授权目录读取合成 Markdown',
    snapshot: { card: { projectName: '合成项目' } }, execution: { status: 'pending', queue: null },
  };
  const reviewHandoff = { id: REVIEW_ID, agentId: 'review-agent', cardId: 'review-card', snapshot: { card: { projectName: '合成项目' } }, execution: { status: 'running', sessionId: 'review-session', requestId: 'review-request', result: null } };
  const extraReviewHandoffs = new Map();
  let reviewStatus = accepted ? 'accepted' : 'rejected';
  let reviewDigest = 'a'.repeat(64);
  let activeReviewActor = { employeeId: 'review-agent', taskId: REVIEW_ID, handoffId: REVIEW_ID, sessionId: 'review-session' };
  const store = {
    db,
    transaction: WorkbenchStore.prototype.transaction,
    getHandoff(id) { return id === SOURCE_ID ? sourceHandoff : id === MAINTENANCE_ID ? maintenanceHandoff : id === REVIEW_ID ? reviewHandoff : extraReviewHandoffs.get(id) ?? null; },
    listAgents() { return [{ id: 'source-agent', status: 'enabled' }, { id: DEFAULT_ARCHIVE_AGENT_ID, status: 'enabled' }, { id: 'review-agent', status: 'enabled' }]; },
    listReviewRequests() { return [
      { handoffId: SOURCE_ID, status: reviewStatus, resultBinding: 'current', resultDigest: reviewDigest },
      ...[reviewHandoff, ...extraReviewHandoffs.values()].filter((item) => item.execution.status === 'completed')
        .map((item) => ({ handoffId: item.id, status: 'accepted', resultBinding: 'current', resultDigest: hash(JSON.stringify(item.execution.result)) })),
    ]; },
    getAgentSessionState({ employeeId, taskId }) {
      const reviewerHandoff = taskId === REVIEW_ID ? reviewHandoff : extraReviewHandoffs.get(taskId);
      if (employeeId === 'review-agent' && reviewerHandoff) return [{ employeeId, taskId, handoffId: taskId,
        sessionId: reviewerHandoff.execution.sessionId, isCurrent: true, bindingVersion: 1 }];
      return [];
    },
    setReview(status, resultDigest = reviewDigest) { reviewStatus = status; reviewDigest = resultDigest; },
    addReviewHandoff(id) {
      const handoff = { id, agentId: 'review-agent', cardId: 'review-card', snapshot: { card: { projectName: '合成项目' } },
        execution: { status: 'running', sessionId: `${id}-session`, requestId: `${id}-request`, result: null } };
      extraReviewHandoffs.set(id, handoff);
      activeReviewActor = { employeeId: 'review-agent', taskId: id, handoffId: id, sessionId: handoff.execution.sessionId };
      return handoff;
    },
  };
  const archiveWorkspace = {
    getArchiveLocation: vi.fn(async () => ({ identityValid: true, bindingId: BINDING_ID, root })),
    readArchiveDocument: vi.fn(async (relativePath) => ({ relativePath, text: await fs.readFile(target, 'utf8'), truncated: false })),
  };
  const readTaskArchive = vi.fn(async ({ handoffId, relativePath }) => {
    if (!authorized || handoffId !== MAINTENANCE_ID || relativePath !== RELATIVE_PATH) throw new Error('task-scoped-archive-read-denied');
    return { relativePath, text: await fs.readFile(target, 'utf8'), truncated: false, bindingId: BINDING_ID };
  });
  const writeGuarded = vi.fn(async ({ bindingId, relativePath, expectedDigest, proposalDigest, content }) => {
    if (bindingId !== BINDING_ID || relativePath !== RELATIVE_PATH) throw new Error('writer-scope-mismatch');
    const current = await fs.readFile(target, 'utf8');
    if (hash(current) !== expectedDigest) throw new Error('writer-stale-baseline');
    if (hash(content) !== proposalDigest) throw new Error('writer-proposal-digest-mismatch');
    await fs.writeFile(target, content, 'utf8');
    return { bindingId, relativePath, baselineDigest: expectedDigest, proposalDigest };
  });
  const resolveReviewActor = () => activeReviewActor;
  const authorizeRoutinePolicyOwner = vi.fn(({ action }) => ({ authorized: true, authorizationRef: `synthetic-owner:${action}:grant-1` }));
  const authorizeRoutinePolicyUse = vi.fn(({ action }) => ['list', 'apply'].includes(action));
  const writeCooperative = vi.fn(async (input) => {
    await fs.writeFile(target, input.content, 'utf8');
    return { scopeVersion: input.scopeVersion, assurance: input.assurance, scopeDigest: input.scopeDigest,
      bindingId: input.bindingId, relativePath: input.relativePath, baselineDigest: input.baselineDigest,
      proposalDigest: input.proposalDigest, originalTargetDev: input.targetDev, originalTargetIno: input.targetIno,
      metadataDigest: input.metadataDigest };
  });
  writeCooperative.preflight = vi.fn(async (scope) => ({ ...scope, noReplaceVerified: true,
    targetDev: '10', targetIno: '20', metadataDigest: 'b'.repeat(64) }));
  writeCooperative.verify = vi.fn(async (scope) => ({ ...scope, verified: true }));
  writeCooperative.recover = vi.fn(async (scope) => ({ ...scope, recovered: true }));
  const service = createArchiveMaintenanceService({ store, archiveWorkspace, readTaskArchive, resolveReviewActor,
    writeGuarded: strongWriter ? writeGuarded : null, writeCooperative: cooperative ? writeCooperative : null,
    authorizeRoutinePolicyOwner, authorizeRoutinePolicyUse, resolveBaselineReceipt });
  return { root, target, db, store, archiveWorkspace, readTaskArchive, writeGuarded, service, sourceHandoff,
    maintenanceHandoff, reviewHandoff, authorizeRoutinePolicyOwner, authorizeRoutinePolicyUse, writeCooperative };
}

async function approveProposal(f, proposal, service = f.service) {
  service.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID });
  await service.readIndependentReviewPacket({ proposalId: proposal.id });
  f.reviewHandoff.execution = { status: 'completed', sessionId: 'review-session', requestId: 'review-request', completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved', notes: '合成独立复核证据' }) } };
  await service.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID, decision: 'approved' });
  service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved' });
}

async function approveCooperativeProposal(f, proposal, service = f.service, reviewSuffix = '') {
  const grant = await service.prepareCooperativeWriteGrant({ id: proposal.id, assurance: 'cooperative', confirmed: true });
  service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved',
    assurance: grant.assurance, scopeVersion: grant.scopeVersion, scopeDigest: grant.scopeDigest });
  const reviewId = reviewSuffix ? `${REVIEW_ID}-${reviewSuffix}` : REVIEW_ID;
  if (reviewSuffix) f.store.addReviewHandoff(reviewId);
  const handoff = reviewSuffix ? f.store.getHandoff(reviewId) : f.reviewHandoff;
  handoff.execution.status = 'running';
  service.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: reviewId });
  await service.readIndependentReviewPacket({ proposalId: proposal.id });
  handoff.execution = { status: 'completed', sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
    completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal.id,
      proposalDigest: proposal.proposalDigest, decision: 'approved', notes: '合作授权范围复核', scopeVersion: grant.scopeVersion,
      assurance: grant.assurance, scopeDigest: grant.scopeDigest }) } };
  await service.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest,
    reviewHandoffId: reviewId, decision: 'approved' });
  return grant;
}

async function independentlyApproveProposal(f, proposal, handoff = f.reviewHandoff, service = f.service) {
  handoff.execution.status = 'running';
  service.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: handoff.id });
  await service.readIndependentReviewPacket({ proposalId: proposal.id });
  handoff.execution = { status: 'completed', sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
    completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved', notes: '合成独立复核证据' }) } };
  await service.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: handoff.id, decision: 'approved' });
}

async function issueRoutinePolicy(f) {
  const initial = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n旧状态\n<!-- archive-routine:status:end -->\n结尾\n';
  const proofText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n已确认状态\n<!-- archive-routine:status:end -->\n结尾\n';
  await fs.writeFile(f.target, initial, 'utf8');
  const proof = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
    relativePath: RELATIVE_PATH, proposalText: proofText });
  await approveProposal(f, proof);
  await f.service.applyProposal({ id: proof.id, proposalDigest: proof.proposalDigest, confirmed: true });
  return f.service.issueRoutineWriterPolicy({ proposalId: proof.id, sectionId: 'status',
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), maxAttempts: 2 });
}

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  for (const root of temporary.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('preview archive maintenance proposals', () => {
  it('lists only the selected source summaries in one query without opening archive documents', async () => {
    const f = await fixture();
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    const seed = f.db.prepare(`INSERT INTO preview_archive_maintenance_proposals
      (id, source_kind, source_id, source_digest, checkpoint_version, maintenance_handoff_id, archive_binding_id,
        relative_path, baseline_digest, proposal_digest, proposal_text, status, created_at, updated_at)
      SELECT ?, source_kind, ?, source_digest, checkpoint_version, maintenance_handoff_id, archive_binding_id,
        relative_path, baseline_digest, proposal_digest, proposal_text, status, ?, updated_at
      FROM preview_archive_maintenance_proposals WHERE id=?`);
    const historyIds = Array.from({ length: 23 }, (_, index) => `fixture-history-${String(index).padStart(2, '0')}`);
    for (const id of [...historyIds].reverse()) seed.run(id, SOURCE_ID, '2000-01-01T00:00:00.000Z', proposal.id);
    seed.run('unrelated', 'different-source', '2000-01-01T00:00:00.000Z', proposal.id);
    const expected = [...historyIds, proposal.id].map(id => f.service.getSummary(id));
    f.archiveWorkspace.readArchiveDocument.mockClear();
    f.readTaskArchive.mockClear();
    const prepare = vi.spyOn(f.db, 'prepare');
    try {
      const summaries = f.service.listForSource(SOURCE_ID);
      expect(summaries).toEqual(expected);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(summaries[0]).not.toHaveProperty('proposalText');
      expect(f.archiveWorkspace.readArchiveDocument).not.toHaveBeenCalled();
      expect(f.readTaskArchive).not.toHaveBeenCalled();
      expect(f.service.listForSource('unknown-source')).toEqual([]);
    } finally { prepare.mockRestore(); }
  });

  it('limits stored change ranges and identifies newline-only changes', () => {
    expect(archiveChangePreview('same\r\n', 'same\n')).toEqual({ kind: 'line-endings' });
    const old = `# Header\n${'旧'.repeat(4500)}\n${'旧行\n'.repeat(44)}last\n`;
    const change = archiveChangePreview(old, '# Header\n新行\nlast\n');
    expect(change).toMatchObject({ kind: 'lines', startLine: 2, before: { count: 45, truncated: true },
      after: { count: 1, text: '新行', truncated: false } });
    expect(change.before.text.length).toBeLessThanOrEqual(4096);
  });

  it('binds an explicit drafting receipt to the original version and rejects source or baseline drift', async () => {
    const resolveBaselineReceipt = vi.fn(() => ({ contentDigest: hash(BASELINE) }));
    const f = await fixture({ resolveBaselineReceipt });
    Object.assign(f.maintenanceHandoff.execution, { status: 'running', sessionId: 'maintenance-session', requestId: 'maintenance-request' });
    const input = { sourceId: SOURCE_ID, sourceKind: 'handoff', sourceDigest: 'a'.repeat(64), maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: PROPOSAL, baselineReceiptId: 'baseline-receipt' };
    await expect(f.service.createProposal({ ...input, sourceDigest: 'f'.repeat(64) })).rejects.toThrow('archive-maintenance-source-not-currently-accepted');
    const saved = await f.service.createProposal(input);
    expect(resolveBaselineReceipt).toHaveBeenCalledWith({ handoffId: MAINTENANCE_ID, employeeId: DEFAULT_ARCHIVE_AGENT_ID,
      sessionId: 'maintenance-session', requestId: 'maintenance-request', relativePath: RELATIVE_PATH, bindingId: BINDING_ID,
      receiptId: 'baseline-receipt' });
    expect(saved).not.toHaveProperty('changePreview');
    await expect(f.service.getOwnerView(saved.id)).resolves.toMatchObject({ baselineReceiptId: 'baseline-receipt' });
    await fs.writeFile(f.target, '# 原文在拟稿后更新\n', 'utf8');
    await expect(f.service.createProposal(input)).rejects.toThrow('archive-maintenance-drafting-baseline-changed');
    resolveBaselineReceipt.mockReturnValue(null);
    await expect(f.service.createProposal(input)).rejects.toThrow('archive-maintenance-baseline-receipt-invalid');
    expect(f.service.listForSource(SOURCE_ID)).toHaveLength(1);
    expect(f.writeGuarded).not.toHaveBeenCalled();
  });

  it('keeps before and proposal text private until explicit owner view, then writes only through the guarded seam', async () => {
    const f = await fixture();
    const proposal = await f.service.createProposal({
      sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: PROPOSAL,
    });
    expect(f.service.listForSource(SOURCE_ID)).toEqual([proposal]);
    expect(proposal).toMatchObject({ status: 'proposed', relativePath: RELATIVE_PATH, baselineDigest: hash(BASELINE), proposalDigest: hash(PROPOSAL) });
    expect(proposal).not.toHaveProperty('baselineText');
    expect(f.archiveWorkspace.readArchiveDocument).toHaveBeenCalledWith(RELATIVE_PATH, null, BINDING_ID);
    expect(await fs.readFile(f.target, 'utf8')).toBe(BASELINE);
    const view = await f.service.getOwnerView(proposal.id);
    expect(view).toMatchObject({ baselineText: BASELINE, proposalText: PROPOSAL, currentMatchesBaseline: true,
      reviewReadiness: { owner: false, independentAgent: false },
      changePreview: { kind: 'lines', startLine: 2, before: { text: '原始版本' }, after: { text: '已审阅的更新' } } });
    await expect(f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: false })).rejects.toThrow('archive-maintenance-owner-confirmation-required');
    await approveProposal(f, proposal);
    await expect(f.service.getOwnerView(proposal.id)).resolves.toMatchObject({
      reviewReadiness: { owner: true, independentAgent: true }, reviewPacket: { currentDigest: hash(BASELINE) },
    });
    const apply = { id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true };
    const outcomes = await Promise.allSettled([f.service.applyProposal(apply), f.service.applyProposal(apply)]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toMatchObject([{ value: { status: 'written' } }]);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toMatchObject([{ reason: { message: 'archive-maintenance-proposal-stale' } }]);
    expect(await fs.readFile(f.target, 'utf8')).toBe(PROPOSAL);
    await expect(f.service.getOwnerView(proposal.id)).resolves.toMatchObject({
      currentMatchesProposal: true, baselineText: null, changePreview: view.changePreview,
      writeEvidence: { kind: 'verified-write', assurance: 'strong', readbackDigest: hash(PROPOSAL) },
    });
    await expect(f.service.applyProposal(apply)).rejects.toThrow('archive-maintenance-proposal-stale');
    expect(f.writeGuarded).toHaveBeenCalledTimes(1);
  });

  it('blocks ordinary apply when Owner rejects during the final async source read', async () => {
    const f = await fixture();
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    await approveProposal(f, proposal);
    const readDocument = f.archiveWorkspace.readArchiveDocument;
    f.archiveWorkspace.readArchiveDocument = vi.fn(async (...args) => {
      const result = await readDocument(...args);
      if (f.archiveWorkspace.readArchiveDocument.mock.calls.length === 1) {
        f.service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest,
          decision: 'rejected', note: '合成异步间隙否决' });
      }
      return result;
    });
    const writesBefore = f.writeGuarded.mock.calls.length;

    await expect(f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true }))
      .rejects.toThrow('archive-maintenance-owner-review-required');
    expect(f.writeGuarded).toHaveBeenCalledTimes(writesBefore);
    expect(f.service.getSummary(proposal.id).status).toBe('proposed');
    expect(f.service.getReviewEvidence(proposal.id).find((item) => item.reviewType === 'owner')?.decision).toBe('rejected');
    expect(await fs.readFile(f.target, 'utf8')).toBe(BASELINE);
  });

  it('issues a narrow routine policy from a written owner-reviewed proof and spends attempts without fake owner reviews', async () => {
    const f = await fixture();
    const initial = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n旧状态\n<!-- archive-routine:status:end -->\n结尾\n';
    const proofText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n已确认状态\n<!-- archive-routine:status:end -->\n结尾\n';
    await fs.writeFile(f.target, initial, 'utf8');
    const proof = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: proofText });
    await approveProposal(f, proof);
    expect((await f.service.applyProposal({ id: proof.id, proposalDigest: proof.proposalDigest, confirmed: true })).status).toBe('written');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const policy = await f.service.issueRoutineWriterPolicy({ proposalId: proof.id, sectionId: 'status', expiresAt, maxAttempts: 1 });
    expect(policy).toMatchObject({ projectName: '合成项目', bindingId: BINDING_ID, relativePath: RELATIVE_PATH,
      sectionId: 'status', proofProposalId: proof.id, proofProposalDigest: proof.proposalDigest, maxAttempts: 1, attempts: 0 });
    expect(policy).not.toHaveProperty('ownerReview');
    expect(f.authorizeRoutinePolicyOwner).toHaveBeenCalledWith(expect.objectContaining({ action: 'issue', proposalId: proof.id,
      proposalDigest: proof.proposalDigest, projectName: '合成项目', bindingId: BINDING_ID, relativePath: RELATIVE_PATH, sectionId: 'status' }));

    const routineText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n本次例行更新\n<!-- archive-routine:status:end -->\n结尾\n';
    const routine = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: routineText });
    await independentlyApproveProposal(f, routine, f.store.addReviewHandoff('routine-review-1'));
    const untrusted = createArchiveMaintenanceService({ store: f.store, archiveWorkspace: f.archiveWorkspace,
      writeGuarded: f.writeGuarded });
    await expect(untrusted.issueRoutineWriterPolicy({ proposalId: proof.id, sectionId: 'status',
      expiresAt: new Date(Date.now() + 86400000).toISOString(), maxAttempts: 1 }))
      .rejects.toThrow('archive-routine-owner-authorization-unavailable');
    const writesBeforeUntrustedApply = f.writeGuarded.mock.calls.length;
    await expect(untrusted.applyRoutineProposal({ id: routine.id, proposalDigest: routine.proposalDigest,
      policyId: policy.policyId, attemptId: 'routine-untrusted-attempt' })).rejects.toThrow('archive-routine-use-authorization-required');
    expect(f.writeGuarded).toHaveBeenCalledTimes(writesBeforeUntrustedApply);
    const concurrent = await Promise.allSettled([
      f.service.applyRoutineProposal({ id: routine.id, proposalDigest: routine.proposalDigest, policyId: policy.policyId, attemptId: 'routine-attempt-1' }),
      f.service.applyRoutineProposal({ id: routine.id, proposalDigest: routine.proposalDigest, policyId: policy.policyId, attemptId: 'routine-attempt-2' }),
    ]);
    expect(concurrent.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(concurrent.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(f.service.getSummary(routine.id).status).toBe('written');
    expect(await fs.readFile(f.target, 'utf8')).toBe(routineText);
    expect(f.service.getReviewEvidence(routine.id).some((item) => item.reviewType === 'owner')).toBe(false);
    expect(f.service.listRoutineWriterPolicies({ projectName: '合成项目' })[0]).toMatchObject({ policyId: policy.policyId, attempts: 1 });

    const outsideChanged = '# 合成档案\n被改的固定说明\n<!-- archive-routine:status:begin -->\n错误的例行更新\n<!-- archive-routine:status:end -->\n结尾\n';
    const invalid = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: outsideChanged });
    await independentlyApproveProposal(f, invalid, f.store.addReviewHandoff('routine-review-2'));
    await expect(f.service.applyRoutineProposal({ id: invalid.id, proposalDigest: invalid.proposalDigest, policyId: policy.policyId, attemptId: 'routine-attempt-2' }))
      .rejects.toThrow('archive-routine-outside-section-changed');
    expect(f.service.getSummary(invalid.id).status).toBe('proposed');

    const anotherRoutineText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n超限的例行更新\n<!-- archive-routine:status:end -->\n结尾\n';
    const anotherRoutine = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: anotherRoutineText });
    await independentlyApproveProposal(f, anotherRoutine, f.store.addReviewHandoff('routine-review-3'));
    await expect(f.service.applyRoutineProposal({ id: anotherRoutine.id, proposalDigest: anotherRoutine.proposalDigest, policyId: policy.policyId, attemptId: 'routine-attempt-3' }))
      .rejects.toThrow('archive-routine-policy-attempt-limit');
    expect(f.service.listRoutineWriterPolicies({ projectName: '合成项目' })[0].attempts).toBe(1);
    expect(() => f.service.revokeRoutineWriterPolicy({ policyId: policy.policyId })).not.toThrow();
    expect(f.service.listRoutineWriterPolicies({ projectName: '合成项目' })[0].revokedAt).toBeTruthy();
  });

  it('blocks a reserved routine write when the policy is revoked during its final source read', async () => {
    const f = await fixture();
    const baseline = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n旧\n<!-- archive-routine:status:end -->\n结尾\n';
    const proofText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n初始核准\n<!-- archive-routine:status:end -->\n结尾\n';
    await fs.writeFile(f.target, baseline, 'utf8');
    const proof = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: proofText });
    await approveProposal(f, proof);
    await f.service.applyProposal({ id: proof.id, proposalDigest: proof.proposalDigest, confirmed: true });
    const policy = await f.service.issueRoutineWriterPolicy({ proposalId: proof.id, sectionId: 'status',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), maxAttempts: 1 });
    const proposalText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n发生撤回竞态\n<!-- archive-routine:status:end -->\n结尾\n';
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText });
    await independentlyApproveProposal(f, proposal, f.store.addReviewHandoff('routine-revocation-review'));
    const readDocument = f.archiveWorkspace.readArchiveDocument;
    let readCount = 0;
    f.archiveWorkspace.readArchiveDocument = vi.fn(async (...args) => {
      const result = await readDocument(...args);
      readCount += 1;
      if (readCount === 2) f.service.revokeRoutineWriterPolicy({ policyId: policy.policyId });
      return result;
    });
    await expect(f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'revoked-before-writer' })).rejects.toThrow('archive-routine-policy-inactive');
    expect(f.writeGuarded).toHaveBeenCalledTimes(1);
    expect(f.service.getSummary(proposal.id).status).toBe('proposed');
    expect(f.service.listRoutineWriterPolicies({ projectName: '合成项目' })[0]).toMatchObject({ attempts: 1, revokedAt: expect.any(String) });
    expect(f.db.prepare('SELECT status FROM preview_archive_routine_writer_attempts WHERE attempt_id=?').get('revoked-before-writer').status).toBe('blocked');
  });

  it('reconciles a written routine file after lost acknowledgement without issuing another write', async () => {
    const f = await fixture();
    const baseline = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n旧\n<!-- archive-routine:status:end -->\n结尾\n';
    const proofText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n初始核准\n<!-- archive-routine:status:end -->\n结尾\n';
    await fs.writeFile(f.target, baseline, 'utf8');
    const proof = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: proofText });
    await approveProposal(f, proof);
    await f.service.applyProposal({ id: proof.id, proposalDigest: proof.proposalDigest, confirmed: true });
    const policy = await f.service.issueRoutineWriterPolicy({ proposalId: proof.id, sectionId: 'status',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), maxAttempts: 1 });
    const proposalText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n写回结果未知\n<!-- archive-routine:status:end -->\n结尾\n';
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText });
    await independentlyApproveProposal(f, proposal, f.store.addReviewHandoff('routine-unknown-review'));
    const guardedWrite = f.writeGuarded.getMockImplementation();
    f.writeGuarded.mockImplementationOnce(async (input) => {
      await guardedWrite(input);
      throw new Error('synthetic writer acknowledgement lost');
    });
    await expect(f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'unknown-outcome-attempt' })).rejects.toThrow('synthetic writer acknowledgement lost');
    expect(f.service.getSummary(proposal.id).status).toBe('write_uncertain');
    expect(f.service.listRoutineWriterPolicies({ projectName: '合成项目' })[0].attempts).toBe(1);
    await expect(f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'unknown-outcome-retry' })).rejects.toThrow('archive-maintenance-proposal-stale');
    expect(f.writeGuarded).toHaveBeenCalledTimes(2);
    expect((await f.service.reconcileProposal(proposal.id)).status).toBe('written');
    await expect(f.service.getOwnerView(proposal.id)).resolves.toMatchObject({
      writeEvidence: { kind: 'reconciled-written', readbackDigest: hash(proposalText) },
    });
    expect(f.db.prepare('SELECT status,readback_digest FROM preview_archive_routine_writer_attempts WHERE attempt_id=?').get('unknown-outcome-attempt'))
      .toMatchObject({ status: 'written', readback_digest: proposal.proposalDigest });
    await expect(f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'unknown-outcome-retry-after-reconcile' })).rejects.toThrow('archive-maintenance-proposal-stale');
    expect(f.writeGuarded).toHaveBeenCalledTimes(2);
  });

  it('continues only durable proposal provenance after the archive task completes, then independently reviews and writes with current grants', async () => {
    const f = await fixture();
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    f.maintenanceHandoff.execution = { status: 'completed', completedAt: new Date().toISOString() };
    f.reviewHandoff.snapshot.card.projectName = '其他项目';
    expect(() => f.service.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID })).toThrow('archive-maintenance-project-mismatch');
    f.reviewHandoff.snapshot.card.projectName = '合成项目';
    f.service.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID });
    f.reviewHandoff.execution = { status: 'running', sessionId: 'review-session', requestId: 'review-request' };
    const reviewService = createArchiveMaintenanceService({
      store: f.store, archiveWorkspace: f.archiveWorkspace, readTaskArchive: f.readTaskArchive, writeGuarded: f.writeGuarded,
      resolveReviewActor: () => ({ employeeId: 'review-agent', taskId: REVIEW_ID, handoffId: REVIEW_ID, sessionId: 'review-session' }),
    });
    const wrongTaskService = createArchiveMaintenanceService({
      store: f.store, archiveWorkspace: f.archiveWorkspace, readTaskArchive: f.readTaskArchive,
      resolveReviewActor: () => ({ employeeId: 'review-agent', taskId: 'other-task', handoffId: 'other-task', sessionId: 'other-session' }),
    });
    await expect(wrongTaskService.readIndependentReviewPacket({ proposalId: proposal.id })).rejects.toThrow('archive-maintenance-review-assignment-required');
    const packet = await reviewService.readIndependentReviewPacket({ proposalId: proposal.id });
    expect(packet).toMatchObject({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, proposalText: PROPOSAL, currentText: BASELINE, currentMatchesBaseline: true });
    await expect(f.service.getOwnerView(proposal.id)).resolves.toMatchObject({ reviewAssignment: { reviewHandoffId: REVIEW_ID, reviewerAgentId: 'review-agent', status: 'assigned' } });
    f.reviewHandoff.execution = { status: 'completed', sessionId: 'review-session', requestId: 'review-request', completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved', notes: '核对已分配提案' }) } };
    await reviewService.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID, decision: 'approved' });
    f.service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved' });
    expect((await f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true })).status).toBe('written');
    expect((await f.service.getOwnerView(proposal.id)).currentMatchesProposal).toBe(true);
  });

  it('requires a durable read receipt from the assigned live reviewer and rejects a changed packet before recording review', async () => {
    const f = await fixture();
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    f.service.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID });
    f.reviewHandoff.execution = { status: 'completed', sessionId: 'review-session', requestId: 'review-request', completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved', notes: '' }) } };
    await expect(f.service.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID, decision: 'approved' }))
      .rejects.toThrow('archive-maintenance-independent-review-not-verified');

    const stale = await fixture();
    const staleProposal = await stale.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    stale.service.assignIndependentReview({ proposalId: staleProposal.id, proposalDigest: staleProposal.proposalDigest, reviewHandoffId: REVIEW_ID });
    await stale.service.readIndependentReviewPacket({ proposalId: staleProposal.id });
    stale.reviewHandoff.execution = { status: 'completed', sessionId: 'review-session', requestId: 'review-request', completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: staleProposal.id, proposalDigest: staleProposal.proposalDigest, decision: 'approved', notes: '' }) } };
    await fs.writeFile(stale.target, '# 改变后的合成档案\n', 'utf8');
    await expect(stale.service.recordIndependentReview({ proposalId: staleProposal.id, proposalDigest: staleProposal.proposalDigest, reviewHandoffId: REVIEW_ID, decision: 'approved' }))
      .rejects.toThrow('archive-maintenance-review-packet-current-stale');
  });

  it('keeps a replacement assigned when an earlier review is still reading back the file', async () => {
    const f = await fixture();
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    const keys = { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
    f.service.assignIndependentReview({ ...keys, reviewHandoffId: REVIEW_ID });
    await f.service.readIndependentReviewPacket({ proposalId: proposal.id });
    f.reviewHandoff.execution = { ...f.reviewHandoff.execution, status: 'completed',
      result: { summary: JSON.stringify({ ...keys, decision: 'approved', notes: '合成通过' }) } };
    const replacement = 'synthetic-replacement-review';
    f.archiveWorkspace.readArchiveDocument.mockImplementationOnce(async (relativePath) => {
      f.store.addReviewHandoff(replacement);
      f.service.assignIndependentReview({ ...keys, reviewHandoffId: replacement });
      return { relativePath, text: BASELINE, truncated: false };
    });
    await expect(f.service.recordIndependentReview({ ...keys, reviewHandoffId: REVIEW_ID, decision: 'approved' }))
      .rejects.toThrow('archive-maintenance-review-assignment-changed');
    await expect(f.service.getOwnerView(proposal.id)).resolves.toMatchObject({
      reviewAssignment: { reviewHandoffId: replacement, status: 'assigned' }, reviews: [],
    });
  });

  it('marks changed source stale and refuses an unlinked or unauthorized read', async () => {
    const stale = await fixture();
    const proposal = await stale.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    await approveProposal(stale, proposal);
    await fs.writeFile(stale.target, '# 外部已更新\n', 'utf8');
    await expect(stale.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true })).rejects.toThrow('archive-maintenance-source-changed');
    expect(stale.service.getSummary(proposal.id).status).toBe('stale');
    expect(stale.writeGuarded).not.toHaveBeenCalled();
    await expect(stale.service.getOwnerView(proposal.id)).resolves.toMatchObject({
      currentMatchesBaseline: false, baselineText: null, changePreview: { before: { text: '原始版本' } },
      writeEvidence: { kind: 'baseline-conflict', readbackDigest: hash('# 外部已更新\n') },
    });

    const changedReview = await fixture();
    const reviewProposal = await changedReview.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    changedReview.store.setReview('accepted', 'd'.repeat(64));
    await expect(changedReview.service.getOwnerView(reviewProposal.id)).rejects.toThrow('archive-maintenance-source-not-currently-accepted');
    expect(() => changedReview.service.reviewByOwner({ id: reviewProposal.id, proposalDigest: reviewProposal.proposalDigest, decision: 'approved' })).toThrow('archive-maintenance-source-not-currently-accepted');

    const denied = await fixture({ authorized: false });
    await expect(denied.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL })).rejects.toThrow('archive-maintenance-persisted-read-grant-required');
    await expect(denied.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: '02-项目档案/合成项目/其他.md', proposalText: PROPOSAL })).rejects.toThrow('archive-maintenance-persisted-read-grant-required');
  });

  it('accepts complete/archived workflows only when every step is accepted and the project matches', async () => {
    const f = await fixture();
    const service = createArchiveMaintenanceService({
      store: f.store, archiveWorkspace: f.archiveWorkspace, readTaskArchive: f.readTaskArchive,
      getAcceptedWorkflow: (id) => id === 'accepted-workflow'
        ? { id, status: 'archived', allStepsAccepted: true, resultDigest: 'b'.repeat(64), projectName: '合成项目' }
        : { id, status: 'complete', allStepsAccepted: false, resultDigest: 'c'.repeat(64), projectName: '合成项目' },
      writeGuarded: f.writeGuarded,
    });
    const review = f.store.listReviewRequests()[0];
    expect(service.getAcceptedHandoffMaintenanceSource(f.sourceHandoff, review))
      .toEqual(service.getAcceptedMaintenanceSource(SOURCE_ID));
    expect(service.getAcceptedHandoffMaintenanceSource(f.sourceHandoff, { ...review, resultBinding: 'stale' })).toBeNull();
    expect(service.getAcceptedHandoffMaintenanceSource(f.sourceHandoff, { ...review, handoffId: 'different-handoff' })).toBeNull();
    const proposal = await service.createProposal({ sourceId: 'accepted-workflow', maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    expect(proposal.sourceKind).toBe('goal_workflow');
    await expect(service.createProposal({ sourceId: 'incomplete-workflow', maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL })).rejects.toThrow('archive-maintenance-source-not-currently-accepted');
    await expect(service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: '../outside.md', proposalText: PROPOSAL })).rejects.toThrow();
  });

  it('completes a live checkpoint proposal, independent review, owner review, guarded readback, and resume readiness at one version', async () => {
    const f = await fixture();
    f.sourceHandoff.execution = { status: 'running', requestId: 'source-request', sessionId: 'source-session', result: null };
    f.store.getAgentSessionState = ({ employeeId, taskId }) => employeeId === 'review-agent' && taskId === REVIEW_ID
      ? [{ employeeId, taskId, handoffId: taskId, sessionId: 'review-session', stage: 'running', isCurrent: true, bindingVersion: 1, scopeDigest: 'b'.repeat(64) }]
      : [{ employeeId, taskId, handoffId: taskId, sessionId: 'source-session', stage: 'running', isCurrent: true, bindingVersion: 1, scopeDigest: 'a'.repeat(64) }];
    let contextGovernance;
    const maintenance = createArchiveMaintenanceService({
      store: f.store,
      archiveWorkspace: f.archiveWorkspace,
      readTaskArchive: f.readTaskArchive,
      writeGuarded: f.writeGuarded,
      getCheckpointArchiveSource: (...args) => contextGovernance.getCheckpointArchiveSource(...args),
      resolveReviewActor: () => ({ employeeId: 'review-agent', taskId: REVIEW_ID, handoffId: REVIEW_ID, sessionId: 'review-session' }),
    });
    contextGovernance = createContextGovernanceService({ store: f.store, archiveMaintenance: maintenance });
    const checkpoint = contextGovernance.saveCheckpoint({ handoffId: SOURCE_ID, expectedVersion: 0, stage: 'review', progress: '合成阶段检查点', blockers: [], nextStep: '写回后接续', archiveDisposition: 'required' });
    const source = contextGovernance.getCheckpointArchiveSource(SOURCE_ID, checkpoint.version);
    const proposal = await maintenance.createProposal({
      sourceId: SOURCE_ID, sourceKind: 'checkpoint', checkpointVersion: checkpoint.version, sourceDigest: source.summaryDigest,
      maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL,
    });
    await contextGovernance.attachArchiveProposal(SOURCE_ID, checkpoint.version, proposal.id);
    maintenance.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID });
    await maintenance.readIndependentReviewPacket({ proposalId: proposal.id });
    f.reviewHandoff.execution = { status: 'completed', sessionId: 'review-session', requestId: 'review-request', completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved', notes: '检查proposal、source digest与目标段落' }) } };
    await maintenance.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID, decision: 'approved' });
    maintenance.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved', note: '合成Owner人工审查' });
    expect((await maintenance.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true })).status).toBe('written');
    expect(await fs.readFile(f.target, 'utf8')).toBe(PROPOSAL);
    const packet = await contextGovernance.prepareRotation(SOURCE_ID, checkpoint.version);
    expect(packet).toMatchObject({ status: 'ready', checkpointVersion: checkpoint.version, archive: { ready: true, status: 'written', proposalId: proposal.id, sourceDigest: source.summaryDigest } });
    expect(await contextGovernance.readResumePacket(SOURCE_ID, packet.packetVersion, checkpoint.version)).toMatchObject({ status: 'ready', packetVersion: packet.packetVersion });
    contextGovernance.recordRuntimeStatus(SOURCE_ID, { stage: 'created', sessionId: 'new-source-session', progress: 'Host已创建接续session', blockers: [], nextStep: '验证原proposal与档案读回', evidenceRefs: [] });
    const transition = await contextGovernance.verifyResumePacketForTransition(SOURCE_ID, packet.packetVersion, checkpoint.version);
    expect(transition, JSON.stringify(transition)).toMatchObject({ status: 'ready', transitionVerified: true, observedCheckpointVersion: checkpoint.version + 1 });
    await fs.writeFile(f.target, '# Synthetic external change\n', 'utf8');
    expect(await contextGovernance.verifyResumePacketForTransition(SOURCE_ID, packet.packetVersion, checkpoint.version)).toMatchObject({ status: 'blocked', blockedReason: 'archive-readback-changed' });
  });

  it('blocks a routine write after an explicit Owner rejection before reserving an attempt', async () => {
    const f = await fixture();
    const policy = await issueRoutinePolicy(f);
    const proposalText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n被否决的更新\n<!-- archive-routine:status:end -->\n结尾\n';
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText });
    f.service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'rejected', note: '合成否决' });
    await independentlyApproveProposal(f, proposal, f.store.addReviewHandoff('routine-owner-rejection-review'));
    const writesBefore = f.writeGuarded.mock.calls.length;

    await expect(f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'owner-rejected-before-reserve' }))
      .rejects.toThrow('archive-routine-owner-review-not-approved');
    expect(f.db.prepare('SELECT attempt_id FROM preview_archive_routine_writer_attempts WHERE attempt_id=?')
      .get('owner-rejected-before-reserve')).toBeUndefined();
    expect(f.writeGuarded).toHaveBeenCalledTimes(writesBefore);
    expect(f.service.getSummary(proposal.id).status).toBe('proposed');
  });

  it('rechecks Owner rejection after the final async source read and before the guarded writer', async () => {
    const f = await fixture();
    const policy = await issueRoutinePolicy(f);
    const proposalText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n异步间隙被否决\n<!-- archive-routine:status:end -->\n结尾\n';
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText });
    await independentlyApproveProposal(f, proposal, f.store.addReviewHandoff('routine-final-read-review'));
    const readDocument = f.archiveWorkspace.readArchiveDocument;
    let readCount = 0;
    f.archiveWorkspace.readArchiveDocument = vi.fn(async (...args) => {
      const result = await readDocument(...args);
      readCount += 1;
      if (readCount === 2) f.service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest,
        decision: 'rejected', note: '合成异步间隙否决' });
      return result;
    });
    const writesBefore = f.writeGuarded.mock.calls.length;

    await expect(f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'owner-rejected-final-read' }))
      .rejects.toThrow('archive-routine-owner-review-not-approved');
    expect(f.writeGuarded).toHaveBeenCalledTimes(writesBefore);
    expect(f.service.getSummary(proposal.id).status).toBe('proposed');
    expect(f.db.prepare('SELECT status FROM preview_archive_routine_writer_attempts WHERE attempt_id=?')
      .get('owner-rejected-final-read').status).toBe('blocked');
  });

  it('retains written routine-policy evidence through rotation after the policy is later revoked', async () => {
    const f = await fixture();
    f.sourceHandoff.execution = { status: 'running', requestId: 'source-request', sessionId: 'source-session', result: null };
    f.store.getAgentSessionState = ({ employeeId, taskId }) => {
      if (employeeId === 'review-agent') {
        const reviewer = f.store.getHandoff(taskId);
        return reviewer ? [{ employeeId, taskId, handoffId: taskId, sessionId: reviewer.execution.sessionId,
          stage: 'running', isCurrent: true, bindingVersion: 1, scopeDigest: 'b'.repeat(64) }] : [];
      }
      if (employeeId === 'source-agent' && taskId === SOURCE_ID) return [{ employeeId, taskId, handoffId: taskId,
        sessionId: 'source-session', stage: 'running', isCurrent: true, bindingVersion: 1, scopeDigest: 'a'.repeat(64) }];
      return [{ employeeId: 'source-agent', taskId: SOURCE_ID, handoffId: SOURCE_ID,
        sessionId: 'source-session', stage: 'running', isCurrent: true, bindingVersion: 1, scopeDigest: 'a'.repeat(64) }];
    };
    let contextGovernance;
    const maintenance = createArchiveMaintenanceService({ store: f.store, archiveWorkspace: f.archiveWorkspace,
      writeGuarded: f.writeGuarded, getCheckpointArchiveSource: (...args) => contextGovernance.getCheckpointArchiveSource(...args),
      resolveReviewActor: () => ({ employeeId: 'review-agent', taskId: f.store.getHandoff('routine-proof-review')?.id ?? REVIEW_ID,
        handoffId: f.store.getHandoff('routine-proof-review')?.id ?? REVIEW_ID,
        sessionId: f.store.getHandoff('routine-proof-review')?.execution.sessionId ?? 'review-session' }),
      authorizeRoutinePolicyOwner: ({ action }) => ({ authorized: true, authorizationRef: `synthetic-owner:${action}:transition` }),
      authorizeRoutinePolicyUse: ({ action }) => ['list', 'apply'].includes(action),
    });
    contextGovernance = createContextGovernanceService({ store: f.store, archiveMaintenance: maintenance });
    const checkpoint = contextGovernance.saveCheckpoint({ handoffId: SOURCE_ID, expectedVersion: 0, stage: 'review',
      progress: '合成阶段检查点', blockers: [], nextStep: '按已授权块更新后接续', archiveDisposition: 'required' });
    const source = contextGovernance.getCheckpointArchiveSource(SOURCE_ID, checkpoint.version);
    const initial = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n旧状态\n<!-- archive-routine:status:end -->\n结尾\n';
    const proofText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n手动核准的状态\n<!-- archive-routine:status:end -->\n结尾\n';
    await fs.writeFile(f.target, initial, 'utf8');
    const proof = await maintenance.createProposal({ sourceId: SOURCE_ID, sourceKind: 'checkpoint', checkpointVersion: checkpoint.version,
      sourceDigest: source.summaryDigest, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: proofText });
    contextGovernance.attachArchiveProposal(SOURCE_ID, checkpoint.version, proof.id);
    expect(contextGovernance.getCheckpointArchiveSource(SOURCE_ID, checkpoint.version)?.summaryDigest).toBe(source.summaryDigest);
    await approveProposal(f, proof, maintenance);
    await maintenance.applyProposal({ id: proof.id, proposalDigest: proof.proposalDigest, confirmed: true });
    const policy = await maintenance.issueRoutineWriterPolicy({ proposalId: proof.id, sectionId: 'status',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), maxAttempts: 1 });

    const routineText = '# 合成档案\n固定说明\n<!-- archive-routine:status:begin -->\n有限授权的后续状态\n<!-- archive-routine:status:end -->\n结尾\n';
    const routine = await maintenance.createProposal({ sourceId: SOURCE_ID, sourceKind: 'checkpoint', checkpointVersion: checkpoint.version,
      sourceDigest: source.summaryDigest, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: routineText });
    contextGovernance.attachArchiveProposal(SOURCE_ID, checkpoint.version, routine.id);
    const reviewer = f.store.addReviewHandoff('routine-proof-review');
    await independentlyApproveProposal(f, routine, reviewer, maintenance);
    expect((await maintenance.applyRoutineProposal({ id: routine.id, proposalDigest: routine.proposalDigest,
      policyId: policy.policyId, attemptId: 'checkpoint-routine-attempt' })).status).toBe('written');
    maintenance.revokeRoutineWriterPolicy({ policyId: policy.policyId });
    expect(await maintenance.verifyTransitionEvidence({ id: routine.id, proposalDigest: routine.proposalDigest,
      sourceId: SOURCE_ID, checkpointVersion: checkpoint.version, sourceDigest: source.summaryDigest }))
      .toMatchObject({ ready: true, id: routine.id, proposalDigest: routine.proposalDigest });
    const packet = await contextGovernance.prepareRotation(SOURCE_ID, checkpoint.version);
    expect(packet).toMatchObject({ status: 'ready', archive: { ready: true, status: 'written', proposalId: routine.id } });
    expect(await contextGovernance.readResumePacket(SOURCE_ID, packet.packetVersion, checkpoint.version))
      .toMatchObject({ status: 'ready', packetVersion: packet.packetVersion });
    expect(await contextGovernance.verifyResumePacketForTransition(SOURCE_ID, packet.packetVersion, checkpoint.version))
      .toMatchObject({ status: 'ready', transitionVerified: true });

    // Model a persisted Owner veto on already-written state so transition verification stays safe if that state came from an older implementation.
    f.db.prepare(`INSERT INTO preview_archive_maintenance_reviews
      (proposal_id,review_type,decision,reviewer_agent_id,review_handoff_id,review_digest,evidence_json,reviewed_at)
      VALUES(?,'owner','rejected',NULL,NULL,?,?,?)`).run(routine.id, routine.proposalDigest,
        JSON.stringify({ kind: 'owner_manual_review', note: '合成历史否决' }), new Date().toISOString());
    expect(await maintenance.verifyTransitionEvidence({ id: routine.id, proposalDigest: routine.proposalDigest,
      sourceId: SOURCE_ID, checkpointVersion: checkpoint.version, sourceDigest: source.summaryDigest }))
      .toMatchObject({ ready: false, reason: 'review-changed' });
    expect(await contextGovernance.prepareRotation(SOURCE_ID, checkpoint.version))
      .toMatchObject({ status: 'blocked', blockedReason: 'review-changed', archive: { ready: false } });
  });

  it('fails closed when the guarded writer is unavailable or its receipt is wrong', async () => {
    const f = await fixture();
    const noWriter = createArchiveMaintenanceService({ store: f.store, archiveWorkspace: f.archiveWorkspace, readTaskArchive: f.readTaskArchive });
    const proposal = await noWriter.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    await expect(noWriter.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true })).rejects.toThrow('archive-maintenance-writer-unavailable');
    const other = await fixture();
    const proposal2 = await other.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID, relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    const mismatched = createArchiveMaintenanceService({
      store: other.store, archiveWorkspace: other.archiveWorkspace, readTaskArchive: other.readTaskArchive,
      writeGuarded: async () => ({ bindingId: 'wrong', relativePath: RELATIVE_PATH, baselineDigest: hash(BASELINE), proposalDigest: hash(PROPOSAL) }),
      resolveReviewActor: () => ({ employeeId: 'review-agent', taskId: REVIEW_ID, handoffId: REVIEW_ID, sessionId: 'review-session' }),
    });
    other.service.assignIndependentReview({ proposalId: proposal2.id, proposalDigest: proposal2.proposalDigest, reviewHandoffId: REVIEW_ID });
    await mismatched.readIndependentReviewPacket({ proposalId: proposal2.id });
    other.reviewHandoff.execution = { status: 'completed', sessionId: 'review-session', requestId: 'review-request', completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal2.id, proposalDigest: proposal2.proposalDigest, decision: 'approved', notes: '' }) } };
    await mismatched.recordIndependentReview({ proposalId: proposal2.id, proposalDigest: proposal2.proposalDigest, reviewHandoffId: REVIEW_ID, decision: 'approved' });
    mismatched.reviewByOwner({ id: proposal2.id, proposalDigest: proposal2.proposalDigest, decision: 'approved' });
    await expect(mismatched.applyProposal({ id: proposal2.id, proposalDigest: proposal2.proposalDigest, confirmed: true })).rejects.toThrow('archive-maintenance-writer-receipt-invalid');
    expect(mismatched.getSummary(proposal2.id).status).toBe('write_uncertain');
    expect((await mismatched.reconcileProposal(proposal2.id)).status).toBe('stale');
    await expect(mismatched.applyProposal({ id: proposal2.id, proposalDigest: proposal2.proposalDigest, confirmed: true })).rejects.toThrow('archive-maintenance-proposal-stale');
  });

  it('requires an explicit cooperative grant and scope-bound Owner and reviewer evidence', async () => {
    const f = await fixture({ cooperative: true, strongWriter: false });
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    await expect(f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true,
      assurance: 'strong' })).rejects.toThrow('archive-maintenance-writer-unavailable');
    expect(f.writeCooperative).not.toHaveBeenCalled();

    const grant = await f.service.prepareCooperativeWriteGrant({ id: proposal.id, assurance: 'cooperative', confirmed: true });
    expect(grant).toMatchObject({ assurance: 'cooperative', scopeVersion: 1, noReplaceVerified: true });
    expect(() => f.service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved',
      assurance: 'cooperative', scopeVersion: grant.scopeVersion, scopeDigest: 'c'.repeat(64) }))
      .toThrow('archive-maintenance-write-grant-stale');
    f.service.reviewByOwner({ id: proposal.id, proposalDigest: proposal.proposalDigest, decision: 'approved',
      assurance: 'cooperative', scopeVersion: grant.scopeVersion, scopeDigest: grant.scopeDigest });
    f.service.assignIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest, reviewHandoffId: REVIEW_ID });
    await f.service.readIndependentReviewPacket({ proposalId: proposal.id });
    f.reviewHandoff.execution = { status: 'completed', sessionId: 'review-session', requestId: 'review-request',
      completedAt: new Date().toISOString(), result: { summary: JSON.stringify({ proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest, decision: 'approved', notes: '范围绑定复核', scopeVersion: grant.scopeVersion,
        assurance: grant.assurance, scopeDigest: 'd'.repeat(64) }) } };
    await expect(f.service.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest,
      reviewHandoffId: REVIEW_ID, decision: 'approved' })).rejects.toThrow('archive-maintenance-independent-review-scope-required');
    f.reviewHandoff.execution.result.summary = JSON.stringify({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest,
      decision: 'approved', notes: '范围绑定复核', scopeVersion: grant.scopeVersion, assurance: grant.assurance,
      scopeDigest: grant.scopeDigest });
    await f.service.recordIndependentReview({ proposalId: proposal.id, proposalDigest: proposal.proposalDigest,
      reviewHandoffId: REVIEW_ID, decision: 'approved' });
    await expect(f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true,
      assurance: grant.assurance, scopeVersion: grant.scopeVersion, scopeDigest: 'e'.repeat(64) }))
      .rejects.toThrow('archive-maintenance-write-grant-stale');
    await f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true,
      assurance: grant.assurance, scopeVersion: grant.scopeVersion, scopeDigest: grant.scopeDigest });
    expect(f.service.getSummary(proposal.id).status).toBe('written');
    expect(f.writeCooperative).toHaveBeenCalledTimes(1);
  });

  it('rejects pre-grant Owner approval after a new cooperative scope is prepared', async () => {
    const f = await fixture({ cooperative: true, strongWriter: false });
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    await approveProposal(f, proposal);
    const grant = await f.service.prepareCooperativeWriteGrant({ id: proposal.id, assurance: 'cooperative', confirmed: true });
    await expect(f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true,
      assurance: 'cooperative', scopeVersion: grant.scopeVersion, scopeDigest: grant.scopeDigest }))
      .rejects.toThrow('archive-maintenance-owner-review-scope-required');
    expect(f.service.getSummary(proposal.id).status).toBe('proposed');
    expect(f.writeCooperative).not.toHaveBeenCalled();
  });

  it('binds cooperative routine policy and each attempt to explicit scope assurance', async () => {
    const f = await fixture({ cooperative: true, strongWriter: false });
    const initial = '# 合成档案\n固定段落\n<!-- archive-routine:status:begin -->\n初始\n<!-- archive-routine:status:end -->\n结尾\n';
    const proofText = initial.replace('初始', '已批准');
    await fs.writeFile(f.target, initial, 'utf8');
    const proof = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: proofText });
    const proofGrant = await approveCooperativeProposal(f, proof);
    await f.service.applyProposal({ id: proof.id, proposalDigest: proof.proposalDigest, confirmed: true,
      assurance: proofGrant.assurance, scopeVersion: proofGrant.scopeVersion, scopeDigest: proofGrant.scopeDigest });
    const policy = await f.service.issueRoutineWriterPolicy({ proposalId: proof.id, sectionId: 'status',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), maxAttempts: 2, assurance: 'cooperative',
      scopeVersion: proofGrant.scopeVersion, scopeDigest: proofGrant.scopeDigest });
    expect(policy).toMatchObject({ assurance: 'cooperative', scopeVersion: 1, proofScopeDigest: proofGrant.scopeDigest });

    const nextText = proofText.replace('已批准', '下一次已批准');
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: nextText });
    const grant = await approveCooperativeProposal(f, proposal, f.service, 'next');
    await f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'cooperative-attempt-1' });
    const attempt = f.db.prepare('SELECT * FROM preview_archive_routine_writer_attempts WHERE attempt_id=?').get('cooperative-attempt-1');
    expect(attempt).toMatchObject({ status: 'written', assurance: 'cooperative', scope_version: 1, scope_digest: grant.scopeDigest });
    expect(f.service.getSummary(proposal.id).status).toBe('written');
  });

  it('does not let a legacy strong routine policy authorize a cooperative proposal', async () => {
    const f = await fixture({ cooperative: true, strongWriter: true });
    const policy = await issueRoutinePolicy(f);
    const current = await fs.readFile(f.target, 'utf8');
    const proposalText = current.replace('已确认状态', '新状态');
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText });
    await f.service.prepareCooperativeWriteGrant({ id: proposal.id, assurance: 'cooperative', confirmed: true });
    await expect(f.service.applyRoutineProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest,
      policyId: policy.policyId, attemptId: 'legacy-strong-attempt' })).rejects.toThrow('archive-routine-policy-assurance-mismatch');
  });

  it('keeps a cooperative write uncertain when receipt or recovery scope is mismatched', async () => {
    const f = await fixture({ cooperative: true, strongWriter: false });
    const proposal = await f.service.createProposal({ sourceId: SOURCE_ID, maintenanceHandoffId: MAINTENANCE_ID,
      relativePath: RELATIVE_PATH, proposalText: PROPOSAL });
    const grant = await approveCooperativeProposal(f, proposal);
    const writeImplementation = f.writeCooperative.getMockImplementation();
    f.writeCooperative.mockImplementationOnce(async (input) => ({ ...(await writeImplementation(input)), scopeDigest: 'f'.repeat(64) }));
    await expect(f.service.applyProposal({ id: proposal.id, proposalDigest: proposal.proposalDigest, confirmed: true,
      assurance: grant.assurance, scopeVersion: grant.scopeVersion, scopeDigest: grant.scopeDigest }))
      .rejects.toThrow('archive-maintenance-cooperative-receipt-invalid');
    expect(f.service.getSummary(proposal.id).status).toBe('write_uncertain');

    f.writeCooperative.recover.mockImplementationOnce(async (input) => ({ ...input, scopeDigest: 'e'.repeat(64), recovered: true }));
    await expect(f.service.recoverProposal({ id: proposal.id, confirmed: true }))
      .rejects.toThrow('archive-maintenance-cooperative-recovery-receipt-invalid');
    expect(f.service.getSummary(proposal.id).status).toBe('write_uncertain');

    f.writeCooperative.recover.mockImplementationOnce(async (input) => {
      await fs.writeFile(f.target, BASELINE, 'utf8');
      return { ...input, recovered: true };
    });
    expect((await f.service.recoverProposal({ id: proposal.id, confirmed: true })).status).toBe('stale');
    expect(await fs.readFile(f.target, 'utf8')).toBe(BASELINE);
  });
});
