import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { execAtomicSchema } from './sqlite-schema-batch.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const stableRequestId = (value) => {
  const bytes = Buffer.from(createHash('sha256').update(value, 'utf8').digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const DDL = `
  CREATE TABLE IF NOT EXISTS workbench_agent_discovery_proposals (
    proposal_id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('topic','github')),
    public_topic TEXT NOT NULL, rationale TEXT NOT NULL, limitations TEXT NOT NULL, adoption_advice TEXT NOT NULL,
    card_id TEXT NOT NULL, project_name TEXT, account_identity TEXT, snapshot_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('submitted_for_review','pending_evaluation')),
    model_authorization_status TEXT NOT NULL CHECK(model_authorization_status IN ('active','pending')),
    data_access_status TEXT NOT NULL CHECK(data_access_status IN ('approved','pending')),
    approval_id TEXT, context_digest TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_discovery_approval_unique ON workbench_agent_discovery_proposals(approval_id) WHERE approval_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_agent_discovery_proposals_status ON workbench_agent_discovery_proposals(status,created_at);
  CREATE TABLE IF NOT EXISTS workbench_agent_discovery_recommendations (
    recommendation_id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL REFERENCES workbench_agent_discovery_proposals(proposal_id),
    candidate_id TEXT NOT NULL, rationale TEXT NOT NULL, limitations TEXT NOT NULL, adoption_advice TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status='submitted_for_review'), context_digest TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(proposal_id,candidate_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_discovery_context_grants (
    handoff_id TEXT PRIMARY KEY, grant_id TEXT NOT NULL UNIQUE, context_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','expired','revoked')), expires_at INTEGER NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_discovery_review_subjects (
    subject_id TEXT PRIMARY KEY, subject_type TEXT NOT NULL CHECK(subject_type IN ('proposal','recommendation')),
    proposal_id TEXT NOT NULL REFERENCES workbench_agent_discovery_proposals(proposal_id), source_handoff_id TEXT NOT NULL,
    source_scope_json TEXT NOT NULL, source_scope_digest TEXT NOT NULL, manager_agent_id TEXT, manager_handoff_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('awaiting_supervisor','review_assigned','accepted','rework','rejected','pending_user','adopted_pending')),
    packet_json TEXT, packet_digest TEXT, review_handoff_id TEXT, review_root_handoff_id TEXT, review_step_id TEXT,
    review_attempt INTEGER, reviewer_result_digest TEXT, reviewer_session_id TEXT, reviewer_request_id TEXT,
    pending_user_request_id TEXT, adoption_handoff_id TEXT, screening_json TEXT, adoption_receipt_json TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_discovery_ceo_inbox (
    subject_id TEXT PRIMARY KEY REFERENCES workbench_agent_discovery_review_subjects(subject_id),
    handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id), card_id TEXT NOT NULL, project_name TEXT,
    packet_digest TEXT NOT NULL, handoff_generation INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workbench_agent_discovery_ceo_inbox_task ON workbench_agent_discovery_ceo_inbox(handoff_id,created_at);
  CREATE TABLE IF NOT EXISTS workbench_agent_discovery_rework_tasks (
    handoff_id TEXT PRIMARY KEY REFERENCES workbench_handoffs(id), parent_subject_id TEXT NOT NULL REFERENCES workbench_agent_discovery_review_subjects(subject_id),
    card_id TEXT NOT NULL, project_name TEXT, author_agent_id TEXT NOT NULL, review_result_digest TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
`;
const safeText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max;

export function createAgentDiscoveryProposals({ store, readApprovedScope, isOwnerAction = () => false, getGoalWorkflow = () => null,
  getContinuation = () => null, now = Date.now } = {}) {
  if (!store?.db || typeof readApprovedScope !== 'function' || typeof isOwnerAction !== 'function') throw new TypeError('agent-discovery-dependencies-invalid');
  execAtomicSchema(store.db, DDL);
  if (!store.db.prepare('PRAGMA table_info(workbench_agent_discovery_review_subjects)').all().some((column) => column.name === 'screening_json')) {
    store.db.exec('ALTER TABLE workbench_agent_discovery_review_subjects ADD COLUMN screening_json TEXT');
  }
  if (!store.db.prepare('PRAGMA table_info(workbench_agent_discovery_review_subjects)').all().some((column) => column.name === 'adoption_receipt_json')) {
    store.db.exec('ALTER TABLE workbench_agent_discovery_review_subjects ADD COLUMN adoption_receipt_json TEXT');
  }
  if (!store.db.prepare('PRAGMA table_info(workbench_agent_discovery_review_subjects)').all().some((column) => column.name === 'parent_subject_id')) {
    store.db.exec('ALTER TABLE workbench_agent_discovery_review_subjects ADD COLUMN parent_subject_id TEXT');
  }
  if (!store.db.prepare('PRAGMA table_info(workbench_agent_discovery_ceo_inbox)').all().some((column) => column.name === 'handoff_generation')) {
    store.db.exec('ALTER TABLE workbench_agent_discovery_ceo_inbox ADD COLUMN handoff_generation INTEGER NOT NULL DEFAULT 0');
  }
  if (!store.db.prepare('PRAGMA table_info(workbench_agent_discovery_review_subjects)').all().some((column) => column.name === 'execution_status')) {
    store.db.exec("ALTER TABLE workbench_agent_discovery_review_subjects ADD COLUMN execution_status TEXT NOT NULL DEFAULT 'not_started'");
  }
  if (!store.db.prepare('PRAGMA table_info(workbench_agent_discovery_review_subjects)').all().some((column) => column.name === 'execution_intent_json')) {
    store.db.exec('ALTER TABLE workbench_agent_discovery_review_subjects ADD COLUMN execution_intent_json TEXT');
  }
  function hasCurrentSession(handoff) {
    return store.listAgentSessionUsages(handoff.agentId, { taskId: handoff.id })
      .some((item) => item.taskId === handoff.id && item.sessionId === handoff.execution.sessionId && item.requestId === handoff.execution.requestId);
  }

  function ensureCeoInboxHandoff(subject) {
    const existingLink = store.db.prepare('SELECT handoff_id AS handoffId FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?').get(subject.subject_id);
    if (existingLink) {
      const linked = store.getHandoff(existingLink.handoffId);
      if (linked && ['pending', 'running'].includes(linked.execution.status)) return linked;
    }
    const scope = JSON.parse(subject.source_scope_json);
    const attach = (handoff, generation = 0) => {
      if (existingLink) store.db.prepare(`UPDATE workbench_agent_discovery_ceo_inbox SET handoff_id=?,card_id=?,project_name=?,packet_digest=?,handoff_generation=?,created_at=?
        WHERE subject_id=? AND handoff_id=?`).run(handoff.id, scope.cardId, scope.projectName ?? null, subject.packet_digest,
        generation, new Date(now()).toISOString(), subject.subject_id, existingLink.handoffId);
      else store.db.prepare(`INSERT INTO workbench_agent_discovery_ceo_inbox
        (subject_id,handoff_id,card_id,project_name,packet_digest,handoff_generation,created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(subject.subject_id, handoff.id, scope.cardId, scope.projectName ?? null, subject.packet_digest, generation, new Date(now()).toISOString());
      return handoff;
    };
    const workflow = getGoalWorkflow();
    const continuation = getContinuation();
    const canReuse = (candidate, requiresContinuation = false) => {
      if (candidate.agentId !== DEFAULT_CEO_AGENT_ID || candidate.cardId !== scope.cardId
        || candidate.snapshot?.card?.projectName !== scope.projectName
        || !['running', 'pending'].includes(candidate.execution.status)
        || candidate.execution.status === 'pending' && (candidate.execution.sessionId || candidate.execution.requestId
          || candidate.execution.promptIntentAt || candidate.execution.queue)) return false;
      try {
        const grant = continuation?.get?.(candidate.id);
        if (requiresContinuation && !grant?.policy) return false;
        if (!grant && candidate.execution.status === 'pending') return true;
        const policy = grant?.policy;
        const plan = workflow?.get?.(candidate.id);
        if (!grant || grant.status !== 'active' || grant.expiresAt <= now() || grant.dispatches >= grant.maxDispatches
          || grant.modelRequests >= grant.maxModelRequests || !plan || plan.status !== 'active'
          || policy?.rootHandoffId !== candidate.id || policy.cardId !== scope.cardId || policy.projectName !== scope.projectName
          || policy.snapshotDigest !== hash(candidate.snapshot) || plan.steps.length !== policy.plan?.length) return false;
        if (candidate.execution.status === 'running') {
          const native = store.getNativeTextAuthorization(candidate.id);
          if (!native || !['active', 'exhausted'].includes(native.status) || native.revokedAt || native.expiresAt <= now()
            || native.grantHandoffId !== candidate.id || native.snapshotDigest !== hash(candidate.snapshot)
            || native.employeeId !== DEFAULT_CEO_AGENT_ID
            || !hasCurrentSession(candidate)) return false;
        }
        return policy.plan.some((authorized) => {
          const live = plan.steps.find((item) => item.id === authorized.id);
          return live && live.status === 'planned' && live.title === authorized.title
            && live.acceptance === authorized.acceptance && live.executionKind === 'local_text'
            && authorized.executionKind === 'local_text' && authorized.assigneeId
            && policy.participants?.[authorized.assigneeId]?.roles?.includes('executor');
        }) && policy.plan.every((authorized) => {
          const live = plan.steps.find((item) => item.id === authorized.id);
          return live && live.title === authorized.title && live.acceptance === authorized.acceptance
            && live.executionKind === authorized.executionKind
            && (!live.assigneeId || live.assigneeId === authorized.assigneeId)
            && (!live.reviewerAgentId || live.reviewerAgentId === authorized.reviewerAgentId);
        });
      } catch { return false; }
    };
    const candidates = store.listHandoffs({ cardId: scope.cardId, agentId: DEFAULT_CEO_AGENT_ID,
      persistedExecutionStatuses: ['pending', 'running'], includeNativeUsage: false });
    const reusable = candidates.find((candidate) => canReuse(candidate, true));
    if (reusable) {
      const generation = existingLink ? (store.db.prepare('SELECT handoff_generation FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?').get(subject.subject_id)?.handoff_generation ?? 0) : 0;
      return store.transaction(() => attach(reusable, generation));
    }
    const existingTask = store.db.prepare(`SELECT i.handoff_id AS handoffId FROM workbench_agent_discovery_ceo_inbox i
      JOIN workbench_handoffs h ON h.id=i.handoff_id WHERE i.card_id=? AND i.project_name IS ?
        AND h.agent_id=? AND h.execution_status IN ('pending','running') ORDER BY i.created_at LIMIT 1`)
      .get(scope.cardId, scope.projectName ?? null, DEFAULT_CEO_AGENT_ID);
    if (existingTask) {
      const handoff = store.getHandoff(existingTask.handoffId);
      if (handoff && canReuse(handoff) && handoff.execution.status === 'pending') return store.transaction(() => attach(handoff));
    }
    const generation = existingLink ? (store.db.prepare('SELECT handoff_generation FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?').get(subject.subject_id)?.handoff_generation ?? 0) + 1 : 0;
    const handoff = store.createHandoff({ requestId: stableRequestId(`discovery-ceo:${subject.subject_id}:${generation}`),
      goal: '已完成的发现审核待查看。使用发现主题工具读取本任务关联的冻结建议包；本任务不包含源任务正文。',
      cardId: scope.cardId, agentId: DEFAULT_CEO_AGENT_ID }, (created) => attach(created, generation));
    return handoff;
  }
  function ensureCeoInbox(subjectId) {
    let subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    if (subject?.status === 'pending_user' && subject.pending_user_request_id) {
      assertAcceptedProof(subjectId);
      const resolved = resolveOwnerDecision(subject);
      if (resolved.decision?.status === 'accepted') subject = normalizeAcceptedOwnerDecision(subject, resolved.decision);
    }
    if (!subject || !['accepted','rework','rejected'].includes(subject.status) || !subject.packet_digest) return null;
    return ensureCeoInboxHandoff(subject);
  }
  function ownerDecisionRequest(subject) {
    if (!subject?.pending_user_request_id) return null;
    return store.listReviewRequests({ handoffIds: [subject.review_handoff_id] }).find((item) => item.id === subject.pending_user_request_id) ?? null;
  }
  function assertAcceptedOwnerDecision(subject) {
    const request = ownerDecisionRequest(subject);
    if (!request || request.status !== 'accepted' || request.decidedBy !== 'owner' || request.risk === 'ordinary'
      || request.handoffId !== subject.review_handoff_id || request.sessionId !== subject.reviewer_session_id
      || request.resultBinding === 'stale') {
      throw new Error('agent-discovery-owner-decision-stale');
    }
    try { store.assertReviewResultCurrent(request); }
    catch { throw new Error('agent-discovery-owner-decision-stale'); }
    return request;
  }
  function resolveOwnerDecision(subject) {
    const request = ownerDecisionRequest(subject);
    if (!request || request.handoffId !== subject.review_handoff_id || request.sessionId !== subject.reviewer_session_id
      || request.risk === 'ordinary') {
      throw new Error('agent-discovery-owner-decision-stale');
    }
    if (request.status === 'accepted') return { decision: assertAcceptedOwnerDecision(subject) };
    if (request.status === 'rejected') return { decision: request };
    if (request.status === 'pending_user') return { decision: request };
    throw new Error('agent-discovery-owner-decision-stale');
  }
  function normalizeAcceptedOwnerDecision(subject, request = assertAcceptedOwnerDecision(subject)) {
    assertAcceptedOwnerDecision(subject);
    if (subject.status === 'accepted') return subject;
    const changed = store.transaction(() => store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET status='accepted',
      execution_status='awaiting_authorization',updated_at=? WHERE subject_id=? AND status='pending_user' AND pending_user_request_id=?
        AND packet_digest=? AND reviewer_result_digest=? AND EXISTS (SELECT 1 FROM workbench_review_requests r
          WHERE r.id=? AND r.status='accepted' AND r.decided_by='owner' AND r.handoff_id=? AND r.session_id=? AND r.result_digest=?)`)
      .run(new Date(now()).toISOString(), subject.subject_id, request.id, subject.packet_digest, subject.reviewer_result_digest,
        request.id, request.handoffId, request.sessionId, request.resultDigest));
    if (Number(changed.changes) !== 1) throw new Error('agent-discovery-owner-decision-stale');
    return store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subject.subject_id);
  }
  const owner = () => { if (isOwnerAction() !== true) throw new Error('agent-discovery-owner-required'); };
  const previews = new Map();
  const prunePreviews = () => { for (const [key, value] of previews) if (value.expiresAt <= now()) previews.delete(key); };
  const hasCurrentModelGrant = (handoff) => {
    const grant = store.getNativeTextAuthorization(handoff.id);
    return Boolean(grant && ['active','exhausted'].includes(grant.status) && !grant.revokedAt && grant.expiresAt > now()
      && grant.handoffId === handoff.id && grant.grantHandoffId === handoff.id && grant.employeeId === handoff.agentId
      && grant.snapshotDigest === hash(handoff.snapshot) && handoff.execution.status === 'running'
      && handoff.execution.sessionId && handoff.execution.requestId);
  };
  const currentContext = (handoff, { allowTaskData = true } = {}) => {
    const card = handoff?.snapshot?.card;
    if (!handoff?.id || !card?.id) throw new Error('agent-discovery-card-required');
    const liveCard = store.getCard(card.id);
    if (!liveCard || liveCard.projectName !== (card.projectName ?? null) || liveCard.responsibleAgentId !== handoff.agentId) throw new Error('agent-discovery-card-context-changed');
    const hasAccounts = allowTaskData && Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_preview_douyin_accounts'").get());
    const account = hasAccounts ? store.db.prepare(`SELECT account_identity AS accountIdentity FROM workbench_preview_douyin_accounts WHERE card_id=?`).get(card.id) ?? null : null;
    const snapshot = account && store.db.prepare(`SELECT snapshot_id AS snapshotId,observed_at AS observedAt,works_json AS worksJson FROM workbench_preview_douyin_snapshots WHERE account_identity=? ORDER BY observed_at DESC LIMIT 1`).get(account.accountIdentity);
    let publishedWorks = [];
    if (snapshot) {
      const works = JSON.parse(snapshot.worksJson);
      publishedWorks = works.filter((work) => work.visibility === 'published').map((work) => ({ workId: work.workId, title: work.title, releaseDate: work.releaseDate }));
    }
    const grant = allowTaskData ? store.getNativeTextAuthorization(handoff.id) : null;
    const hasArchiveBindingTable = grant?.allowArchiveExcerpts && Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='archive_workspace_location'").get());
    const archiveBindingId = hasArchiveBindingTable
      ? store.db.prepare('SELECT binding_id AS bindingId FROM archive_workspace_location WHERE id=1').get()?.bindingId ?? null : null;
    const archiveScope = archiveBindingId
      ? store.getNativeTextArchiveScopeForCard({ cardId: card.id, agentId: handoff.agentId, archiveBindingId }) : null;
    if (grant?.allowArchiveExcerpts && (!archiveScope || archiveScope.archiveScopeDigest !== grant.archiveScopeDigest)) {
      throw new Error('agent-discovery-archive-scope-changed');
    }
    const readablePath = (file) => archiveScope?.readGrants.some((item) => item.archiveBindingId === archiveBindingId
      && (file === item.path || file.startsWith(`${item.path.replace(/\/$/u, '')}/`))) === true;
    const archiveReferences = archiveScope
      ? archiveScope.linkedPaths.filter((file) => readablePath(file) && file.toLowerCase().endsWith('.md'))
      : [];
    return { handoffId: handoff.id, actorId: handoff.agentId, sessionId: handoff.execution.sessionId ?? null, requestId: handoff.execution.requestId ?? null,
      cardId: card.id, projectName: card.projectName ?? null, responsibleAgentId: liveCard.responsibleAgentId,
      accountIdentity: account?.accountIdentity ?? null, snapshotId: snapshot?.snapshotId ?? null,
      snapshotDigest: snapshot ? hash({ snapshotId: snapshot.snapshotId, observedAt: snapshot.observedAt, works: snapshot.worksJson }) : null,
      handoffSnapshotDigest: hash(handoff.snapshot), goalDigest: hash(handoff.goal ?? ''),
      authorizationId: grant?.authorizationId ?? null, archiveBindingId: archiveScope ? archiveBindingId : null,
      archiveScopeDigest: archiveScope?.archiveScopeDigest ?? null,
      publishedWorks, archiveReferences };
  };
  function subjectTextSnapshot(subjectId, subjectType, proposalId) {
    const proposal = get(proposalId);
    if (!proposal) throw new Error('agent-discovery-proposal-unavailable');
    const recommendation = subjectType === 'recommendation'
      ? store.db.prepare(`SELECT recommendation_id AS recommendationId,candidate_id AS candidateId,rationale,limitations,adoption_advice AS adoptionAdvice
        FROM workbench_agent_discovery_recommendations WHERE recommendation_id=? AND proposal_id=?`).get(subjectId, proposalId) : null;
    if (subjectType === 'recommendation' && !recommendation) throw new Error('agent-discovery-recommendation-unavailable');
    return { subjectId, subjectType, proposal: { kind: proposal.kind, publicTopic: proposal.publicTopic, rationale: proposal.rationale,
      limitations: proposal.limitations, adoptionAdvice: proposal.adoptionAdvice }, ...(recommendation ? { recommendation } : {}) };
  }
  function createReviewSubject({ subjectId, subjectType, proposalId, handoff, scope, persist, parentSubjectId = null }) {
    if (typeof persist !== 'function') throw new Error('agent-discovery-subject-persist-required');
    const baseSourceScope = { ...scope,
      sourceHandoffId: handoff.id, sourceActorId: handoff.agentId,
      sourceSessionId: handoff.execution.sessionId ?? null, sourceRequestId: handoff.execution.requestId ?? null,
      sourceGoalDigest: hash(handoff.goal ?? ''), sourceSnapshotDigest: hash(handoff.snapshot), parentSubjectId,
      parentPacketDigest: parentSubjectId ? store.db.prepare('SELECT packet_digest AS packetDigest FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(parentSubjectId)?.packetDigest ?? null : null,
      parentReviewResultDigest: parentSubjectId ? store.db.prepare('SELECT reviewer_result_digest AS resultDigest FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(parentSubjectId)?.resultDigest ?? null : null };
    const employee = store.getEnabledAgentProfile(handoff.agentId);
    const managerAgentId = employee?.managerId ?? null;
    let managerHandoffId = null;
    let managerHandoffRequired = false;
    if (managerAgentId) {
      const existingSubject = store.db.prepare(`SELECT manager_handoff_id AS managerHandoffId FROM workbench_agent_discovery_review_subjects
        WHERE source_handoff_id=? AND manager_agent_id=? AND status IN ('awaiting_supervisor','review_assigned')
          AND manager_handoff_id IS NOT NULL ORDER BY created_at LIMIT 1`).get(handoff.id, managerAgentId);
      const existingManagerTask = existingSubject && store.getHandoff(existingSubject.managerHandoffId);
      if (existingManagerTask && ['pending', 'running'].includes(existingManagerTask.execution.status)
        && existingManagerTask.cardId === handoff.cardId
        && existingManagerTask.snapshot?.card?.projectName === handoff.snapshot?.card?.projectName) {
        managerHandoffId = existingManagerTask.id;
      }
      const workflow = getGoalWorkflow();
      const currentParent = workflow?.getCurrentDispatchedAttempt(handoff.id);
      const parent = currentParent && store.getHandoff(currentParent.parentHandoffId);
      if (parent?.agentId === managerAgentId && parent.cardId === handoff.cardId) {
        if (managerHandoffId && managerHandoffId !== parent.id) throw new Error('agent-discovery-source-already-owned-by-other-workflow');
        managerHandoffId = parent.id;
      } else if (!managerHandoffId) managerHandoffRequired = true;
    }
    const write = (boundManagerHandoffId) => {
      persist();
      const proposal = get(proposalId);
      const resultRow = store.db.prepare('SELECT result_json FROM workbench_agent_discovery_proposals WHERE proposal_id=?').get(proposalId);
      let searchResult = null;
      try { searchResult = resultRow?.result_json ? JSON.parse(resultRow.result_json) : null; } catch {}
      const submittedReceipt = Array.isArray(searchResult?.receipt?.retrievals)
        ? searchResult.receipt.retrievals.filter((item) => item.approvalId === proposal?.approvalId).map((item) => ({
          approvalId: item.approvalId, candidateId: item.candidateId, title: item.title, sourceTitle: item.sourceTitle,
          canonicalUrl: item.canonicalUrl, host: item.host,
        })) : [];
      const sourceScope = { ...baseSourceScope, submittedContentDigest: hash(subjectTextSnapshot(subjectId, subjectType, proposalId)),
        submittedApprovalId: proposal?.approvalId ?? null, submittedReceiptJson: JSON.stringify(submittedReceipt),
        submittedReceiptDigest: hash(submittedReceipt) };
      const at = new Date(now()).toISOString();
      store.db.prepare(`INSERT INTO workbench_agent_discovery_review_subjects
        (subject_id,subject_type,proposal_id,source_handoff_id,source_scope_json,source_scope_digest,manager_agent_id,manager_handoff_id,status,parent_subject_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(subjectId, subjectType, proposalId, handoff.id, JSON.stringify(sourceScope),
        hash(sourceScope), managerAgentId, boundManagerHandoffId, 'awaiting_supervisor', parentSubjectId, at, at);
    };
    if (managerHandoffRequired) {
      const taskGoal = `主管筛选Agent建议 ${subjectId}。仅使用本任务提案与公开检索回执；核对来源范围并指定独立审核人。`;
      const managerTask = store.createHandoff({ goal: taskGoal, cardId: handoff.cardId, agentId: managerAgentId,
        requestId: subjectId }, (created) => write(created.id));
      managerHandoffId = managerTask.id;
    } else store.transaction(() => write(managerHandoffId));
    return { subjectId, managerHandoffId, managerAgentId, status: 'awaiting_supervisor',
      ...(managerAgentId ? {} : { blockedReason: 'manager-not-configured' }) };
  }
  const hasApprovedDataScope = (handoff) => {
    if (!handoff?.id) return false;
    const row = store.db.prepare(`SELECT * FROM workbench_agent_discovery_context_grants WHERE handoff_id=? AND status='active'`).get(handoff.id);
    if (!row || row.expires_at <= now() || !hasCurrentModelGrant(handoff)) return false;
    try { return hash(currentContext(handoff, { allowTaskData: true })) === row.context_digest; } catch { return false; }
  };
  const digestFor = (proposal) => {
    const handoffId = proposal.handoffId ?? proposal.handoff_id;
    const handoff = store.getHandoff(handoffId);
    const approved = proposal.dataAccessStatus === 'approved' && hasApprovedDataScope(handoff);
    const contextGrant = approved ? store.db.prepare(`SELECT grant_id AS grantId FROM workbench_agent_discovery_context_grants WHERE handoff_id=? AND status='active'`).get(handoffId) : null;
    return hash({ context: currentContext(handoff, { allowTaskData: approved }), contextGrantId: contextGrant?.grantId ?? null });
  };
  function previewContext(handoffId) {
    owner();
    prunePreviews();
    if (previews.size >= 128) throw new Error('agent-discovery-context-preview-limit');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || !hasCurrentModelGrant(handoff)) throw new Error('agent-discovery-current-task-grant-required');
    const context = currentContext(handoff, { allowTaskData: true });
    const previewDigest = hash(context);
    previews.set(previewDigest, { handoffId, previewDigest, context, expiresAt: now() + 10 * 60_000 });
    return { handoffId, cardId: context.cardId, projectName: context.projectName, accountIdentity: context.accountIdentity,
      snapshotId: context.snapshotId, publishedWorks: context.publishedWorks, archivePathReferences: context.archiveReferences,
      contextDigest: previewDigest, expiresAt: now() + 10 * 60_000, confirmationRequired: true };
  }
  function approveContext({ handoffId, expectedContextDigest, acknowledgeScope, ttlMinutes = 60 }) {
    owner();
    const preview = previews.get(expectedContextDigest);
    if (!preview || preview.expiresAt <= now() || preview.handoffId !== handoffId || acknowledgeScope !== true
      || !Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 120) throw new Error('agent-discovery-context-approval-invalid');
    const handoff = store.getHandoff(handoffId);
    if (!handoff || !hasCurrentModelGrant(handoff) || hash(currentContext(handoff, { allowTaskData: true })) !== preview.previewDigest) throw new Error('agent-discovery-context-changed');
    const grantId = randomUUID();
    const expiresAt = now() + ttlMinutes * 60_000;
    store.db.prepare(`INSERT INTO workbench_agent_discovery_context_grants (handoff_id,grant_id,context_digest,status,expires_at,created_at)
      VALUES (?,?,?,'active',?,?) ON CONFLICT(handoff_id) DO UPDATE SET grant_id=excluded.grant_id,context_digest=excluded.context_digest,status='active',expires_at=excluded.expires_at,created_at=excluded.created_at`)
      .run(handoffId, grantId, preview.previewDigest, expiresAt, new Date(now()).toISOString());
    previews.delete(expectedContextDigest);
    return { handoffId, grantId, contextDigest: preview.previewDigest, expiresAt, status: 'active' };
  }
  function revokeContext({ handoffId, grantId }) {
    owner();
    if (!safeText(handoffId, 120) || !safeText(grantId, 120)) throw new Error('agent-discovery-context-revoke-invalid');
    const changed = store.db.prepare(`UPDATE workbench_agent_discovery_context_grants SET status='revoked' WHERE handoff_id=? AND grant_id=? AND status='active'`)
      .run(handoffId, grantId);
    if (Number(changed.changes) !== 1) throw new Error('agent-discovery-context-grant-stale');
    return { handoffId, grantId, status: 'revoked' };
  }
  function submit({ handoff, kind, publicTopic, rationale, limitations, adoptionAdvice, parentSubjectId = null }) {
    if (!['topic','github'].includes(kind) || !safeText(publicTopic, 120) || !safeText(rationale, 2000)
      || !safeText(limitations, 1000) || !safeText(adoptionAdvice, 1000)) throw new Error('agent-discovery-proposal-invalid');
    const hasModelGrant = hasCurrentModelGrant(handoff);
    const hasDataApproval = hasApprovedDataScope(handoff);
    const reworkBinding = store.db.prepare(`SELECT parent_subject_id AS parentSubjectId,author_agent_id AS authorAgentId
      FROM workbench_agent_discovery_rework_tasks WHERE handoff_id=?`).get(handoff.id);
    if (reworkBinding ? parentSubjectId !== reworkBinding.parentSubjectId || handoff.agentId !== reworkBinding.authorAgentId
      : parentSubjectId !== null) throw new Error('agent-discovery-rework-parent-required');
    if (parentSubjectId) {
      const parent = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(parentSubjectId);
      if (!parent || parent.status !== 'rework') throw new Error('agent-discovery-rework-parent-stale');
      assertSubjectManagerCurrent(parent);
      assertSourceScopeCurrent(parent);
      reviewFeedback(parent);
    }
    const context = currentContext(handoff, { allowTaskData: hasDataApproval });
    const proposalId = randomUUID();
    const contextGrant = hasDataApproval ? store.db.prepare(`SELECT grant_id AS grantId FROM workbench_agent_discovery_context_grants WHERE handoff_id=? AND status='active'`).get(handoff.id) : null;
    const digest = hash({ context, contextGrantId: contextGrant?.grantId ?? null });
    const supervisor = createReviewSubject({ subjectId: proposalId, subjectType: 'proposal', proposalId, handoff, scope: context, parentSubjectId, persist: () => {
      store.db.prepare(`INSERT INTO workbench_agent_discovery_proposals
        (proposal_id,handoff_id,kind,public_topic,rationale,limitations,adoption_advice,card_id,project_name,account_identity,snapshot_id,status,model_authorization_status,data_access_status,approval_id,context_digest,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'submitted_for_review',?,?,NULL,?,?)`).run(proposalId, handoff.id, kind, publicTopic.trim(), rationale.trim(), limitations.trim(), adoptionAdvice.trim(),
        context.cardId, context.projectName, context.accountIdentity, context.snapshotId, hasModelGrant ? 'active' : 'pending', hasDataApproval ? 'approved' : 'pending', digest, new Date(now()).toISOString());
    } });
    return { proposalId, status: 'submitted_for_review', modelAuthorizationStatus: hasModelGrant ? 'active' : 'pending', dataAccessStatus: hasDataApproval ? 'approved' : 'pending', searchStatus: 'pending_owner_approval', supervisor };
  }
  function readContext(handoff) {
    if (!hasApprovedDataScope(handoff)) return { cardId: handoff.snapshot.card.id, projectName: handoff.snapshot.card.projectName ?? null,
      dataAccessStatus: 'pending_owner_approval', publishedWorks: [], archivePathReferences: [], note: '此任务尚无本功能专属账号、作品和档案范围批准。' };
    const context = currentContext(handoff, { allowTaskData: true });
    return { cardId: context.cardId, projectName: context.projectName, hasBoundAccount: Boolean(context.accountIdentity),
      dataAccessStatus: 'approved',
      latestSnapshotId: context.snapshotId, publishedWorks: context.publishedWorks, archivePathReferences: context.archiveReferences,
      note: '仅返回允许档案的路径引用；正文仅能通过现有 task-scoped read 授权读取。' };
  }
  function get(proposalId) {
    return store.db.prepare(`SELECT proposal_id AS proposalId,handoff_id AS handoffId,kind,public_topic AS publicTopic,rationale,limitations,
      adoption_advice AS adoptionAdvice,card_id AS cardId,project_name AS projectName,account_identity AS accountIdentity,
      snapshot_id AS snapshotId,status,model_authorization_status AS modelAuthorizationStatus,data_access_status AS dataAccessStatus,approval_id AS approvalId,context_digest AS contextDigest,created_at AS createdAt
      FROM workbench_agent_discovery_proposals WHERE proposal_id=?`).get(proposalId) ?? null;
  }
  function list() {
    owner();
    return store.db.prepare(`SELECT proposal_id AS proposalId,handoff_id AS handoffId,kind,public_topic AS publicTopic,rationale,limitations,
      adoption_advice AS adoptionAdvice,card_id AS cardId,project_name AS projectName,account_identity AS accountIdentity,
      snapshot_id AS snapshotId,status,model_authorization_status AS modelAuthorizationStatus,data_access_status AS dataAccessStatus,approval_id AS approvalId,result_json AS resultJson,created_at AS createdAt
      FROM workbench_agent_discovery_proposals ORDER BY created_at DESC LIMIT 100`).all().map((row) => {
        const { resultJson, ...proposal } = row;
        let result = null;
        try { result = resultJson ? JSON.parse(resultJson) : null; } catch {}
        const toReviewView = (assignment) => assignment ? { ...assignment,
          managerTaskStatus: store.getHandoff(assignment.managerHandoffId)?.execution.status ?? null,
          reviewTaskStatus: store.getHandoff(assignment.reviewHandoffId)?.execution.status ?? null,
          adoptionTaskStatus: store.getHandoff(assignment.adoptionHandoffId)?.execution.status ?? null,
          ceoHandoffStatus: store.getHandoff(assignment.ceoHandoffId)?.execution.status ?? null } : null;
        const proposalReview = toReviewView(store.db.prepare(`SELECT subject_id AS subjectId,status AS reviewStatus,execution_status AS executionStatus,
          manager_agent_id AS managerAgentId,
          manager_handoff_id AS managerHandoffId,review_handoff_id AS reviewHandoffId,pending_user_request_id AS pendingUserRequestId,
          adoption_handoff_id AS adoptionHandoffId,reviewer_result_digest AS reviewerResultDigest,
          (SELECT handoff_id FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=workbench_agent_discovery_review_subjects.subject_id) AS ceoHandoffId
          FROM workbench_agent_discovery_review_subjects WHERE subject_id=?`).get(proposal.proposalId) ?? null);
        const recommendations = store.db.prepare(`SELECT recommendation_id AS recommendationId,candidate_id AS candidateId,rationale,limitations,adoption_advice AS adoptionAdvice,status,created_at AS createdAt
          FROM workbench_agent_discovery_recommendations WHERE proposal_id=? ORDER BY created_at`).all(proposal.proposalId).map((item) => ({ ...item,
          reviewAssignment: toReviewView(store.db.prepare(`SELECT subject_id AS subjectId,status AS reviewStatus,execution_status AS executionStatus,
            manager_agent_id AS managerAgentId,manager_handoff_id AS managerHandoffId,
            review_handoff_id AS reviewHandoffId,pending_user_request_id AS pendingUserRequestId,adoption_handoff_id AS adoptionHandoffId,reviewer_result_digest AS reviewerResultDigest,
            (SELECT handoff_id FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=workbench_agent_discovery_review_subjects.subject_id) AS ceoHandoffId
            FROM workbench_agent_discovery_review_subjects WHERE subject_id=?`).get(item.recommendationId) ?? null) }));
        const contextGrant = store.db.prepare(`SELECT grant_id AS grantId,status FROM workbench_agent_discovery_context_grants WHERE handoff_id=?`).get(proposal.handoffId) ?? null;
        const scopedRetrievals = Array.isArray(result?.receipt?.retrievals)
          ? result.receipt.retrievals.filter((item) => item.approvalId === proposal.approvalId).map((item) => ({
            candidateId: item.candidateId, title: item.title, sourceTitle: item.sourceTitle, canonicalUrl: item.canonicalUrl, host: item.host,
          })) : [];
        return { ...proposal, reviewAssignment: proposalReview, contextGrantId: contextGrant?.grantId ?? null, dataAccessCurrent: proposal.dataAccessStatus === 'approved' && hasApprovedDataScope(store.getHandoff(proposal.handoffId)),
          candidateIds: scopedRetrievals.map((item) => item.candidateId).filter(Boolean), receipt: result ? { retrievals: scopedRetrievals } : null, recommendations };
      });
  }
  function readForHandoff(handoff) {
    return store.db.prepare(`SELECT proposal_id AS proposalId,kind,public_topic AS publicTopic,status,model_authorization_status AS modelAuthorizationStatus,data_access_status AS dataAccessStatus,approval_id AS approvalId,result_json AS resultJson,context_digest AS contextDigest
      FROM workbench_agent_discovery_proposals WHERE handoff_id=? ORDER BY created_at DESC LIMIT 20`).all(handoff.id).map((row) => {
        if (digestFor({ handoff_id: handoff.id, modelAuthorizationStatus: row.modelAuthorizationStatus, dataAccessStatus: row.dataAccessStatus }) !== row.contextDigest) {
          return { proposalId: row.proposalId, kind: row.kind, publicTopic: row.publicTopic, status: row.status, contextStatus: 'changed', candidates: [] };
        }
        let result = null;
        try { result = row.resultJson ? JSON.parse(row.resultJson) : null; } catch {}
        const candidates = Array.isArray(result?.receipt?.retrievals) ? result.receipt.retrievals.filter((item) => item.approvalId === row.approvalId).map((item) => ({
          candidateId: item.candidateId, title: item.title, sources: [{ sourceTitle: item.sourceTitle, sourceUrl: item.canonicalUrl }]
        })) : [];
        return { proposalId: row.proposalId, kind: row.kind, publicTopic: row.publicTopic, status: row.status,
          candidateIds: Array.isArray(result?.candidateIds) ? result.candidateIds : [], candidates };
      });
  }
  function reviewFeedback(subject) {
    if (!subject || !['rework','rejected'].includes(subject.status)) throw new Error('agent-discovery-review-feedback-unavailable');
    const review = store.getHandoff(subject.review_handoff_id);
    let summary;
    try { summary = JSON.parse(review?.execution?.result?.summary ?? ''); } catch { throw new Error('agent-discovery-review-feedback-unavailable'); }
    const captured = getGoalWorkflow()?.captureCompletedDiscoveryReview?.(subject.review_handoff_id);
    if (!review || review.execution.status !== 'completed' || review.execution.sessionId !== subject.reviewer_session_id
      || review.execution.requestId !== subject.reviewer_request_id || hash(review.execution.result) !== subject.reviewer_result_digest
      || !captured || captured.subjectId !== subject.subject_id || captured.packetDigest !== subject.packet_digest
      || captured.resultDigest !== subject.reviewer_result_digest || captured.decision !== summary.decision
      || !['rework','reject'].includes(summary.decision) || typeof summary.note !== 'string' || !summary.note.trim()) {
      throw new Error('agent-discovery-review-feedback-stale');
    }
    return { decision: summary.decision, note: summary.note, checks: Array.isArray(summary.checks) ? summary.checks : [] };
  }
  function readSubjectForHandoff(handoff, subjectId) {
    if (!handoff?.id || handoff.execution.status !== 'running' || !handoff.execution.sessionId || !handoff.execution.requestId
      || !hasCurrentSession(handoff)) {
      throw new Error('agent-discovery-subject-reader-scope-required');
    }
    if (subjectId === undefined) {
      const rows = store.db.prepare(`SELECT * FROM workbench_agent_discovery_review_subjects
        WHERE manager_handoff_id=? OR adoption_handoff_id=? ORDER BY created_at`).all(handoff.id, handoff.id);
      const visible = rows.filter((row) => (row.manager_handoff_id === handoff.id && row.manager_agent_id === handoff.agentId
        && ['awaiting_supervisor', 'review_assigned', 'rework', 'rejected'].includes(row.status))
        || (row.adoption_handoff_id === handoff.id && row.status === 'adopted_pending'));
      if (handoff.agentId === DEFAULT_CEO_AGENT_ID) {
        visible.push(...store.db.prepare(`SELECT s.* FROM workbench_agent_discovery_review_subjects s
          JOIN workbench_agent_discovery_ceo_inbox i ON i.subject_id=s.subject_id
          WHERE i.handoff_id=? ORDER BY i.created_at`).all(handoff.id));
      }
      visible.push(...store.db.prepare(`SELECT s.* FROM workbench_agent_discovery_review_subjects s
        JOIN workbench_agent_discovery_rework_tasks r ON r.parent_subject_id=s.subject_id
        WHERE r.handoff_id=? AND s.status='rework'`).all(handoff.id));
      const unique = new Map();
      for (const row of visible) {
        try {
          const managerRead = row.manager_handoff_id === handoff.id && row.manager_agent_id === handoff.agentId
            && ['awaiting_supervisor', 'review_assigned', 'rework', 'rejected'].includes(row.status);
          const adoptionRead = row.status === 'adopted_pending' && row.adoption_handoff_id === handoff.id;
          const reworkRead = row.status === 'rework' && Boolean(store.db.prepare(`SELECT 1 FROM workbench_agent_discovery_rework_tasks
            WHERE handoff_id=? AND parent_subject_id=? AND author_agent_id=?`).get(handoff.id, row.subject_id, handoff.agentId));
          const scope = JSON.parse(row.source_scope_json);
          const ceoRead = handoff.agentId === DEFAULT_CEO_AGENT_ID && ['accepted', 'pending_user', 'adopted_pending', 'rework', 'rejected'].includes(row.status)
            && store.db.prepare('SELECT 1 FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=? AND handoff_id=?').get(row.subject_id, handoff.id)
            && handoff.snapshot?.card?.id === scope.cardId && handoff.snapshot?.card?.projectName === scope.projectName;
          assertSubjectManagerCurrent(row);
          assertSourceScopeCurrent(row);
          if ((adoptionRead || ceoRead) && row.status !== 'rework' && row.status !== 'rejected') assertAcceptedProof(row.subject_id);
          unique.set(row.subject_id, { subjectId: row.subject_id, subjectType: row.subject_type, status: row.status,
            managerHandoffId: row.manager_handoff_id, reviewHandoffId: row.review_handoff_id,
            adoptionHandoffId: row.adoption_handoff_id, pendingUserRequestId: row.pending_user_request_id });
        } catch {}
      }
      return { items: [...unique.values()], note: '仅列出当前任务可见建议ID与状态；逐项读取仍会复核绑定与凭证。' };
    }
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    if (!subject) {
      throw new Error('agent-discovery-subject-reader-scope-required');
    }
    const managerRead = subject.manager_handoff_id === handoff.id && subject.manager_agent_id === handoff.agentId
      && ['awaiting_supervisor', 'review_assigned', 'rework', 'rejected'].includes(subject.status);
    const adoptionRead = subject.status === 'adopted_pending' && subject.adoption_handoff_id === handoff.id;
    const ceoRead = handoff.agentId === DEFAULT_CEO_AGENT_ID && ['accepted', 'rework', 'rejected', 'pending_user', 'adopted_pending'].includes(subject.status)
      && store.db.prepare('SELECT 1 FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=? AND handoff_id=?').get(subjectId, handoff.id)
      && handoff.snapshot?.card?.id === JSON.parse(subject.source_scope_json).cardId
      && handoff.snapshot?.card?.projectName === JSON.parse(subject.source_scope_json).projectName;
    const reworkRead = subject.status === 'rework' && Boolean(store.db.prepare(`SELECT 1 FROM workbench_agent_discovery_rework_tasks
      WHERE handoff_id=? AND parent_subject_id=? AND author_agent_id=?`).get(handoff.id, subjectId, handoff.agentId));
    if (!managerRead && !ceoRead && !adoptionRead && !reworkRead) throw new Error('agent-discovery-subject-reader-scope-required');
    assertSubjectManagerCurrent(subject);
    assertSourceScopeCurrent(subject);
    if (subject.screening_json && ['review_assigned', 'accepted', 'pending_user', 'adopted_pending'].includes(subject.status)) {
      assertSourceOriginCurrent(subject);
    }
    if ((adoptionRead || (ceoRead && !managerRead)) && subject.status !== 'rework' && subject.status !== 'rejected') assertAcceptedProof(subjectId);
    return { subjectId, status: subject.status, managerAgentId: subject.manager_agent_id,
      managerHandoffId: subject.manager_handoff_id, reviewHandoffId: subject.review_handoff_id,
      pendingUserRequestId: subject.pending_user_request_id, adoptionHandoffId: subject.adoption_handoff_id,
      parentSubjectId: subject.parent_subject_id ?? null, packet: subjectPacket(subjectId),
      ...(subject.status === 'rework' || subject.status === 'rejected' ? { reviewFeedback: reviewFeedback(subject) } : {}),
      note: '仅含本项已提交建议、公开回执和已完成审核意见；不包含源任务结果、账号正文或档案正文。' };
  }
  function createReworkTask({ handoff, subjectId, assertCurrent = () => {} }) {
    const currentCeo = assertCurrentCeo(handoff, subjectId, assertCurrent);
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    if (!subject || subject.status !== 'rework') throw new Error('agent-discovery-rework-unavailable');
    assertSubjectManagerCurrent(subject);
    assertSourceScopeCurrent(subject);
    reviewFeedback(subject);
    const scope = JSON.parse(subject.source_scope_json);
    const author = store.getEnabledAgentProfile(scope.sourceActorId);
    if (!author || author.status !== 'enabled' || author.projectName !== null && author.projectName !== scope.projectName) {
      throw new Error('agent-discovery-rework-author-unavailable');
    }
    const existing = store.db.prepare(`SELECT handoff_id AS handoffId FROM workbench_agent_discovery_rework_tasks
      WHERE parent_subject_id=? AND author_agent_id=? ORDER BY created_at DESC LIMIT 1`).get(subjectId, author.id);
    const prior = existing && store.getHandoff(existing.handoffId);
    if (prior) return { subjectId, handoffId: prior.id, status: prior.execution.status };
    const created = store.createHandoff({ requestId: stableRequestId(`discovery-rework:${subjectId}:${subject.reviewer_result_digest}`),
      goal: '请依据本任务可读取的已审核反馈，重新整理并提交一份新的发现建议；不得直接采纳旧建议。',
      cardId: scope.cardId, agentId: author.id }, (task) => {
      assertCurrentCeo(currentCeo, subjectId, assertCurrent);
      store.db.prepare(`INSERT INTO workbench_agent_discovery_rework_tasks
        (handoff_id,parent_subject_id,card_id,project_name,author_agent_id,review_result_digest,created_at)
        VALUES (?,?,?,?,?,?,?)`).run(task.id, subjectId, scope.cardId, scope.projectName ?? null, author.id,
        subject.reviewer_result_digest, new Date(now()).toISOString());
    });
    return { subjectId, handoffId: created.id, authorAgentId: author.id, status: created.execution.status };
  }
  function submitRecommendation({ handoff, proposalId, candidateId, rationale, limitations, adoptionAdvice }) {
    if (!safeText(proposalId, 120) || !safeText(candidateId, 120) || !safeText(rationale, 2000)
      || !safeText(limitations, 1000) || !safeText(adoptionAdvice, 1000)) throw new Error('agent-discovery-recommendation-invalid');
    const proposal = get(proposalId);
    if (!proposal || proposal.handoffId !== handoff.id || !['topic','github'].includes(proposal.kind) || proposal.status !== 'pending_evaluation') throw new Error('agent-discovery-proposal-unavailable');
    const proposalSubject = store.db.prepare('SELECT source_scope_json FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(proposalId);
    if (!proposalSubject) throw new Error('agent-discovery-proposal-scope-unavailable');
    const originalProposalScope = JSON.parse(proposalSubject.source_scope_json);
    if (hash(subjectTextSnapshot(proposalId, 'proposal', proposalId)) !== originalProposalScope.submittedContentDigest
      || originalProposalScope.sourceHandoffId !== handoff.id || hash(handoff.snapshot) !== originalProposalScope.sourceSnapshotDigest
      || hash(handoff.goal ?? '') !== originalProposalScope.sourceGoalDigest) throw new Error('agent-discovery-context-changed');
    const receipt = store.db.prepare('SELECT result_json FROM workbench_agent_discovery_proposals WHERE proposal_id=?').get(proposalId);
    let results;
    try { results = JSON.parse(receipt.result_json); } catch { throw new Error('agent-discovery-search-evidence-unavailable'); }
    const candidate = results.receipt?.retrievals?.find((entry) => entry.candidateId === candidateId && entry.approvalId === proposal.approvalId);
    if (!candidate || (proposal.kind === 'github' && candidate.host !== 'github.com')) throw new Error('agent-discovery-candidate-outside-proposal-evidence');
    const recommendationId = randomUUID();
    const currentContextGrant = hasApprovedDataScope(handoff);
    const scope = currentContext(handoff, { allowTaskData: currentContextGrant });
    const supervisor = createReviewSubject({ subjectId: recommendationId, subjectType: 'recommendation', proposalId, handoff, scope, persist: () => {
      store.db.prepare(`INSERT INTO workbench_agent_discovery_recommendations
        (recommendation_id,proposal_id,candidate_id,rationale,limitations,adoption_advice,status,context_digest,created_at)
        VALUES (?,?,?,?,?,?,'submitted_for_review',?,?)`).run(recommendationId, proposalId, candidateId, rationale.trim(), limitations.trim(), adoptionAdvice.trim(), proposal.contextDigest, new Date(now()).toISOString());
    } });
    return { recommendationId, proposalId, candidateId, status: 'submitted_for_review', supervisor };
  }
  function subjectPacket(subjectId) {
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    if (!subject) throw new Error('agent-discovery-review-subject-unavailable');
    const proposal = get(subject.proposal_id);
    const scope = JSON.parse(subject.source_scope_json);
    if (!proposal) throw new Error('agent-discovery-proposal-unavailable');
    const submittedContent = subjectTextSnapshot(subjectId, subject.subject_type, proposal.proposalId);
    if (hash(submittedContent) !== scope.submittedContentDigest || scope.submittedApprovalId !== proposal.approvalId) {
      throw new Error('agent-discovery-submitted-content-changed');
    }
    const parentSubject = subject.subject_type === 'recommendation'
      ? store.db.prepare('SELECT source_scope_json FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(proposal.proposalId) : null;
    if (parentSubject) {
      const parentScope = JSON.parse(parentSubject.source_scope_json);
      if (hash(subjectTextSnapshot(proposal.proposalId, 'proposal', proposal.proposalId)) !== parentScope.submittedContentDigest) {
        throw new Error('agent-discovery-parent-proposal-changed');
      }
    }
    let reworkParent = null;
    if (subject.parent_subject_id) {
      const parent = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subject.parent_subject_id);
      if (!parent || parent.status !== 'rework' || parent.packet_digest !== scope.parentPacketDigest
        || parent.reviewer_result_digest !== scope.parentReviewResultDigest) throw new Error('agent-discovery-rework-parent-stale');
      assertSubjectManagerCurrent(parent);
      assertSourceScopeCurrent(parent);
      reworkParent = { subjectId: parent.subject_id, packetDigest: parent.packet_digest,
        reviewResultDigest: parent.reviewer_result_digest, reviewFeedback: reviewFeedback(parent) };
    }
    const resultRow = store.db.prepare('SELECT result_json FROM workbench_agent_discovery_proposals WHERE proposal_id=?').get(proposal.proposalId);
    let result = null;
    try { result = resultRow?.result_json ? JSON.parse(resultRow.result_json) : null; } catch {}
    const receipt = Array.isArray(result?.receipt?.retrievals) ? result.receipt.retrievals.filter((item) => item.approvalId === proposal.approvalId) : [];
    const safeReceipt = receipt.map((item) => ({ approvalId: item.approvalId, candidateId: item.candidateId,
      title: item.title, sourceTitle: item.sourceTitle, canonicalUrl: item.canonicalUrl, host: item.host }));
    if (hash(safeReceipt) !== scope.submittedReceiptDigest) throw new Error('agent-discovery-retrieval-receipt-changed');
    const recommendation = submittedContent.recommendation ?? null;
    if (subject.subject_type === 'recommendation' && !recommendation) throw new Error('agent-discovery-recommendation-unavailable');
    const candidate = recommendation ? receipt.find((item) => item.candidateId === recommendation.candidateId) : null;
    if (recommendation && !candidate) throw new Error('agent-discovery-recommendation-receipt-stale');
    return { version: 1, subjectId, subjectType: subject.subject_type, proposalId: proposal.proposalId,
      source: { handoffId: scope.sourceHandoffId, actorId: scope.sourceActorId, cardId: scope.cardId,
        projectName: scope.projectName, sessionId: scope.sourceSessionId, requestId: scope.sourceRequestId,
        goalDigest: scope.sourceGoalDigest, handoffSnapshotDigest: scope.sourceSnapshotDigest,
        accountIdentity: scope.accountIdentity ?? null, snapshotId: scope.snapshotId ?? null,
        dataSnapshotDigest: scope.snapshotDigest ?? null, archiveScopeDigest: scope.archiveScopeDigest ?? null },
      proposal: { kind: proposal.kind, publicTopic: proposal.publicTopic, rationale: proposal.rationale,
        limitations: proposal.limitations, adoptionAdvice: proposal.adoptionAdvice,
        approvalId: proposal.approvalId, retrievalReceipt: recommendation ? [candidate].map((item) => ({ approvalId: item.approvalId,
          candidateId: item.candidateId, title: item.title, sourceTitle: item.sourceTitle, canonicalUrl: item.canonicalUrl, host: item.host })) : safeReceipt },
      ...(recommendation ? { recommendation: { ...recommendation, source: candidate?.sourceTitle ?? null,
        sourceUrl: candidate?.canonicalUrl ?? null, host: candidate?.host ?? null } } : {}), ...(reworkParent ? { reworkParent } : {}) };
  }
  function assertSourceScopeCurrent(subject) {
    const scope = JSON.parse(subject.source_scope_json);
    const source = store.getHandoff(subject.source_handoff_id);
    const card = source && store.getCard(scope.cardId);
    if (!source || !card || source.cardId !== scope.cardId || card.projectName !== scope.projectName
      || card.responsibleAgentId !== source.agentId || source.agentId !== scope.sourceActorId
      || hash(source.snapshot) !== scope.sourceSnapshotDigest || hash(source.goal ?? '') !== scope.sourceGoalDigest) {
      throw new Error('agent-discovery-source-scope-changed');
    }
    if (scope.accountIdentity || scope.snapshotId) {
      const accountTable = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_preview_douyin_accounts'").get();
      const snapshotTable = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_preview_douyin_snapshots'").get();
      const account = accountTable && store.db.prepare('SELECT account_identity AS accountIdentity FROM workbench_preview_douyin_accounts WHERE card_id=?').get(scope.cardId);
      if (!account || account.accountIdentity !== scope.accountIdentity || !snapshotTable) throw new Error('agent-discovery-source-account-scope-changed');
      const snapshot = store.db.prepare(`SELECT snapshot_id AS snapshotId,observed_at AS observedAt,works_json AS worksJson
        FROM workbench_preview_douyin_snapshots WHERE account_identity=? ORDER BY observed_at DESC LIMIT 1`).get(scope.accountIdentity);
      if (!snapshot || snapshot.snapshotId !== scope.snapshotId
        || hash({ snapshotId: snapshot.snapshotId, observedAt: snapshot.observedAt, works: snapshot.worksJson }) !== scope.snapshotDigest) {
        throw new Error('agent-discovery-source-snapshot-scope-changed');
      }
    }
    if (scope.archiveBindingId || scope.archiveScopeDigest) {
      if (!scope.archiveBindingId || !scope.archiveScopeDigest) throw new Error('agent-discovery-source-archive-scope-changed');
      const binding = store.db.prepare("SELECT binding_id AS bindingId FROM archive_workspace_location WHERE id=1").get();
      if (!binding || binding.bindingId !== scope.archiveBindingId) throw new Error('agent-discovery-source-archive-binding-changed');
      const current = store.getNativeTextArchiveScopeForCard({ cardId: scope.cardId, agentId: scope.sourceActorId,
        archiveBindingId: scope.archiveBindingId });
      if (!current || current.archiveScopeDigest !== scope.archiveScopeDigest) throw new Error('agent-discovery-source-archive-scope-changed');
    }
    return scope;
  }
  function assertSourceOriginCurrent(subject, source = store.getHandoff(subject?.source_handoff_id)) {
    const frozen = subject?.screening_json ? JSON.parse(subject.screening_json).sourceOrigin ?? null : null;
    let current = null;
    try { current = (source && getGoalWorkflow()?.getCompletedSourceOrigin?.(source.id)) ?? null; }
    catch { throw new Error('agent-discovery-source-origin-changed'); }
    if (JSON.stringify(current) !== JSON.stringify(frozen)) throw new Error('agent-discovery-source-origin-changed');
    return current;
  }
  function assertSubjectManagerCurrent(subject) {
    const source = store.getHandoff(subject?.source_handoff_id);
    const author = source && store.getEnabledAgentProfile(source.agentId);
    const manager = subject?.manager_agent_id && store.getEnabledAgentProfile(subject.manager_agent_id);
    if (!source || !author || !manager || author.managerId !== subject.manager_agent_id) {
      throw new Error('agent-discovery-supervisor-relation-changed');
    }
    return { source, author, manager };
  }
  function prepareReview({ handoff, subjectId, reviewerAgentId }) {
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    if (!subject || subject.manager_handoff_id !== handoff?.id || subject.manager_agent_id !== handoff?.agentId
      || !['awaiting_supervisor', 'review_assigned'].includes(subject.status)) throw new Error('agent-discovery-supervisor-scope-required');
    const { source } = assertSubjectManagerCurrent(subject);
    const sourceScope = assertSourceScopeCurrent(subject);
    if (subject.status === 'review_assigned') {
      assertSourceOriginCurrent(subject, source);
      const assignment = getGoalWorkflow()?.getReviewAssignment?.(subject.review_handoff_id);
      const prior = subject.packet_json ? JSON.parse(subject.packet_json) : null;
      if (!assignment?.current || assignment.reviewerAgentId !== reviewerAgentId || !prior
        || prior.sourceResultDigest !== hash(source.execution.result)
        || hash({ ...subjectPacket(subjectId), screenedBy: subject.screening_json ? JSON.parse(subject.screening_json) : null,
          sourceResultDigest: hash(source.execution.result) }) !== subject.packet_digest) throw new Error('agent-discovery-review-assignment-stale');
      return { subjectId, reviewHandoffId: subject.review_handoff_id, reviewerAgentId, status: 'review_assigned', packetDigest: subject.packet_digest };
    }
    const manager = store.getEnabledAgentProfile(handoff.agentId);
    if (!source || source.execution.status !== 'completed' || !source.execution.sessionId || !source.execution.requestId || !source.execution.result
      || source.execution.sessionId !== sourceScope.sourceSessionId || source.execution.requestId !== sourceScope.sourceRequestId
      || hash(source.snapshot) !== sourceScope.sourceSnapshotDigest || hash(source.goal ?? '') !== sourceScope.sourceGoalDigest
      || source.snapshot?.agent?.id !== source.agentId || source.cardId !== sourceScope.cardId
      || source.snapshot?.card?.projectName !== sourceScope.projectName
      || !manager || source.agentId === handoff.agentId || manager.id !== subject.manager_agent_id
      || store.getEnabledAgentProfile(source.agentId)?.managerId !== manager.id
      || handoff.execution.status !== 'running' || !handoff.execution.sessionId || !handoff.execution.requestId
      || !hasCurrentSession(handoff)) {
      throw new Error('agent-discovery-supervisor-source-stale');
    }
    const reviewer = store.getEnabledAgentProfile(reviewerAgentId);
    if (!reviewer || reviewer.id === source.agentId || (reviewer.projectName !== null && reviewer.projectName !== sourceScope.projectName)) {
      throw new Error('agent-discovery-reviewer-unavailable');
    }
    const workflow = getGoalWorkflow();
    const continuation = getContinuation();
    if (!workflow || typeof workflow.get !== 'function' || typeof workflow.updateAsAgent !== 'function'
      || typeof workflow.captureCompletedDiscoveryEvidence !== 'function') throw new Error('agent-discovery-goal-workflow-unavailable');
    const sourceDigest = hash(source.execution.result);
    const sourceOrigin = workflow.getCompletedSourceOrigin(source.id);
    const screening = { actorId: handoff.agentId, handoffId: handoff.id, sessionId: handoff.execution.sessionId,
      requestId: handoff.execution.requestId, taskSnapshotDigest: hash(handoff.snapshot), sourceScopeDigest: subject.source_scope_digest, sourceOrigin };
    const packet = { ...subjectPacket(subjectId), screenedBy: screening, sourceResultDigest: sourceDigest };
    const packetJson = JSON.stringify(packet);
    const packetDigest = hash(packet);
    const parentAttempt = workflow.getCurrentDispatchedAttempt(source.id);
    const parentRoot = parentAttempt && store.getHandoff(parentAttempt.parentHandoffId);
    let rootHandoffId = handoff.id;
    let rootWorkflow;
    let stepId;
    let assigned;
    let reviewHandoffId;
    if (sourceOrigin?.rootHandoffId === handoff.id) {
      const container = workflow.createDiscoveryReviewContainer({ managerHandoff: handoff, subjectId, packetDigest,
        sourceHandoffId: source.id, sourceOrigin, reviewerAgentId, screening });
      rootHandoffId = container.rootHandoffId;
      stepId = container.stepId;
      reviewHandoffId = container.reviewHandoffId;
      assigned = workflow.get(rootHandoffId);
    } else if (parentAttempt?.parentHandoffId === handoff.id && parentRoot?.id === handoff.id) {
      rootWorkflow = workflow.get(handoff.id);
      const sourceStep = rootWorkflow?.steps?.find((item) => item.status === 'submitted'
        && item.childHandoffId === source.id && item.attempt === parentAttempt.attempt);
      reviewHandoffId = sourceStep?.reviewAssignment?.handoffId ?? null;
      assigned = reviewHandoffId ? { ...rootWorkflow, reviewHandoffId, steps: rootWorkflow.steps } : null;
      const existing = reviewHandoffId && workflow.getReviewAssignment(reviewHandoffId);
      if (!existing?.current || existing.sourceHandoffId !== source.id || existing.reviewerAgentId !== reviewerAgentId) {
        throw new Error('agent-discovery-parent-review-authorization-required');
      }
      stepId = sourceStep.id;
    } else {
      if (continuation?.get?.(rootHandoffId)) throw new Error('agent-discovery-supervisor-review-continuation-hold-required');
      rootWorkflow = workflow.get(rootHandoffId);
      if (!rootWorkflow) {
        const pendingSubjects = store.db.prepare(`SELECT subject_id AS subjectId FROM workbench_agent_discovery_review_subjects
          WHERE source_handoff_id=? AND manager_handoff_id=? AND status='awaiting_supervisor' ORDER BY created_at`).all(source.id, handoff.id);
        if (!pendingSubjects.some((item) => item.subjectId === subjectId)) throw new Error('agent-discovery-review-subject-stale');
        const steps = pendingSubjects.map((item) => ({ title: `审核发现建议 ${item.subjectId}`, acceptance: '依据已冻结的建议与公开检索回执完成独立审核；保持范围不变。',
          executionKind: 'local_text', assigneeId: source.agentId }));
        rootWorkflow = workflow.updateAsAgent({ handoffId: rootHandoffId, action: 'plan', steps }, handoff.id);
        if (rootWorkflow.steps.length !== steps.length) throw new Error('agent-discovery-review-workflow-invalid');
      }
      const targetTitle = `审核发现建议 ${subjectId}`;
      const reviewStep = rootWorkflow?.steps?.find((item) => item.title === targetTitle
        && item.executionKind === 'local_text' && item.assigneeId === source.agentId);
      if (!reviewStep) throw new Error('agent-discovery-review-workflow-step-required');
      stepId = reviewStep.id;
      if (reviewStep.status === 'planned' || reviewStep.status === 'rework') {
        workflow.captureCompletedDiscoveryEvidence(rootHandoffId, stepId, source.id, { subjectId, packetDigest, sourceOrigin });
      } else if (reviewStep.status !== 'submitted' || reviewStep.attempts?.at(-1)?.discoveryEvidence?.sourceHandoffId !== source.id
        || reviewStep.attempts?.at(-1)?.discoveryEvidence?.sourceResultDigest !== sourceDigest) {
        throw new Error('agent-discovery-review-evidence-stale');
      }
      assigned = workflow.updateAsAgent({ handoffId: rootHandoffId, action: 'assign-review', stepId,
        reviewerAgentId, discoverySubjectId: subjectId }, handoff.id);
      reviewHandoffId = assigned.reviewHandoffId;
    }
    if (!reviewHandoffId) throw new Error('agent-discovery-review-handoff-unavailable');
    workflow.bindDiscoveryReview(reviewHandoffId, { subjectId, packetDigest, sourceHandoffId: source.id,
      sourceSessionId: source.execution.sessionId, sourceRequestId: source.execution.requestId, sourceResultDigest: sourceDigest });
    store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET status='review_assigned',packet_json=?,packet_digest=?,screening_json=?,review_handoff_id=?,
      review_root_handoff_id=?,review_step_id=?,review_attempt=?,updated_at=? WHERE subject_id=? AND manager_handoff_id=? AND source_scope_digest=?`)
      .run(packetJson, packetDigest, JSON.stringify(screening), reviewHandoffId, rootHandoffId, stepId, assigned.steps.find((item) => item.id === stepId)?.attempt,
        new Date(now()).toISOString(), subjectId, handoff.id, subject.source_scope_digest);
    return { subjectId, reviewHandoffId, reviewerAgentId, status: 'review_assigned', packetDigest };
  }
  function readReviewPacket(handoff) {
    const subject = store.db.prepare(`SELECT * FROM workbench_agent_discovery_review_subjects WHERE review_handoff_id=?`).get(handoff?.id);
    const workflow = getGoalWorkflow();
    const assignment = workflow?.getReviewAssignment?.(handoff?.id);
    const source = subject && assertSubjectManagerCurrent(subject).source;
    const reviewer = handoff?.agentId && store.getEnabledAgentProfile(handoff.agentId);
    if (subject) { assertSourceScopeCurrent(subject); assertSourceOriginCurrent(subject, source); }
    const currentPacket = subject && source?.execution?.result
      ? { ...subjectPacket(subject.subject_id), screenedBy: subject.screening_json ? JSON.parse(subject.screening_json) : null,
        sourceResultDigest: hash(source.execution.result) } : null;
    if (!subject || subject.status !== 'review_assigned' || !assignment?.current || !subject.packet_json
      || hash(JSON.parse(subject.packet_json)) !== subject.packet_digest
      || !currentPacket || hash(currentPacket) !== subject.packet_digest
      || handoff.execution.status !== 'running' || !handoff.execution.sessionId || !handoff.execution.requestId
      || handoff.agentId !== assignment.reviewerAgentId || handoff.agentId === assignment.sourceAgentId
      || !reviewer || (reviewer.projectName !== null && reviewer.projectName !== source.snapshot.card.projectName)) {
      throw new Error('agent-discovery-review-packet-unavailable');
    }
    return { subjectId: subject.subject_id, packetDigest: subject.packet_digest, packet: JSON.parse(subject.packet_json),
      note: '本packet仅含已提交建议、公开检索回执和冻结范围标识，不授权读取原档案或账号资料。' };
  }
  function persistCapturedReview(subject, subjectId) {
    if (!subject?.review_handoff_id || !['review_assigned', 'accepted', 'rework', 'rejected'].includes(subject.status)) {
      throw new Error('agent-discovery-review-capture-scope-invalid');
    }
    const { source } = assertSubjectManagerCurrent(subject);
    assertSourceScopeCurrent(subject);
    assertSourceOriginCurrent(subject, source);
    const currentPacket = source?.execution?.result ? { ...subjectPacket(subjectId), screenedBy: subject.screening_json ? JSON.parse(subject.screening_json) : null,
      sourceResultDigest: hash(source.execution.result) } : null;
    if (!currentPacket || hash(currentPacket) !== subject.packet_digest) throw new Error('agent-discovery-review-capture-stale');
    const captured = getGoalWorkflow()?.captureCompletedDiscoveryReview?.(subject.review_handoff_id);
    if (!captured || captured.subjectId !== subjectId || captured.packetDigest !== subject.packet_digest) throw new Error('agent-discovery-review-capture-stale');
    const status = captured.decision === 'accept' ? 'accepted' : captured.decision === 'reject' ? 'rejected' : 'rework';
    const reviewer = store.getHandoff(subject.review_handoff_id);
    store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET status=?,reviewer_result_digest=?,reviewer_session_id=?,reviewer_request_id=?,updated_at=?
      WHERE subject_id=? AND review_handoff_id=? AND packet_digest=?`).run(status, captured.resultDigest, reviewer.execution.sessionId,
      reviewer.execution.requestId, new Date(now()).toISOString(), subjectId, reviewer.id, subject.packet_digest);
    return { subjectId, reviewHandoffId: reviewer.id, decision: captured.decision, status, reviewerResultDigest: captured.resultDigest };
  }
  async function captureReviewAndQueue(subject) {
    const captured = persistCapturedReview(subject, subject?.subject_id);
    const handoff = ensureCeoInbox(subject.subject_id);
    const sourceWorkflow = getGoalWorkflow()?.get(subject.source_handoff_id);
    const sourceWorkflowRootHandoffId = sourceWorkflow?.parentHandoffId ?? null;
    if (sourceWorkflowRootHandoffId) await getContinuation()?.advance?.(sourceWorkflowRootHandoffId);
    return { ...captured, ceoHandoffId: handoff?.id ?? null, sourceWorkflowRootHandoffId };
  }
  function captureReview({ handoff, subjectId }) {
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    const reviewer = store.getEnabledAgentProfile(handoff?.agentId);
    if (!subject || subject.manager_handoff_id !== handoff?.id || subject.manager_agent_id !== handoff?.agentId
      || !reviewer
      || handoff.execution.status !== 'running' || !hasCurrentSession(handoff)) {
      throw new Error('agent-discovery-review-capture-scope-invalid');
    }
    return captureReviewAndQueue(subject);
  }
  async function captureCompletedReviewOwner(subjectId) {
    owner();
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    return captureReviewAndQueue(subject);
  }
  function captureTerminalReview(reviewHandoffId) {
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE review_handoff_id=?').get(reviewHandoffId);
    const review = store.getHandoff(reviewHandoffId);
    if (!subject || review?.execution.status !== 'completed') return null;
    const captured = persistCapturedReview(subject, subject.subject_id);
    const handoff = ensureCeoInbox(subject.subject_id);
    const sourceWorkflow = getGoalWorkflow()?.get(subject.source_handoff_id);
    return { ...captured, ceoHandoffId: handoff?.id ?? null, sourceWorkflowRootHandoffId: sourceWorkflow?.parentHandoffId ?? null };
  }
  function assertAcceptedProof(subjectId) {
    const subject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    if (!subject || !['accepted', 'adopted_pending', 'pending_user'].includes(subject.status) || !subject.review_handoff_id
      || !subject.packet_json || hash(JSON.parse(subject.packet_json)) !== subject.packet_digest) throw new Error('agent-discovery-reviewed-result-required');
    assertSubjectManagerCurrent(subject);
    assertSourceScopeCurrent(subject);
    const source = store.getHandoff(subject.source_handoff_id);
    assertSourceOriginCurrent(subject, source);
    const currentPacket = { ...subjectPacket(subjectId), screenedBy: subject.screening_json ? JSON.parse(subject.screening_json) : null,
      sourceResultDigest: source?.execution?.result ? hash(source.execution.result) : null };
    if (hash(currentPacket) !== subject.packet_digest) throw new Error('agent-discovery-review-packet-stale');
    const captured = getGoalWorkflow()?.captureCompletedDiscoveryReview?.(subject.review_handoff_id);
    const review = store.getHandoff(subject.review_handoff_id);
    if (!captured || captured.subjectId !== subjectId || captured.packetDigest !== subject.packet_digest || captured.decision !== 'accept'
      || captured.resultDigest !== subject.reviewer_result_digest || !review || review.execution.status !== 'completed'
      || review.execution.sessionId !== subject.reviewer_session_id || review.execution.requestId !== subject.reviewer_request_id) {
      throw new Error('agent-discovery-reviewed-result-stale');
    }
    return { subject, review, captured };
  }
  function assertCurrentCeo(handoff, subjectId, assertHost = () => {}) {
    const current = store.getHandoff(handoff?.id);
    const native = current && store.getNativeTextAuthorization(current.id);
    const subject = store.db.prepare('SELECT source_scope_json FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    const scope = subject && JSON.parse(subject.source_scope_json);
    if (!current || current.agentId !== DEFAULT_CEO_AGENT_ID || current.execution.status !== 'running'
      || current.execution.sessionId !== handoff.execution.sessionId || current.execution.requestId !== handoff.execution.requestId
      || current.goal !== handoff.goal
      || hash(current.snapshot) !== hash(handoff.snapshot)
      || !hasCurrentSession(current)
      || !native || !['active','exhausted'].includes(native.status) || native.revokedAt || native.expiresAt <= now()
      || native.grantHandoffId !== current.id || native.snapshotDigest !== hash(current.snapshot)
      || !scope || current.cardId !== scope.cardId || current.snapshot.card?.projectName !== scope.projectName) {
      throw new Error('agent-discovery-ceo-adoption-context-required');
    }
    assertHost(current);
    return current;
  }
  function assertDeferredContinuationBinding(handoffId, subject) {
    const continuationState = getContinuation()?.get?.(handoffId);
    if (continuationState?.policy?.deferDiscoveryUntilClaim !== true) return continuationState;
    const bound = continuationState.policy.discoverySubjects?.find((item) => item.subjectId === subject.subject_id);
    if (bound) {
      const acceptedDecision = subject.pending_user_request_id && assertAcceptedOwnerDecision(subject);
      if ((bound.status !== 'accepted' && !(bound.status === 'pending_user' && acceptedDecision)) || bound.packetDigest !== subject.packet_digest
        || bound.reviewerResultDigest !== subject.reviewer_result_digest) throw new Error('agent-discovery-continuation-packet-stale');
    } else {
      const root = store.getHandoff(handoffId);
      const scope = JSON.parse(subject.source_scope_json);
      const card = root && store.getCard(root.cardId);
      if (!root || subject.status !== 'accepted' || root.cardId !== scope.cardId
        || root.snapshot?.card?.projectName !== scope.projectName || !card
        || card.projectName !== scope.projectName || card.responsibleAgentId !== scope.sourceActorId) {
        throw new Error('agent-discovery-continuation-packet-stale');
      }
    }
    return continuationState;
  }
  async function adopt({ handoff, subjectId, stepId, agentId, assertCurrent = () => {} }) {
    let existingSubject = store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId);
    const currentCeo = assertCurrentCeo(handoff, subjectId, assertCurrent);
    let acceptedOwnerDecision = null;
    if (existingSubject?.pending_user_request_id) {
      if (existingSubject.status === 'pending_user') {
        assertAcceptedProof(subjectId);
        const resolved = resolveOwnerDecision(existingSubject);
        if (resolved.decision.status === 'pending_user') return { subjectId, status: 'pending_user', reviewRequestId: resolved.decision.id };
        if (resolved.decision.status === 'rejected') return { subjectId, status: 'user_decided_rejected', reviewRequestId: resolved.decision.id };
        acceptedOwnerDecision = resolved.decision;
        existingSubject = normalizeAcceptedOwnerDecision(existingSubject, acceptedOwnerDecision);
      } else acceptedOwnerDecision = assertAcceptedOwnerDecision(existingSubject);
    }
    if (existingSubject) assertDeferredContinuationBinding(currentCeo.id, existingSubject);
    if (existingSubject?.status === 'adopted_pending') {
      const receipt = existingSubject.adoption_receipt_json ? JSON.parse(existingSubject.adoption_receipt_json) : null;
      const task = store.db.prepare(`SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=?
        AND step_id=? AND role='executor' AND pending_only=1 AND handoff_id=?`).get(currentCeo.id, stepId, existingSubject.adoption_handoff_id);
      const child = task && store.getHandoff(task.handoff_id);
      if (!child || child.execution.status !== 'pending' || child.agentId !== agentId || !receipt
        || receipt.childHandoffId !== child.id || receipt.stepId !== stepId || receipt.actorId !== currentCeo.agentId) {
        throw new Error('agent-discovery-adoption-result-stale');
      }
      assertAcceptedProof(subjectId);
      return { subjectId, status: 'adopted_pending', handoffId: child.id, stepId, requestId: task.request_id };
    }
    const { subject, review } = assertAcceptedProof(subjectId);
    if (!['accepted', 'pending_user'].includes(subject.status)) throw new Error('agent-discovery-reviewed-result-required');
    const plan = getGoalWorkflow()?.get(currentCeo.id);
    const selectedStep = plan?.steps?.find((item) => item.id === stepId);
    const highRisk = selectedStep?.executionKind === 'publish' || selectedStep?.executionKind === 'external_send'
      || selectedStep?.executionKind === 'spend' ? 'irreversible'
        : ['file_write', 'change_permissions', 'change_direction'].includes(selectedStep?.executionKind) ? 'important'
          : selectedStep ? null : 'outside_scope';
    if (highRisk) {
      if (acceptedOwnerDecision) throw new Error('agent-discovery-owner-decision-does-not-authorize-action');
      const rationale = `Discovery adoption requires a ${highRisk} business-action decision. Subject ${subjectId}; step ${stepId ?? 'missing'}; packet ${subject.packet_digest}; completed review ${subject.reviewer_result_digest}.`;
      const request = store.createReviewRequest({ handoffId: review.id, risk: highRisk, rationale }, (saved) => {
        assertCurrentCeo(currentCeo, subjectId, assertCurrent);
        assertAcceptedProof(subjectId);
        const changed = store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET status='pending_user',pending_user_request_id=?,updated_at=?
          WHERE subject_id=? AND status IN ('accepted','pending_user') AND packet_digest=? AND reviewer_result_digest=?`)
          .run(saved.id, new Date(now()).toISOString(), subjectId, subject.packet_digest, subject.reviewer_result_digest);
        if (Number(changed.changes) !== 1) throw new Error('agent-discovery-reviewed-result-stale');
      });
      return { subjectId, status: request.status === 'pending_user' ? 'pending_user' : `user_decided_${request.status}`,
        risk: request.risk, reviewRequestId: request.id };
    }
    const occupied = store.db.prepare(`SELECT t.handoff_id AS handoffId,s.subject_id AS subjectId
      FROM workbench_goal_workflow_continuation_tasks t LEFT JOIN workbench_agent_discovery_review_subjects s
        ON s.adoption_handoff_id=t.handoff_id
      WHERE t.root_handoff_id=? AND t.step_id=? AND t.role='executor'`).get(currentCeo.id, stepId);
    if (occupied?.handoffId && occupied.subjectId !== subjectId) throw new Error('goal-workflow-discovery-adoption-step-already-bound');
    const continuation = getContinuation();
    try {
      if (!continuation || typeof stepId !== 'string' || typeof agentId !== 'string') throw new Error('goal-workflow-discovery-adoption-authority-unavailable');
      const pending = await continuation.reservePendingDiscoveryAdoption(currentCeo.id, stepId, agentId, {
        assertCurrent: () => {
          assertCurrentCeo(currentCeo, subjectId, assertCurrent);
          assertAcceptedProof(subjectId);
          if (acceptedOwnerDecision) assertAcceptedOwnerDecision(store.db.prepare('SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(subjectId));
        },
        onPending: ({ handoff: child }) => {
          const continuationState = continuation.get(currentCeo.id);
          const currentPlan = getGoalWorkflow().get(currentCeo.id);
          const native = store.getNativeTextAuthorization(currentCeo.id);
          const currentProof = assertAcceptedProof(subjectId);
          const currentDecision = acceptedOwnerDecision
            ? assertAcceptedOwnerDecision(currentProof.subject) : null;
          const adoptionReceipt = { actorId: currentCeo.agentId, sessionId: currentCeo.execution.sessionId,
            requestId: currentCeo.execution.requestId, rootHandoffId: currentCeo.id, stepId, childHandoffId: child.id,
            continuationGrantId: continuationState?.grantId ?? null, planDigest: currentPlan ? hash(currentPlan) : null,
            policyDigest: continuationState?.policy ? hash(continuationState.policy) : null,
            nativeAuthorizationId: native?.authorizationId ?? null, subjectId, packetDigest: currentProof.subject.packet_digest,
            reviewerResultDigest: currentProof.captured.resultDigest,
            ownerDecision: currentDecision ? { requestId: currentDecision.id, handoffId: currentDecision.handoffId,
              sessionId: currentDecision.sessionId, resultDigest: currentDecision.resultDigest, decidedAt: currentDecision.decidedAt } : null };
          const changed = store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET status='adopted_pending',execution_status='awaiting_activation',
            execution_intent_json=NULL,adoption_handoff_id=?,adoption_receipt_json=?,updated_at=?
            WHERE subject_id=? AND status IN ('accepted','pending_user') AND packet_digest=?`).run(child.id, JSON.stringify(adoptionReceipt), new Date(now()).toISOString(), subjectId, subject.packet_digest);
          if (Number(changed.changes) !== 1) throw new Error('agent-discovery-adoption-result-stale');
        },
      });
      if (pending.existing === true) throw new Error('agent-discovery-adoption-step-already-bound');
      return { subjectId, status: 'adopted_pending', handoffId: pending.handoffId, stepId, requestId: pending.requestId };
    } catch (error) {
      if (!['goal-workflow-discovery-adoption-authority-unavailable',
        'goal-workflow-continuation-budget-blocked'].includes(error?.message)) throw error;
      assertCurrentCeo(currentCeo, subjectId, assertCurrent);
      const currentProof = assertAcceptedProof(subjectId);
      if (acceptedOwnerDecision) assertAcceptedOwnerDecision(currentProof.subject);
      store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET execution_status='awaiting_authorization',execution_intent_json=?,updated_at=?
        WHERE subject_id=? AND status='accepted' AND packet_digest=? AND reviewer_result_digest=?`)
        .run(JSON.stringify({ actorId: currentCeo.agentId, handoffId: currentCeo.id, sessionId: currentCeo.execution.sessionId,
          requestId: currentCeo.execution.requestId, stepId, agentId, reason: error.message,
          packetDigest: currentProof.subject.packet_digest, reviewerResultDigest: currentProof.captured.resultDigest }),
        new Date(now()).toISOString(), subjectId, currentProof.subject.packet_digest, currentProof.captured.resultDigest);
      return { subjectId, status: 'awaiting_execution_authorization', reason: error.message,
        ceoHandoffId: store.db.prepare('SELECT handoff_id AS handoffId FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?').get(subjectId)?.handoffId ?? null };
    }
  }
  function onCeoTerminal(handoffId) {
    const rows = store.db.prepare(`SELECT s.* FROM workbench_agent_discovery_review_subjects s
      JOIN workbench_agent_discovery_ceo_inbox i ON i.subject_id=s.subject_id
      WHERE i.handoff_id=? AND ((s.status='accepted' AND s.execution_status='awaiting_authorization')
        OR s.status='pending_user' AND s.pending_user_request_id IS NOT NULL)`).all(handoffId);
    const successors = [];
    for (const subject of rows) {
      try {
        let current = subject;
        if (current.status === 'pending_user') {
          assertAcceptedProof(current.subject_id);
          const resolved = resolveOwnerDecision(current);
          if (resolved.decision.status !== 'accepted') continue;
          current = normalizeAcceptedOwnerDecision(current, resolved.decision);
        }
        assertAcceptedProof(current.subject_id);
        if (current.pending_user_request_id) assertAcceptedOwnerDecision(current);
        successors.push(ensureCeoInboxHandoff(current));
      } catch {
        store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET execution_status='stale',updated_at=?
          WHERE subject_id=? AND (execution_status='awaiting_authorization' OR status='pending_user')`).run(new Date(now()).toISOString(), subject.subject_id);
      }
    }
    return successors.filter(Boolean).map((item) => item.id);
  }
  async function activateAdoption({ handoff, subjectId, assertCurrent = () => {} }) {
    const currentCeo = assertCurrentCeo(handoff, subjectId, assertCurrent);
    const { subject, captured } = assertAcceptedProof(subjectId);
    if (subject.pending_user_request_id) assertAcceptedOwnerDecision(subject);
    assertDeferredContinuationBinding(currentCeo.id, subject);
    const receipt = subject.adoption_receipt_json ? JSON.parse(subject.adoption_receipt_json) : null;
    const child = subject.adoption_handoff_id && store.getHandoff(subject.adoption_handoff_id);
    const childTask = child && store.db.prepare(`SELECT root_handoff_id AS rootHandoffId,step_id AS stepId,pending_only AS pendingOnly
      ,agent_id AS agentId,activation_state AS activationState,request_id AS requestId
      FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?`).get(child.id);
    if (subject.status !== 'adopted_pending' || !receipt || !child
      || receipt.rootHandoffId !== currentCeo.id || receipt.subjectId !== subjectId
      || receipt.packetDigest !== subject.packet_digest || receipt.reviewerResultDigest !== captured.resultDigest
      || !childTask || childTask.rootHandoffId !== currentCeo.id || childTask.stepId !== receipt.stepId
      || childTask.agentId !== child.agentId) {
      throw new Error('agent-discovery-adoption-result-stale');
    }
    if (childTask.activationState === 'started' || childTask.activationState === 'claimed') {
      return { subjectId, adoptionHandoffId: child.id, stepId: receipt.stepId,
        status: childTask.activationState === 'started' ? 'started' : 'activation_in_progress', requestId: childTask.requestId };
    }
    if (childTask.pendingOnly !== 1) throw new Error('agent-discovery-adoption-result-stale');
    const continuation = getContinuation();
    if (typeof continuation?.activatePendingDiscoveryAdoption !== 'function') throw new Error('goal-workflow-discovery-activation-unavailable');
    const activation = await continuation.activatePendingDiscoveryAdoption(currentCeo.id, receipt.stepId, child.agentId, {
      assertCurrent: () => {
        assertCurrentCeo(currentCeo, subjectId, assertCurrent);
        const latest = assertAcceptedProof(subjectId);
        if (latest.subject.pending_user_request_id) assertAcceptedOwnerDecision(latest.subject);
        assertDeferredContinuationBinding(currentCeo.id, latest.subject);
        if (latest.captured.resultDigest !== receipt.reviewerResultDigest) throw new Error('agent-discovery-adoption-result-stale');
      },
    });
    if (activation.status === 'started') store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET execution_status='started',updated_at=?
      WHERE subject_id=? AND adoption_handoff_id=? AND status='adopted_pending'`).run(new Date(now()).toISOString(), subjectId, child.id);
    return { subjectId, adoptionHandoffId: child.id, stepId: receipt.stepId, status: activation.status, requestId: activation.requestId };
  }
  function bind({ proposalId, approvalId }) {
    owner();
    if (!safeText(proposalId, 120) || !safeText(approvalId, 120)) throw new Error('agent-discovery-binding-invalid');
    const proposal = get(proposalId);
    if (!proposal || proposal.status !== 'submitted_for_review') throw new Error('agent-discovery-proposal-unavailable');
    const liveDigest = digestFor(proposal);
    if (liveDigest !== proposal.contextDigest) throw new Error('agent-discovery-context-changed');
    const approval = readApprovedScope({ approvalId });
    if (!approval || approval.approvalId !== approvalId || approval.topic !== proposal.publicTopic || approval.inputClass !== 'synthetic_only'
      || approval.expiresAt <= now() || (proposal.kind === 'github' && JSON.stringify(approval.allowedHosts) !== '["github.com"]')) {
      throw new Error('agent-discovery-approval-scope-mismatch');
    }
    if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_public_topic_search_approvals'").get()
      && store.db.prepare('SELECT 1 FROM workbench_public_topic_search_approvals WHERE approval_id=?').get(approvalId)) throw new Error('agent-discovery-approval-consumed');
    let updated;
    try { updated = store.transaction(() => {
      const changed = store.db.prepare(`UPDATE workbench_agent_discovery_proposals SET approval_id=?,context_digest=?
        WHERE proposal_id=? AND status='submitted_for_review' AND approval_id IS NULL`).run(approvalId, liveDigest, proposalId);
      if (Number(changed.changes) !== 1) return changed;
      const subjectRow = store.db.prepare(`SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=? AND status='awaiting_supervisor'`).get(proposalId);
      if (subjectRow) {
        const scope = JSON.parse(subjectRow.source_scope_json);
        scope.submittedApprovalId = approvalId;
        store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET source_scope_json=?,source_scope_digest=?,updated_at=?
          WHERE subject_id=? AND status='awaiting_supervisor'`).run(JSON.stringify(scope), hash(scope), new Date(now()).toISOString(), proposalId);
      }
      return changed;
    }); }
    catch { throw new Error('agent-discovery-approval-already-bound'); }
    if (Number(updated.changes) !== 1) throw new Error('agent-discovery-approval-already-bound');
    return { proposalId, approvalId, status: 'ready_for_owner_search' };
  }
  async function searchOnce(proposalId) {
    owner();
    if (!safeText(proposalId, 120)) throw new Error('agent-discovery-proposal-unavailable');
    const proposal = get(proposalId);
    if (!proposal?.approvalId || proposal.status !== 'submitted_for_review') throw new Error('agent-discovery-approval-required');
    if (digestFor(proposal) !== proposal.contextDigest) throw new Error('agent-discovery-context-changed');
    const reviewSubject = store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(proposalId);
    if (reviewSubject && reviewSubject.status !== 'awaiting_supervisor') throw new Error('agent-discovery-review-packet-already-frozen');
    const approval = readApprovedScope({ approvalId: proposal.approvalId });
    if (!approval || approval.approvalId !== proposal.approvalId || approval.topic !== proposal.publicTopic
      || approval.inputClass !== 'synthetic_only' || approval.expiresAt <= now()
      || (proposal.kind === 'github' && JSON.stringify(approval.allowedHosts) !== '["github.com"]')) throw new Error('agent-discovery-approval-scope-mismatch');
    const assertCurrent = () => {
      if (digestFor(proposal) !== proposal.contextDigest) throw new Error('stale-context');
      const currentApproval = readApprovedScope({ approvalId: proposal.approvalId });
      if (!currentApproval || currentApproval.topic !== proposal.publicTopic || currentApproval.expiresAt <= now()) throw new Error('stale-approval');
    };
    const results = await store.searchPublicTopicOnce({ topic: proposal.publicTopic, approvalId: proposal.approvalId }, { assertCurrent });
    if (digestFor(proposal) !== proposal.contextDigest) throw new Error('agent-discovery-context-changed-after-search');
    const stillApproved = readApprovedScope({ approvalId: proposal.approvalId });
    if (!stillApproved || stillApproved.topic !== proposal.publicTopic || stillApproved.expiresAt <= now()) throw new Error('agent-discovery-approval-scope-mismatch');
    const saved = store.db.prepare(`UPDATE workbench_agent_discovery_proposals SET status='pending_evaluation',result_json=? WHERE proposal_id=? AND approval_id=? AND status='submitted_for_review' AND context_digest=?`)
      .run(JSON.stringify({ candidateIds: results.candidates?.map((candidate) => candidate.id) ?? [], receipt: results }), proposalId, proposal.approvalId, proposal.contextDigest);
    if (Number(saved.changes) !== 1) throw new Error('agent-discovery-context-changed-after-search');
    const subject = store.db.prepare(`SELECT * FROM workbench_agent_discovery_review_subjects WHERE subject_id=? AND status='awaiting_supervisor'`).get(proposalId);
    if (subject) {
      const safeReceipt = (results.retrievals ?? []).filter((item) => item.approvalId === proposal.approvalId).map((item) => ({
        approvalId: item.approvalId, candidateId: item.candidateId, title: item.title, sourceTitle: item.sourceTitle,
        canonicalUrl: item.canonicalUrl, host: item.host,
      }));
      const scope = JSON.parse(subject.source_scope_json);
      scope.submittedApprovalId = proposal.approvalId;
      scope.submittedReceiptJson = JSON.stringify(safeReceipt);
      scope.submittedReceiptDigest = hash(safeReceipt);
      store.db.prepare(`UPDATE workbench_agent_discovery_review_subjects SET source_scope_json=?,source_scope_digest=?,updated_at=?
        WHERE subject_id=? AND status='awaiting_supervisor'`).run(JSON.stringify(scope), hash(scope), new Date(now()).toISOString(), proposalId);
    }
    return { proposalId, status: 'pending_evaluation', results };
  }
  return Object.freeze({ submit, readContext, readForHandoff, submitRecommendation, previewContext, approveContext, revokeContext,
    list, bind, searchOnce, get, prepareReview, readReviewPacket, readSubjectForHandoff, createReworkTask, captureReview, captureCompletedReviewOwner,
    captureTerminalReview, onCeoTerminal, adopt, activateAdoption });
}
