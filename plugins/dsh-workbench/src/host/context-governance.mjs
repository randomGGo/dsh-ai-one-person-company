import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_ARCHIVE_AGENT_ID } from '../shared/default-organization.mjs';
import { execAtomicSchema } from './sqlite-schema-batch.mjs';

const schemaSql = `CREATE TABLE IF NOT EXISTS workbench_context_governance (
  handoff_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  checkpoint_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_context_rotation_packets (
  handoff_id TEXT NOT NULL,
  packet_version INTEGER NOT NULL,
  checkpoint_version INTEGER NOT NULL,
  packet_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (handoff_id, packet_version)
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_context_archive_proposals (
  handoff_id TEXT NOT NULL,
  checkpoint_version INTEGER NOT NULL,
  proposal_id TEXT NOT NULL UNIQUE,
  source_digest TEXT NOT NULL,
  attached_at TEXT NOT NULL,
  PRIMARY KEY (handoff_id, checkpoint_version)
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_context_archive_assessments (
  handoff_id TEXT NOT NULL,
  checkpoint_version INTEGER NOT NULL,
  source_digest TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN ('no-content-change','maintenance-required')),
  archive_employee_id TEXT NOT NULL,
  archive_handoff_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  event_assessment_id TEXT,
  evidence_json TEXT NOT NULL,
  assessed_at TEXT NOT NULL,
  PRIMARY KEY (handoff_id, checkpoint_version)
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_context_governance_history_pages (
  event_id TEXT NOT NULL,
  archive_handoff_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  before_seq INTEGER NOT NULL,
  through_seq INTEGER NOT NULL,
  next_before_seq INTEGER,
  has_more INTEGER NOT NULL,
  turn_start_included INTEGER NOT NULL,
  page_digest TEXT NOT NULL,
  record_count INTEGER NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY (event_id,archive_handoff_id,before_seq)
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_context_governance_event_assessments (
  event_id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL,
  checkpoint_version INTEGER NOT NULL,
  source_digest TEXT NOT NULL,
  event_assessment_id TEXT NOT NULL UNIQUE,
  disposition TEXT NOT NULL CHECK (disposition IN ('no-content-change','maintenance-required')),
  archive_employee_id TEXT NOT NULL,
  archive_handoff_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  assessed_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS workbench_context_archive_outcome_assessments (
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN ('no-content-change','maintenance-required')),
  archive_employee_id TEXT NOT NULL,
  archive_handoff_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  assessed_at TEXT NOT NULL,
  PRIMARY KEY(source_kind,source_id,source_digest)
) STRICT`;

const fail = (code) => { throw new Error(code); };
const validId = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 120;
const validText = (value, max = 4000) => typeof value === 'string' && value.length <= max;
const checkpointSemanticDigest = (checkpoint) => createHash('sha256').update(JSON.stringify({
  stage: checkpoint?.stage ?? '', progress: checkpoint?.progress ?? '', blockers: checkpoint?.blockers ?? [],
  nextStep: checkpoint?.nextStep ?? '', evidenceRefs: checkpoint?.evidenceRefs ?? [],
}), 'utf8').digest('hex');

export function createContextGovernanceService({ store, archiveMaintenance = null, resolveAgentContext = null, resolveArchiveAssignment = null, readSessionHistoryPage = null, authorizeSessionHistoryRead = null } = {}) {
  if (!store?.db?.exec || !store.db.prepare) throw new Error('context-governance-store-invalid');
  if (archiveMaintenance !== null && typeof archiveMaintenance.getOwnerView !== 'function') throw new Error('context-governance-archive-service-invalid');
  execAtomicSchema(store.db, schemaSql);
  const assessmentColumns = new Set(store.db.prepare('PRAGMA table_info(workbench_context_archive_assessments)').all().map((column) => column.name));
  if (!assessmentColumns.has('event_assessment_id')) store.db.exec('ALTER TABLE workbench_context_archive_assessments ADD COLUMN event_assessment_id TEXT');
  const historyPageColumns = new Set(store.db.prepare('PRAGMA table_info(workbench_context_governance_history_pages)').all().map((column) => column.name));
  if (!historyPageColumns.has('turn_start_included')) store.db.exec('ALTER TABLE workbench_context_governance_history_pages ADD COLUMN turn_start_included INTEGER NOT NULL DEFAULT 0');

  function get(handoffId) {
    if (!validId(handoffId)) fail('context-governance-handoff-id-invalid');
    const row = store.db.prepare('SELECT version,checkpoint_json AS checkpoint,updated_at AS updatedAt FROM workbench_context_governance WHERE handoff_id=?').get(handoffId);
    if (!row) return null;
    const proposal = store.db.prepare('SELECT proposal_id AS archiveProposalId,source_digest AS archiveSourceDigest FROM workbench_context_archive_proposals WHERE handoff_id=? AND checkpoint_version=?').get(handoffId, row.version);
    const assessment = store.db.prepare('SELECT source_digest AS sourceDigest,disposition,archive_employee_id AS archiveEmployeeId,archive_handoff_id AS archiveHandoffId,assignment_id AS assignmentId,evidence_json AS evidence,assessed_at AS assessedAt FROM workbench_context_archive_assessments WHERE handoff_id=? AND checkpoint_version=?').get(handoffId, row.version);
    return { ...JSON.parse(row.checkpoint), ...(proposal ?? {}), ...(assessment ? { archiveAssessment: { ...assessment, evidence: JSON.parse(assessment.evidence) } } : {}), handoffId, version: row.version, updatedAt: row.updatedAt };
  }

  function executionBinding(handoffId) {
    const handoff = store.getHandoff(handoffId);
    if (!handoff) fail('handoff-not-found');
    const result = handoff.execution?.result ?? null;
    const sessionRows = store.getAgentSessionState?.({ employeeId: handoff.agentId, taskId: handoffId }) ?? [];
    const sessions = (Array.isArray(sessionRows) ? sessionRows : [sessionRows]).filter(Boolean).map((item) => ({
      employeeId: item.employeeId, taskId: item.taskId, handoffId: item.handoffId, sessionId: item.sessionId,
      stage: item.stage, isCurrent: item.isCurrent === true, bindingVersion: item.bindingVersion ?? null,
      scopeDigest: item.scopeDigest ?? null,
    })).sort((a, b) => String(a.bindingVersion ?? '').localeCompare(String(b.bindingVersion ?? '')) || String(a.sessionId).localeCompare(String(b.sessionId)));
    return {
      requestId: handoff.execution?.requestId ?? null,
      sessionId: handoff.execution?.sessionId ?? null,
      status: handoff.execution?.status ?? null,
      resultDigest: result === null ? null : createHash('sha256').update(JSON.stringify(result), 'utf8').digest('hex'),
      sessionBinding: sessions,
    };
  }

  function actorFor(handoffId, action) {
    if (typeof resolveAgentContext !== 'function') fail('context-governance-agent-context-unavailable');
    const handoff = store.getHandoff(handoffId);
    if (!handoff) fail('handoff-not-found');
    const context = resolveAgentContext({ action, handoff });
    if (!context || context.handoffId !== handoffId || context.taskId !== handoffId
      || !validId(context.actorId) || !validId(context.sessionId) || !validId(context.role)) fail('context-governance-agent-context-invalid');
    const agent = store.listAgents().find((item) => item.id === context.actorId && item.status === 'enabled');
    if (!agent) fail('context-governance-agent-unavailable');
    return { context, agent };
  }

  function saveCheckpoint(input, actor) {
    const handoff = store.getHandoff(input?.handoffId);
    if (!handoff) fail('handoff-not-found');
    if (!input || !validId(input.handoffId) || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 0
      || !validText(input.stage, 200) || !validText(input.progress) || !validText(input.nextStep, 1000)
      || !Array.isArray(input.blockers) || input.blockers.length > 30 || input.blockers.some((item) => !validText(item, 1000))
      || (input.evidenceRefs !== undefined && (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length > 50 || input.evidenceRefs.some((item) => !validText(item, 1000) || !item.trim())))
      || !['required', 'no-content-change'].includes(input.archiveDisposition)
      || Object.keys(input).some((key) => !['handoffId','expectedVersion','stage','progress','nextStep','blockers','evidenceRefs','archiveDisposition'].includes(key))) fail('context-governance-checkpoint-invalid');
    if (actor.kind === 'agent' && input.archiveDisposition === 'no-content-change'
      && actor.context.actorId !== DEFAULT_ARCHIVE_AGENT_ID) {
      fail('context-governance-archive-disposition-forbidden');
    }
    const current = get(input.handoffId);
    const version = current?.version ?? 0;
    if (version !== input.expectedVersion) fail('context-governance-version-conflict');
    const evidenceRefs = [...new Set([...(current?.evidenceRefs ?? []), ...(input.evidenceRefs ?? [])])];
    if (evidenceRefs.length > 50) fail('context-governance-evidence-limit');
    const next = {
      stage: input.stage, progress: input.progress, blockers: [...input.blockers], nextStep: input.nextStep,
      evidenceRefs,
      archiveDisposition: input.archiveDisposition,
      ...(current?.runtimeSessions ? { runtimeSessions: current.runtimeSessions } : {}),
      archiveStatus: input.archiveDisposition === 'no-content-change'
        ? actor.kind === 'owner' ? 'manual_no_content_change' : 'governance_no_content_change'
        : 'pending',
      savedBy: { kind: actor.kind, actorId: actor.actorId ?? null, sessionId: actor.sessionId ?? null },
      ...(actor.kind === 'owner' && input.archiveDisposition === 'no-content-change' ? { archiveNote: '无需正式内容变更（人工判断）' } : {}),
    };
    const changed = store.db.prepare(`INSERT INTO workbench_context_governance (handoff_id,version,checkpoint_json,updated_at)
      VALUES (?,?,?,?) ON CONFLICT(handoff_id) DO UPDATE SET version=excluded.version,checkpoint_json=excluded.checkpoint_json,updated_at=excluded.updated_at
      WHERE workbench_context_governance.version=?`).run(input.handoffId, version + 1, JSON.stringify(next), new Date().toISOString(), version);
    if (Number(changed.changes) !== 1) fail('context-governance-version-conflict');
    return get(input.handoffId);
  }

  function readResolvedEventEvidence(handoffId, checkpointVersion, sourceDigest) {
    const events = store.getAgentSessionGovernanceEvents?.({ taskId: handoffId, status: 'resolved' }) ?? [];
    const rows = store.db.prepare(`SELECT event_id AS eventId,checkpoint_version AS checkpointVersion,source_digest AS sourceDigest,event_assessment_id AS assessmentId,
      disposition,archive_handoff_id AS archiveHandoffId,assignment_id AS assignmentId,evidence_json AS evidence
      FROM workbench_context_governance_event_assessments WHERE handoff_id=?`).all(handoffId);
    const notes = [];
    const evidenceRefs = [];
    for (const event of events) {
      const row = rows.find((item) => item.eventId === event.eventId && item.assessmentId === event.assessmentId);
      const evidence = row ? JSON.parse(row.evidence) : null;
      const pages = row && store.db.prepare(`SELECT before_seq AS beforeSeq,next_before_seq AS nextBeforeSeq,has_more AS hasMore,turn_start_included AS turnStartIncluded,
        page_digest AS pageDigest,grant_id AS grantId FROM workbench_context_governance_history_pages
        WHERE event_id=? AND archive_handoff_id=? AND assignment_id=? ORDER BY before_seq DESC`).all(event.eventId, row.archiveHandoffId, row.assignmentId);
      const pageRefs = (pages ?? []).map((page) => `session-history:${event.eventId}:${page.pageDigest}`);
      const completeHistory = pages?.length > 0 && pages.at(-1).hasMore === 0 && pages.at(-1).turnStartIncluded === 1
        && pages[0].beforeSeq === event.eventSeq + 1
        && pages.slice(1).every((page, index) => page.beforeSeq === pages[index].nextBeforeSeq)
        && new Set(pages.map((page) => page.grantId)).size === 1;
      if (!row || row.checkpointVersion !== checkpointVersion || row.checkpointVersion <= event.checkpointVersion
        || row.sourceDigest !== sourceDigest || !/^[a-f0-9]{64}$/.test(row.sourceDigest)
        || typeof evidence?.note !== 'string' || !evidence.note.trim() || !evidence.evidenceRefs?.includes(event.evidenceRef)
        || !pages?.length || pageRefs.some((ref) => !evidence.evidenceRefs.includes(ref))
        || (row.disposition === 'no-content-change' && !completeHistory)) {
        return { ready: false, reason: 'session-governance-assessment-evidence-missing', notes: [], evidenceRefs: [] };
      }
      notes.push(evidence.note);
      evidenceRefs.push(...evidence.evidenceRefs);
    }
    return { ready: true, notes, evidenceRefs: [...new Set(evidenceRefs)] };
  }

  async function archiveReadiness(checkpoint) {
    if (!checkpoint) return { ready: false, reason: 'checkpoint-missing' };
    if (!checkpoint.stage.trim() || !checkpoint.progress.trim() || !checkpoint.nextStep.trim()) return { ready: false, reason: 'checkpoint-incomplete' };
    const requiredEvents = store.getAgentSessionGovernanceEvents?.({ taskId: checkpoint.handoffId, status: 'required' }) ?? [];
    if (requiredEvents.length) return { ready: false, reason: 'session-governance-event-pending' };
    const blockedEvents = store.getAgentSessionGovernanceEvents?.({ taskId: checkpoint.handoffId, status: 'blocked' }) ?? [];
    if (blockedEvents.length) return { ready: false, reason: 'session-governance-event-blocked' };
    if (checkpoint.archiveDisposition === 'no-content-change' && checkpoint.archiveStatus === 'manual_no_content_change'
      && checkpoint.savedBy?.kind === 'owner') {
      const handoff = store.getHandoff(checkpoint.handoffId);
      const events = typeof store.getAgentSessionGovernanceEvents === 'function'
        ? store.getAgentSessionGovernanceEvents({ taskId: checkpoint.handoffId, status: 'all' }) : null;
      const binding = executionBinding(checkpoint.handoffId);
      if (events !== null && !Array.isArray(events)) {
        return { ready: false, reason: 'session-governance-event-store-unavailable' };
      }
      if (['pending', 'queued', 'queued_paused'].includes(handoff?.execution?.status)
        && !handoff.execution.sessionId && !handoff.execution.requestId && (events === null || events.length === 0)
        && !binding.sessionBinding.some((session) => session.isCurrent)) {
        return { ready: true, status: 'manual_no_content_change', label: '无需正式内容变更（人工判断）',
          bindingState: 'unassigned', checkpointVersion: checkpoint.version,
          sourceDigest: checkpointSemanticDigest(checkpoint) };
      }
    }
    const currentSource = getCheckpointArchiveSource(checkpoint.handoffId, checkpoint.version);
    const resolvedEventEvidence = readResolvedEventEvidence(checkpoint.handoffId, checkpoint.version, currentSource.summaryDigest);
    if (!resolvedEventEvidence.ready) return { ready: false, reason: resolvedEventEvidence.reason };
    if (checkpoint.archiveDisposition === 'no-content-change') return {
      ready: true, status: checkpoint.archiveStatus,
      label: checkpoint.archiveStatus === 'manual_no_content_change' ? '无需正式内容变更（人工判断）' : '档案治理Agent判断无需正式内容变更',
      ...(checkpoint.archiveStatus === 'governance_no_content_change' ? {
        sourceDigest: currentSource.summaryDigest,
        checkpointVersion: checkpoint.version, assignmentId: checkpoint.archiveAssessment?.assignmentId,
        archiveSummary: [...resolvedEventEvidence.notes, ...(resolvedEventEvidence.notes.length ? [] : [checkpoint.archiveAssessment?.evidence?.note])].filter(Boolean).join('\n\n'),
        archiveEvidenceRefs: [...new Set([...resolvedEventEvidence.evidenceRefs, ...(resolvedEventEvidence.notes.length ? [] : (checkpoint.archiveAssessment?.evidence?.evidenceRefs ?? []))])],
      } : {}),
    };
    if (checkpoint.archiveAssessment?.sourceDigest === currentSource.summaryDigest
      && checkpoint.archiveAssessment.disposition === 'no-content-change') {
      return { ready: true, status: 'governance_no_content_change', assignmentId: checkpoint.archiveAssessment.assignmentId,
        checkpointVersion: checkpoint.version, sourceDigest: currentSource.summaryDigest,
        archiveSummary: [...resolvedEventEvidence.notes, ...(resolvedEventEvidence.notes.length ? [] : [checkpoint.archiveAssessment.evidence?.note])].filter(Boolean).join('\n\n'),
        archiveEvidenceRefs: [...new Set([...resolvedEventEvidence.evidenceRefs, ...(resolvedEventEvidence.notes.length ? [] : (checkpoint.archiveAssessment.evidence?.evidenceRefs ?? []))])] };
    }
    if (!archiveMaintenance) return { ready: false, reason: 'archive-maintenance-not-integrated' };
    if (!checkpoint.archiveProposalId) return { ready: false, reason: 'archive-maintenance-pending' };
    try {
      const view = await archiveMaintenance.getOwnerView(checkpoint.archiveProposalId);
      const source = getCheckpointArchiveSource(checkpoint.handoffId, checkpoint.version);
      if (view.sourceId !== checkpoint.handoffId || view.sourceKind !== 'checkpoint' || view.checkpointVersion !== checkpoint.version
        || view.sourceDigest !== source.summaryDigest) return { ready: false, reason: 'archive-source-or-version-mismatch' };
      if (view.status !== 'written' || !view.currentMatchesProposal) return { ready: false, reason: `archive-${view.status ?? 'uncertain'}` };
      if (typeof archiveMaintenance.verifyTransitionEvidence === 'function') {
        const evidence = await archiveMaintenance.verifyTransitionEvidence({ id: view.id, proposalDigest: view.proposalDigest,
          sourceId: checkpoint.handoffId, checkpointVersion: checkpoint.version, sourceDigest: source.summaryDigest });
        if (evidence?.ready !== true || evidence.id !== view.id || evidence.proposalDigest !== view.proposalDigest
          || evidence.sourceId !== checkpoint.handoffId || evidence.checkpointVersion !== checkpoint.version
          || evidence.sourceDigest !== source.summaryDigest) return { ready: false, reason: evidence?.reason ?? 'archive-transition-evidence-unverified' };
      } else {
        const reviews = view.reviews ?? [];
        if (reviews.find((item) => item.reviewType === 'owner')?.decision !== 'approved') return { ready: false, reason: 'archive-owner-review-required' };
        if (reviews.find((item) => item.reviewType === 'independent_agent')?.decision !== 'approved') return { ready: false, reason: 'archive-independent-review-required' };
      }
      return { ready: true, status: 'written', proposalId: view.id, proposalDigest: view.proposalDigest, sourceId: view.sourceId, checkpointVersion: view.checkpointVersion, sourceDigest: view.sourceDigest };
    } catch (error) {
      return { ready: false, reason: error?.message || 'archive-state-uncertain' };
    }
  }

  function rotationPacketDigest(packet) {
    const { handoffId, checkpointVersion, checkpoint, archive, executionBinding, savedBy } = packet;
    return createHash('sha256').update(JSON.stringify({ handoffId, checkpointVersion, checkpoint, archive, executionBinding, savedBy }), 'utf8').digest('hex');
  }

  async function prepareRotation(handoffId, expectedVersion, parkedSource = null) {
    const checkpoint = get(handoffId);
    if (!checkpoint || checkpoint.version !== expectedVersion) fail('context-governance-version-conflict');
    const binding = executionBinding(handoffId);
    const archive = await archiveReadiness(checkpoint);
    const current = get(handoffId);
    if (!current || current.version !== expectedVersion) fail('context-governance-version-conflict');
    if (JSON.stringify(executionBinding(handoffId)) !== JSON.stringify(binding)) fail('context-governance-handoff-changed');
    const packetVersion = store.db.prepare('SELECT COALESCE(MAX(packet_version),0)+1 AS version FROM workbench_context_rotation_packets WHERE handoff_id=?').get(handoffId).version;
    const packet = {
      id: randomUUID(), handoffId, checkpointVersion: checkpoint.version,
      status: archive.ready ? 'ready' : 'blocked', blockedReason: archive.ready ? null : archive.reason,
      executionBinding: binding,
      checkpoint: { stage: checkpoint.stage, progress: checkpoint.progress, blockers: checkpoint.blockers, nextStep: checkpoint.nextStep, evidenceRefs: checkpoint.evidenceRefs, archiveDisposition: checkpoint.archiveDisposition, archiveStatus: checkpoint.archiveStatus, runtimeSessions: checkpoint.runtimeSessions ?? [] },
      archive, createdAt: new Date().toISOString(), savedBy: checkpoint.savedBy,
    };
    packet.summaryDigest = rotationPacketDigest(packet);
    if (parkedSource) {
      const { source, parkVersion } = parkedSource;
      const park = store.getExecutionSlotPark?.(handoffId);
      if (park?.status !== 'parked' || park.version !== parkVersion
        || park.sessionId !== binding.sessionId || park.requestId !== binding.requestId
        || binding.status !== 'interrupted' || binding.resultDigest !== null
        || !archive.ready || rotationPacketDigest({ ...packet, executionBinding: { ...binding, status: 'running' } }) !== source.summaryDigest) {
        fail('context-governance-parked-packet-changed');
      }
    }
    const previous = store.db.prepare(`SELECT packet_version,packet_json FROM workbench_context_rotation_packets
      WHERE handoff_id=? AND checkpoint_version=? ORDER BY packet_version DESC LIMIT 1`).get(handoffId, checkpoint.version);
    if (previous) {
      let saved;
      try { saved = JSON.parse(previous.packet_json); } catch {}
      if (saved?.handoffId === handoffId && saved.checkpointVersion === checkpoint.version && saved.summaryDigest === packet.summaryDigest
        && JSON.stringify([saved.executionBinding, saved.checkpoint, saved.archive, saved.savedBy, saved.status, saved.blockedReason])
          === JSON.stringify([packet.executionBinding, packet.checkpoint, packet.archive, packet.savedBy, packet.status, packet.blockedReason])) {
        return { ...saved, packetVersion: previous.packet_version };
      }
    }
    store.db.prepare('INSERT INTO workbench_context_rotation_packets (handoff_id,packet_version,checkpoint_version,packet_json,created_at) VALUES (?,?,?,?,?)')
      .run(handoffId, packetVersion, checkpoint.version, JSON.stringify(packet), packet.createdAt);
    return { packetVersion, ...packet };
  }

  async function rebindParkedResumePacket(handoffId, packetVersion, expectedCheckpointVersion, expectedDigest, parkVersion) {
    const row = store.db.prepare('SELECT checkpoint_version AS checkpointVersion,packet_json AS packet FROM workbench_context_rotation_packets WHERE handoff_id=? AND packet_version=?')
      .get(handoffId, packetVersion);
    const source = row && JSON.parse(row.packet);
    if (!source || source.status !== 'ready' || source.handoffId !== handoffId || row.checkpointVersion !== expectedCheckpointVersion
      || source.checkpointVersion !== expectedCheckpointVersion || source.executionBinding?.status !== 'running'
      || source.executionBinding.resultDigest !== null || source.summaryDigest !== expectedDigest
      || rotationPacketDigest(source) !== expectedDigest) {
      fail('context-governance-parked-packet-invalid');
    }
    return prepareRotation(handoffId, expectedCheckpointVersion, { source, parkVersion });
  }

  async function readResumePacket(handoffId, packetVersion, expectedStateVersion) {
    if (!validId(handoffId) || !Number.isInteger(packetVersion) || !Number.isInteger(expectedStateVersion)) fail('context-governance-packet-input-invalid');
    const row = store.db.prepare('SELECT checkpoint_version AS checkpointVersion,packet_json AS packet FROM workbench_context_rotation_packets WHERE handoff_id=? AND packet_version=?').get(handoffId, packetVersion);
    if (!row) fail('context-governance-packet-not-found');
    const checkpoint = get(handoffId);
    const packet = JSON.parse(row.packet);
    if (!checkpoint || checkpoint.version !== expectedStateVersion || row.checkpointVersion !== expectedStateVersion
      || packet.checkpointVersion !== expectedStateVersion) return { id: packet.id, handoffId, packetVersion, checkpointVersion: row.checkpointVersion, status: 'blocked', blockedReason: 'checkpoint-changed', summaryDigest: packet.summaryDigest };
    const binding = executionBinding(handoffId);
    if (JSON.stringify(binding) !== JSON.stringify(packet.executionBinding)) return { id: packet.id, handoffId, packetVersion, checkpointVersion: row.checkpointVersion, status: 'blocked', blockedReason: 'handoff-changed', executionBinding: binding, summaryDigest: packet.summaryDigest };
    const archive = await archiveReadiness(checkpoint);
    const current = get(handoffId);
    if (!current || current.version !== expectedStateVersion) return { id: packet.id, handoffId, packetVersion, checkpointVersion: row.checkpointVersion, status: 'blocked', blockedReason: 'checkpoint-changed', summaryDigest: packet.summaryDigest };
    const currentBinding = executionBinding(handoffId);
    if (JSON.stringify(currentBinding) !== JSON.stringify(packet.executionBinding)) return { id: packet.id, handoffId, packetVersion, checkpointVersion: row.checkpointVersion, status: 'blocked', blockedReason: 'handoff-changed', executionBinding: currentBinding, summaryDigest: packet.summaryDigest };
    if (!archive.ready || JSON.stringify(archive) !== JSON.stringify(packet.archive)) {
      return { id: packet.id, handoffId, packetVersion, checkpointVersion: row.checkpointVersion, status: 'blocked', blockedReason: archive.reason ?? 'archive-state-changed', archive, summaryDigest: packet.summaryDigest };
    }
    return { ...packet, packetVersion };
  }

  async function verifyResumePacketForTransition(handoffId, packetVersion, expectedCheckpointVersion) {
    if (!validId(handoffId) || !Number.isInteger(packetVersion) || !Number.isInteger(expectedCheckpointVersion)) fail('context-governance-packet-input-invalid');
    const row = store.db.prepare('SELECT checkpoint_version AS checkpointVersion,packet_json AS packet FROM workbench_context_rotation_packets WHERE handoff_id=? AND packet_version=?').get(handoffId, packetVersion);
    if (!row) fail('context-governance-packet-not-found');
    const packet = JSON.parse(row.packet);
    const checkpoint = get(handoffId);
    if (packet.status !== 'ready' || row.checkpointVersion !== expectedCheckpointVersion || packet.checkpointVersion !== expectedCheckpointVersion) {
      return { status: 'blocked', blockedReason: 'packet-not-ready-or-version-mismatch', handoffId, packetVersion, checkpointVersion: row.checkpointVersion };
    }
    const currentProjection = checkpoint && {
      stage: checkpoint.stage, progress: checkpoint.progress, blockers: checkpoint.blockers, nextStep: checkpoint.nextStep,
      evidenceRefs: checkpoint.evidenceRefs, archiveDisposition: checkpoint.archiveDisposition, archiveStatus: checkpoint.archiveStatus,
    };
    const packetProjection = {
      stage: packet.checkpoint.stage, progress: packet.checkpoint.progress, blockers: packet.checkpoint.blockers, nextStep: packet.checkpoint.nextStep,
      evidenceRefs: packet.checkpoint.evidenceRefs, archiveDisposition: packet.checkpoint.archiveDisposition, archiveStatus: packet.checkpoint.archiveStatus,
    };
    if (!checkpoint || checkpoint.version < expectedCheckpointVersion || JSON.stringify(currentProjection) !== JSON.stringify(packetProjection)
      || JSON.stringify(checkpoint.savedBy) !== JSON.stringify(packet.savedBy)) return { status: 'blocked', blockedReason: 'checkpoint-semantics-changed', handoffId, packetVersion, checkpointVersion: checkpoint?.version ?? null };
    const requiredEvents = store.getAgentSessionGovernanceEvents?.({ taskId: handoffId, status: 'required' }) ?? [];
    if (requiredEvents.length) return { status: 'blocked', blockedReason: 'session-governance-event-pending', handoffId, packetVersion, checkpointVersion: checkpoint.version };
    const blockedEvents = store.getAgentSessionGovernanceEvents?.({ taskId: handoffId, status: 'blocked' }) ?? [];
    if (blockedEvents.length) return { status: 'blocked', blockedReason: 'session-governance-event-blocked', handoffId, packetVersion, checkpointVersion: checkpoint.version };
    const sourceRow = store.db.prepare('SELECT source_digest AS sourceDigest FROM workbench_context_archive_proposals WHERE handoff_id=? AND checkpoint_version=?').get(handoffId, expectedCheckpointVersion);
    const assessmentRow = store.db.prepare('SELECT source_digest AS sourceDigest,disposition,assignment_id AS assignmentId,evidence_json AS evidence FROM workbench_context_archive_assessments WHERE handoff_id=? AND checkpoint_version=?').get(handoffId, expectedCheckpointVersion);
    if (packet.archive?.sourceDigest && packet.archive.sourceDigest !== sourceRow?.sourceDigest && packet.archive.sourceDigest !== assessmentRow?.sourceDigest) {
      return { status: 'blocked', blockedReason: 'archive-source-changed', handoffId, packetVersion, checkpointVersion: checkpoint.version };
    }
    if (packet.archive?.status === 'written') {
      try {
        if (typeof archiveMaintenance?.verifyTransitionEvidence !== 'function') return { status: 'blocked', blockedReason: 'archive-transition-verifier-unavailable', handoffId, packetVersion, checkpointVersion: checkpoint.version };
        const verified = await archiveMaintenance.verifyTransitionEvidence({
          id: packet.archive.proposalId, proposalDigest: packet.archive.proposalDigest,
          sourceId: handoffId, checkpointVersion: expectedCheckpointVersion, sourceDigest: packet.archive.sourceDigest,
        });
        if (!verified?.ready) {
          return { status: 'blocked', blockedReason: verified?.reason ? `archive-${verified.reason}` : 'archive-state-changed', handoffId, packetVersion, checkpointVersion: checkpoint.version };
        }
      } catch (error) {
        return { status: 'blocked', blockedReason: error?.message || 'archive-state-uncertain', handoffId, packetVersion, checkpointVersion: checkpoint.version };
      }
    } else if (packet.archive?.status === 'governance_no_content_change') {
      if (assessmentRow?.disposition !== 'no-content-change' || assessmentRow.assignmentId !== packet.archive.assignmentId) {
        return { status: 'blocked', blockedReason: 'archive-assessment-changed', handoffId, packetVersion, checkpointVersion: checkpoint.version };
      }
      const eventEvidence = readResolvedEventEvidence(handoffId, expectedCheckpointVersion, packet.archive.sourceDigest);
      const summary = [...eventEvidence.notes, ...(eventEvidence.notes.length ? [] : [JSON.parse(assessmentRow.evidence).note])].filter(Boolean).join('\n\n');
      const refs = [...new Set([...eventEvidence.evidenceRefs, ...(eventEvidence.notes.length ? [] : (JSON.parse(assessmentRow.evidence).evidenceRefs ?? []))])];
      if (!eventEvidence.ready || summary !== packet.archive.archiveSummary || JSON.stringify(refs) !== JSON.stringify(packet.archive.archiveEvidenceRefs)) {
        return { status: 'blocked', blockedReason: 'archive-assessment-changed', handoffId, packetVersion, checkpointVersion: checkpoint.version };
      }
    }
    return { ...packet, packetVersion, status: 'ready', checkpointVersion: expectedCheckpointVersion, observedCheckpointVersion: checkpoint.version, transitionVerified: true };
  }

  function recordRuntimeStatus(handoffId, input) {
    if (!validId(handoffId) || !input || !['created', 'prompted', 'running', 'terminal'].includes(input.stage)
      || !validId(input.sessionId) || (input.requestId !== undefined && !validId(input.requestId))
      || !validText(input.progress, 500) || !validText(input.nextStep, 500)
      || !Array.isArray(input.blockers) || input.blockers.length > 10 || input.blockers.some((item) => !validText(item, 300))
      || !Array.isArray(input.evidenceRefs) || input.evidenceRefs.length > 10 || input.evidenceRefs.some((item) => !validText(item, 500))) {
      fail('context-governance-runtime-status-invalid');
    }
    const handoff = store.getHandoff(handoffId);
    if (!handoff) fail('handoff-not-found');
    const current = get(handoffId);
    if (input.requestId !== undefined && (input.requestId !== handoff.execution?.requestId || input.sessionId !== handoff.execution?.sessionId)) return current;
    const version = current?.version ?? 0;
    const checkpoint = current ? { ...current } : {
      handoffId, stage: '', progress: '', blockers: [], nextStep: '', evidenceRefs: [],
      archiveDisposition: 'required', archiveStatus: 'pending', savedBy: { kind: 'host', actorId: null, sessionId: null },
    };
    delete checkpoint.version;
    delete checkpoint.updatedAt;
    delete checkpoint.handoffId;
    const runtimeSession = {
        sessionId: input.sessionId, ...(input.requestId !== undefined ? { requestId: input.requestId } : {}), stage: input.stage, progress: input.progress,
        blockers: [...input.blockers], nextStep: input.nextStep, evidenceRefs: [...input.evidenceRefs],
        observedAt: new Date().toISOString(),
    };
    const runtimeSessions = [...(checkpoint.runtimeSessions ?? [])];
    const requestIndex = runtimeSessions.findIndex((item) => item.sessionId === input.sessionId && item.requestId === input.requestId);
    if (requestIndex >= 0) runtimeSessions[requestIndex] = runtimeSession;
    else runtimeSessions.push(runtimeSession);
    const next = { ...checkpoint, runtimeSessions };
    if (input.stage === 'terminal' && !next.stage.trim() && !next.progress.trim() && !next.nextStep.trim()) {
      next.stage = input.stage;
      next.progress = input.progress;
      next.blockers = [...input.blockers];
      next.nextStep = input.nextStep;
      next.evidenceRefs = [...new Set([...(next.evidenceRefs ?? []), ...input.evidenceRefs])];
    }
    const changed = store.db.prepare(`INSERT INTO workbench_context_governance (handoff_id,version,checkpoint_json,updated_at)
      VALUES (?,?,?,?) ON CONFLICT(handoff_id) DO UPDATE SET version=excluded.version,checkpoint_json=excluded.checkpoint_json,updated_at=excluded.updated_at
      WHERE workbench_context_governance.version=?`).run(handoffId, version + 1, JSON.stringify(next), new Date().toISOString(), version);
    if (Number(changed.changes) !== 1) fail('context-governance-version-conflict');
    return get(handoffId);
  }

  function getCheckpointArchiveSource(handoffId, expectedVersion) {
    const checkpoint = get(handoffId);
    if (!checkpoint || checkpoint.version !== expectedVersion) fail('context-governance-version-conflict');
    const handoff = store.getHandoff(handoffId);
    const hasControlledWaitTables = ['workbench_goal_workflow_decisions', 'workbench_goal_workflow_continuation_tasks',
      'workbench_owner_task_continuation_receipts'].every((name) => store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(name));
    const controlledWait = handoff?.execution?.status === 'failed' && hasControlledWaitTables && (() => {
      const row = store.db.prepare(`SELECT d.*,t.status AS task_status,q.state AS queue_state,r.authorization_json
        FROM workbench_goal_workflow_decisions d
        JOIN workbench_goal_workflow_continuation_tasks t ON t.handoff_id=d.task_handoff_id
        LEFT JOIN workbench_execution_queue q ON q.handoff_id=t.handoff_id
        LEFT JOIN workbench_owner_task_continuation_receipts r ON r.handoff_id=t.handoff_id
          AND r.from_request_id=d.source_execution_request_id AND r.from_session_id=d.session_id AND r.status='launch_claimed'
        WHERE d.task_handoff_id=? AND d.source_execution_request_id=? AND d.session_id=?
          AND d.status IN ('pending_user','answered') ORDER BY r.created_at DESC,d.version DESC LIMIT 1`)
        .get(handoffId, handoff.execution.requestId, handoff.execution.sessionId);
      let receipt;
      try { receipt = row?.controlled_wait_json ? JSON.parse(row.controlled_wait_json) : null; } catch {}
      const hostReceipt = receipt?.hostReceipt ?? receipt;
      let authorization;
      try { authorization = row?.authorization_json ? JSON.parse(row.authorization_json) : null; } catch {}
      const recovery = authorization?.goalWorkflowRecovery;
      const claimedRecovery = row?.task_status === 'queued' && row.queue_state === 'claimed'
        && recovery?.controlledWait?.decisionId === row.decision_id && recovery.controlledWait.decisionVersion === row.version
        && recovery.controlledWait.receiptDigest === createHash('sha256').update(JSON.stringify(receipt), 'utf8').digest('hex')
        && recovery.taskRequestId === row.task_request_id && recovery.handoffId === handoffId
        && recovery.sessionId === handoff.execution.sessionId && recovery.sourceRequestId === handoff.execution.requestId;
      if (!row || hostReceipt?.kind !== 'native-finalizer-limit-v1' || hostReceipt.handoffId !== handoffId
        || hostReceipt.sourceExecutionRequestId !== handoff.execution.requestId || hostReceipt.sessionId !== handoff.execution.sessionId
        || hostReceipt.authorizationId !== row.source_authorization_id || hostReceipt.decisionId !== row.decision_id
        || row.task_status !== 'failed' && !claimedRecovery) return false;
      const { receiptDigest, ...base } = hostReceipt;
      return /^[a-f0-9]{64}$/.test(receiptDigest ?? '')
        && receiptDigest === createHash('sha256').update(JSON.stringify(base), 'utf8').digest('hex');
    })();
    if (!handoff || !['running', 'queued', 'queued_paused', 'pending', 'interrupted'].includes(handoff.execution?.status) && !controlledWait) {
      fail('context-governance-checkpoint-source-not-live');
    }
    const taskBinding = executionBinding(handoffId);
    const currentSessions = taskBinding.sessionBinding.filter((item) => item.employeeId === handoff.agentId && item.taskId === handoffId && item.handoffId === handoffId && item.isCurrent);
    if (currentSessions.length !== 1 || !Number.isInteger(currentSessions[0].bindingVersion)) fail('context-governance-checkpoint-session-binding-unavailable');
    const content = {
      handoffId, checkpointVersion: checkpoint.version, stage: checkpoint.stage, progress: checkpoint.progress,
      blockers: checkpoint.blockers, nextStep: checkpoint.nextStep, evidenceRefs: checkpoint.evidenceRefs,
      savedBy: checkpoint.savedBy, taskBinding,
    };
    const summaryDigest = createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
    return {
      kind: 'checkpoint', id: handoffId, checkpointVersion: checkpoint.version, summaryDigest,
      projectName: handoff.snapshot?.card?.projectName ?? null, cardId: handoff.cardId ?? null,
      authorAgentId: handoff.agentId ?? null, taskBinding,
    };
  }

  async function attachArchiveProposal(handoffId, expectedVersion, proposalId) {
    if (!validId(proposalId) || !archiveMaintenance || typeof archiveMaintenance.getSummary !== 'function') fail('context-governance-archive-maintenance-unavailable');
    const checkpoint = get(handoffId);
    if (!checkpoint || checkpoint.version !== expectedVersion) fail('context-governance-version-conflict');
    const source = getCheckpointArchiveSource(handoffId, expectedVersion);
    const proposal = archiveMaintenance.getSummary(proposalId);
    if (proposal.sourceId !== handoffId || proposal.sourceKind !== 'checkpoint' || proposal.checkpointVersion !== expectedVersion || proposal.sourceDigest !== source.summaryDigest) fail('context-governance-proposal-binding-mismatch');
    const result = store.db.prepare(`INSERT INTO workbench_context_archive_proposals(handoff_id,checkpoint_version,proposal_id,source_digest,attached_at)
      VALUES(?,?,?,?,?) ON CONFLICT(handoff_id,checkpoint_version) DO UPDATE SET proposal_id=excluded.proposal_id,source_digest=excluded.source_digest,attached_at=excluded.attached_at
      WHERE workbench_context_archive_proposals.source_digest=excluded.source_digest`).run(handoffId, expectedVersion, proposalId, source.summaryDigest, new Date().toISOString());
    if (Number(result.changes) !== 1) fail('context-governance-proposal-binding-conflict');
    return get(handoffId);
  }

  async function assessQueuedTaskAsArchive(input) {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['targetHandoffId','expectedVersion','sourceDigest','disposition','note','evidenceRefs'].includes(key))
      || !validId(input.targetHandoffId) || !Number.isInteger(input.expectedVersion) || !/^[a-f0-9]{64}$/.test(input.sourceDigest ?? '')
      || !['no-content-change','maintenance-required'].includes(input.disposition)
      || typeof input.note !== 'string' || !input.note.trim() || !validText(input.note, 2000)
      || (input.evidenceRefs !== undefined && (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length > 30 || input.evidenceRefs.some((item) => !validText(item, 500) || !item.trim())))) {
      fail('context-governance-archive-assessment-invalid');
    }
    if (typeof resolveArchiveAssignment !== 'function' || typeof resolveAgentContext !== 'function') fail('context-governance-archive-assignment-unavailable');
    const target = store.getHandoff(input.targetHandoffId);
    if (!target) fail('handoff-not-found');
    const context = resolveAgentContext({ action: 'context-governance-archive-assess', handoff: target });
    if (!context || context.actorId !== DEFAULT_ARCHIVE_AGENT_ID || !validId(context.handoffId) || context.taskId !== context.handoffId
      || !validId(context.sessionId)) fail('context-governance-archive-identity-invalid');
    const archiveAgent = store.listAgents?.().find((item) => item.id === context.actorId && item.status === 'enabled');
    const archiveTask = store.getHandoff(context.handoffId);
    const sessionRows = store.getAgentSessionState?.({ employeeId: context.actorId, taskId: context.taskId });
    const sessions = Array.isArray(sessionRows) ? sessionRows : sessionRows ? [sessionRows] : [];
    const currentSessions = sessions.filter((item) => item.isCurrent === true && item.sessionId === context.sessionId);
    const session = currentSessions.length === 1 ? currentSessions[0] : null;
    if (!archiveAgent || !archiveTask || archiveTask.agentId !== DEFAULT_ARCHIVE_AGENT_ID || archiveTask.execution?.status !== 'running'
      || !session || session.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || session.taskId !== context.taskId
      || session.handoffId !== context.handoffId || session.sessionId !== context.sessionId || !Number.isInteger(session.bindingVersion)) fail('context-governance-archive-session-binding-invalid');
    const assignment = resolveArchiveAssignment({ archiveTaskId: context.taskId, targetHandoffId: input.targetHandoffId, actorId: context.actorId });
    if (!assignment || !validId(assignment.assignmentId) || assignment.targetTaskId !== input.targetHandoffId
      || assignment.projectName !== (target.snapshot?.card?.projectName ?? null) || assignment.queueStatus !== 'acknowledged') fail('context-governance-archive-assignment-invalid');
    const checkpoint = get(input.targetHandoffId);
    if (!checkpoint || checkpoint.version !== input.expectedVersion) fail('context-governance-version-conflict');
    const source = getCheckpointArchiveSource(input.targetHandoffId, input.expectedVersion);
    if (source.summaryDigest !== input.sourceDigest) fail('context-governance-checkpoint-digest-conflict');
    const evidence = { note: input.note ?? '', evidenceRefs: input.evidenceRefs ?? [] };
    store.db.prepare(`INSERT INTO workbench_context_archive_assessments(handoff_id,checkpoint_version,source_digest,disposition,archive_employee_id,archive_handoff_id,assignment_id,evidence_json,assessed_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(handoff_id,checkpoint_version) DO UPDATE SET source_digest=excluded.source_digest,disposition=excluded.disposition,
      archive_employee_id=excluded.archive_employee_id,archive_handoff_id=excluded.archive_handoff_id,assignment_id=excluded.assignment_id,evidence_json=excluded.evidence_json,assessed_at=excluded.assessed_at`)
      .run(input.targetHandoffId, input.expectedVersion, source.summaryDigest, input.disposition, DEFAULT_ARCHIVE_AGENT_ID, context.handoffId, assignment.assignmentId, JSON.stringify(evidence), new Date().toISOString());
    return get(input.targetHandoffId);
  }

  function scanSessionGovernanceQueue({ status = 'required', limit = 100, projectName = null } = {}) {
    if (!['required', 'resolved', 'blocked'].includes(status) || !Number.isInteger(limit) || limit < 1 || limit > 500
      || (projectName !== null && (typeof projectName !== 'string' || !projectName.trim()))) fail('context-governance-event-query-invalid');
    if (typeof store.listSessionGovernanceEvents !== 'function') return { ready: false, reason: 'session-governance-event-store-unavailable', events: [] };
    const events = store.listSessionGovernanceEvents({ status, limit, ...(projectName === null ? {} : { projectName }) });
    return {
      ready: true,
      events: events.map((event) => {
        const checkpoint = get(event.handoffId);
        let reason = null;
        if (!checkpoint) reason = 'checkpoint-missing';
        else if (!Number.isInteger(event.checkpointVersion) || checkpoint.version <= event.checkpointVersion) reason = 'post-event-checkpoint-required';
        else if (!validId(event.evidenceRef)) reason = 'event-evidence-invalid';
        else if (!/^[a-f0-9]{64}$/.test(event.summaryDigest ?? '')) reason = 'event-baseline-invalid';
        let sourceDigest = null;
        if (!reason) {
          try { sourceDigest = getCheckpointArchiveSource(event.handoffId, checkpoint.version).summaryDigest; }
          catch (error) { reason = error?.message || 'checkpoint-source-unavailable'; }
        }
        return { ...event, checkpointVersionNow: checkpoint?.version ?? null,
          baselineMatchesCurrent: checkpoint ? checkpointSemanticDigest(checkpoint) === event.summaryDigest : false,
          sourceDigest, assessmentReady: !reason, blockedReason: reason };
      }),
    };
  }

  function scanRequiredMaintenanceQueue({ limit = 100, projectName = null } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500
      || (projectName !== null && (typeof projectName !== 'string' || !projectName.trim()))) fail('context-governance-maintenance-query-invalid');
    const rows = projectName === null
      ? store.db.prepare(`SELECT handoff_id AS handoffId,version,checkpoint_json AS checkpoint,updated_at AS updatedAt
        FROM workbench_context_governance ORDER BY updated_at DESC,handoff_id LIMIT ?`).all(limit)
      : store.db.prepare(`SELECT g.handoff_id AS handoffId,g.version,g.checkpoint_json AS checkpoint,g.updated_at AS updatedAt
        FROM workbench_context_governance g JOIN workbench_handoffs h ON h.id=g.handoff_id
        JOIN workbench_cards c ON c.id=h.card_id WHERE c.project_name=?
        ORDER BY g.updated_at DESC,g.handoff_id LIMIT ?`).all(projectName, limit);
    const checkpointItems = rows.flatMap((row) => {
        let checkpoint;
        try { checkpoint = JSON.parse(row.checkpoint); } catch { return []; }
        if (checkpoint.archiveDisposition !== 'required') return [];
        const handoff = store.getHandoff(row.handoffId);
        if (!handoff) return [];
        let source = null;
        let blockedReason = null;
        try { source = getCheckpointArchiveSource(row.handoffId, row.version); } catch { blockedReason = 'checkpoint-source-binding-unavailable'; }
        const proposal = store.db.prepare(`SELECT p.proposal_id AS proposalId,p.source_digest AS sourceDigest
          FROM workbench_context_archive_proposals p WHERE p.handoff_id=? AND p.checkpoint_version=?`).get(row.handoffId, row.version);
        const hasMaintenanceProposals = Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preview_archive_maintenance_proposals'").get());
        const proposalStatus = proposal && hasMaintenanceProposals
          ? store.db.prepare('SELECT status FROM preview_archive_maintenance_proposals WHERE id=?').get(proposal.proposalId)?.status : null;
        const assessment = store.db.prepare(`SELECT source_digest AS sourceDigest,disposition,archive_employee_id AS archiveEmployeeId,assignment_id AS assignmentId
          FROM workbench_context_archive_assessments WHERE handoff_id=? AND checkpoint_version=?`).get(row.handoffId, row.version);
        const sourceDigest = source?.summaryDigest ?? null;
        let status = 'pending-assessment';
        if (blockedReason) status = 'blocked';
        else if (proposal && proposal.sourceDigest === sourceDigest && proposalStatus === 'written') status = 'proposal-written';
        else if (proposal && proposal.sourceDigest === sourceDigest && proposalStatus === 'proposed') status = 'proposal-review';
        else if (proposal) status = 'proposal-needs-recovery';
        else if (assessment?.sourceDigest === sourceDigest && assessment.disposition === 'no-content-change') status = 'assessed-no-content-change';
        else if (assessment) status = 'assessment-stale';
        return [{ handoffId: row.handoffId, checkpointVersion: row.version, sourceDigest,
          projectName: handoff.snapshot?.card?.projectName ?? null, taskStatus: handoff.execution?.status ?? null,
          status, blockedReason, proposalId: proposal?.proposalId ?? null, assessmentDisposition: assessment?.disposition ?? null,
          archiveEmployeeId: assessment?.archiveEmployeeId ?? null, assignmentId: assessment?.assignmentId ?? null, updatedAt: row.updatedAt }];
      });
    const outcomeItems = [];
    const outcomeHandoffs = projectName === null ? (store.listHandoffs?.({
      persistedExecutionStatuses: ['completed', 'failed', 'interrupted'], includeNativeUsage: false,
    }) ?? [])
      : store.db.prepare(`SELECT h.id FROM workbench_handoffs h JOIN workbench_cards c ON c.id=h.card_id
        WHERE c.project_name=? AND h.execution_status IN ('completed','failed','interrupted') ORDER BY h.created_at DESC,h.id LIMIT ?`)
        .all(projectName, limit).map(({ id }) => store.getHandoff(id)).filter(Boolean);
    const completedIds = outcomeHandoffs.filter((handoff) => handoff.execution?.status === 'completed').map(({ id }) => id);
    const reviews = completedIds.length ? store.listReviewRequests?.({ handoffIds: completedIds }) ?? [] : [];
    const reviewsByHandoff = new Map(reviews.map((review) => [review.handoffId, review]));
    for (const handoff of outcomeHandoffs) {
      const execution = handoff.execution ?? {};
      if (!['completed', 'failed', 'interrupted'].includes(execution.status)) continue;
      const sources = [];
      if (execution.status === 'completed') {
        const review = reviewsByHandoff.get(handoff.id);
        let handoffSource;
        try { handoffSource = archiveMaintenance?.getAcceptedHandoffMaintenanceSource?.(handoff, review); }
        catch { /* A broken source stays visible through the review status. */ }
        if (handoffSource) sources.push(handoffSource);
        try {
          const workflowSource = archiveMaintenance?.getAcceptedGoalWorkflowSource?.(handoff.id);
          if (workflowSource) sources.push(workflowSource);
        } catch { /* A broken source stays visible through the review status. */ }
        if (execution.result && !handoffSource && review?.status !== 'accepted') {
          const sourceDigest = createHash('sha256').update(JSON.stringify({ kind: 'handoff_result', id: handoff.id, result: execution.result }), 'utf8').digest('hex');
          outcomeItems.push({ itemKey: createHash('sha256').update(`handoff_result\n${handoff.id}\n${sourceDigest}`, 'utf8').digest('hex'), sourceKind: 'handoff_result', sourceId: handoff.id,
            sourceDigest, projectName: handoff.snapshot?.card?.projectName ?? null, taskStatus: execution.status, status: 'awaiting-review', blockedReason: null,
            assessmentDisposition: null, proposalId: null, updatedAt: execution.completedAt ?? handoff.createdAt ?? null });
        }
        if (!sources.length && review?.status === 'accepted') {
          const sourceDigest = /^[a-f0-9]{64}$/.test(review.resultDigest ?? '') ? review.resultDigest
            : createHash('sha256').update(JSON.stringify({ id: handoff.id, result: execution.result ?? null }), 'utf8').digest('hex');
          outcomeItems.push({ itemKey: createHash('sha256').update(`handoff\n${handoff.id}\n${sourceDigest}`, 'utf8').digest('hex'),
            sourceKind: 'handoff', sourceId: handoff.id, sourceDigest, projectName: handoff.snapshot?.card?.projectName ?? null,
            taskStatus: execution.status, status: 'blocked', blockedReason: 'accepted-source-unavailable', assessmentDisposition: null,
            proposalId: null, updatedAt: execution.completedAt ?? handoff.createdAt ?? null });
        }
        if (!sources.length) continue;
      } else {
        sources.push({ kind: 'handoff_runtime', id: handoff.id, digest: createHash('sha256').update(JSON.stringify({ id: handoff.id,
          status: execution.status, sessionId: execution.sessionId ?? null, requestId: execution.requestId ?? null,
          error: execution.error ?? null, diagnostic: execution.diagnostic ?? null, result: execution.result ?? null }), 'utf8').digest('hex') });
      }
      for (const source of sources) {
      const sourceKind = source.kind;
      const sourceId = source.id;
      const sourceDigest = source.digest;
      let blockedReason = !sourceKind || !sourceId || !/^[a-f0-9]{64}$/.test(sourceDigest ?? '') ? 'outcome-source-binding-unavailable' : null;
      let status = 'pending-assessment';
      const assessment = sourceKind && sourceId && sourceDigest
        ? store.db.prepare(`SELECT disposition,archive_employee_id AS archiveEmployeeId,archive_handoff_id AS archiveHandoffId,assignment_id AS assignmentId,assessed_at AS assessedAt
          FROM workbench_context_archive_outcome_assessments WHERE source_kind=? AND source_id=? AND source_digest=?`).get(sourceKind, sourceId, sourceDigest) : null;
      const staleAssessment = sourceKind && sourceId
        ? store.db.prepare('SELECT 1 FROM workbench_context_archive_outcome_assessments WHERE source_kind=? AND source_id=? AND source_digest<>? LIMIT 1').get(sourceKind, sourceId, sourceDigest) : null;
      const proposals = sourceKind && sourceId && archiveMaintenance?.listForSource ? archiveMaintenance.listForSource(sourceId) : [];
      const proposal = proposals.find((item) => item.sourceKind === sourceKind && item.sourceDigest === sourceDigest) ?? null;
      let proposalStatus = null;
      if (proposal) proposalStatus = archiveMaintenance.getSummary(proposal.id).status;
      if (blockedReason) status = 'blocked';
      else if (proposalStatus === 'written') status = 'proposal-written';
      else if (proposalStatus === 'proposed') status = 'proposal-review';
      else if (proposal) status = 'proposal-needs-recovery';
      else if (assessment?.disposition === 'no-content-change') status = 'assessed-no-content-change';
      else if (assessment?.disposition === 'maintenance-required') status = 'maintenance-required';
      else if (staleAssessment) status = 'assessment-stale';
      outcomeItems.push({ itemKey: createHash('sha256').update(`${sourceKind}\n${sourceId}\n${sourceDigest}`, 'utf8').digest('hex'),
        sourceKind, sourceId, sourceDigest, projectName: source.projectName ?? handoff.snapshot?.card?.projectName ?? null,
        taskStatus: execution.status, status, blockedReason, assessmentDisposition: assessment?.disposition ?? null,
        proposalId: proposal?.id ?? null, archiveEmployeeId: assessment?.archiveEmployeeId ?? null,
        assignmentId: assessment?.assignmentId ?? null, updatedAt: assessment?.assessedAt ?? execution.completedAt ?? handoff.createdAt ?? null });
      }
    }
    const scopedItems = projectName === null ? [...checkpointItems, ...outcomeItems]
      : [...checkpointItems, ...outcomeItems].filter((item) => item.projectName === projectName);
    return { ready: true, items: scopedItems.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))).slice(0, limit) };
  }

  async function assessMaintenanceOutcomeAsArchive(input) {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['sourceKind','sourceId','sourceDigest','disposition','note','evidenceRefs'].includes(key))
      || !['handoff','goal_workflow','handoff_runtime'].includes(input.sourceKind) || !validId(input.sourceId)
      || !/^[a-f0-9]{64}$/.test(input.sourceDigest ?? '') || !['no-content-change','maintenance-required'].includes(input.disposition)
      || typeof input.note !== 'string' || !input.note.trim() || !validText(input.note, 2000)
      || (input.evidenceRefs !== undefined && (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length > 30 || input.evidenceRefs.some((item) => !validText(item, 500) || !item.trim())))) {
      fail('context-governance-outcome-assessment-invalid');
    }
    if (typeof resolveArchiveAssignment !== 'function' || typeof resolveAgentContext !== 'function') fail('context-governance-archive-assignment-unavailable');
    const target = store.getHandoff(input.sourceId);
    if (!target) fail('handoff-not-found');
    let source;
    if (input.sourceKind === 'handoff' || input.sourceKind === 'goal_workflow') {
      source = input.sourceKind === 'goal_workflow'
        ? archiveMaintenance?.getAcceptedGoalWorkflowSource?.(input.sourceId)
        : archiveMaintenance?.getAcceptedMaintenanceSource?.(input.sourceId);
      if (!source || source.kind !== input.sourceKind || source.digest !== input.sourceDigest) fail('context-governance-outcome-source-not-currently-accepted');
    } else {
      const execution = target.execution ?? {};
      if (!['failed', 'interrupted'].includes(execution.status)) fail('context-governance-outcome-source-not-current');
      const digest = createHash('sha256').update(JSON.stringify({ id: target.id, status: execution.status, sessionId: execution.sessionId ?? null,
        requestId: execution.requestId ?? null, error: execution.error ?? null, diagnostic: execution.diagnostic ?? null, result: execution.result ?? null }), 'utf8').digest('hex');
      if (digest !== input.sourceDigest) fail('context-governance-outcome-source-not-current');
      source = { kind: input.sourceKind, id: target.id, digest, projectName: target.snapshot?.card?.projectName ?? null };
    }
    const context = resolveAgentContext({ action: 'context-governance-archive-assess', handoff: target, source });
    if (!context || context.actorId !== DEFAULT_ARCHIVE_AGENT_ID || !validId(context.handoffId) || context.taskId !== context.handoffId || !validId(context.sessionId)) fail('context-governance-archive-identity-invalid');
    const archiveTask = store.getHandoff(context.handoffId);
    const archiveAgent = store.listAgents?.().find((item) => item.id === DEFAULT_ARCHIVE_AGENT_ID && item.status === 'enabled');
    const sessionRows = store.getAgentSessionState?.({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: context.taskId });
    const currentSessions = (Array.isArray(sessionRows) ? sessionRows : sessionRows ? [sessionRows] : []).filter((item) => item.isCurrent === true && item.sessionId === context.sessionId);
    const session = currentSessions.length === 1 ? currentSessions[0] : null;
    if (!archiveAgent || !archiveTask || archiveTask.agentId !== DEFAULT_ARCHIVE_AGENT_ID || archiveTask.execution?.status !== 'running'
      || !session || session.employeeId !== DEFAULT_ARCHIVE_AGENT_ID || session.taskId !== context.taskId || session.handoffId !== context.handoffId
      || !Number.isInteger(session.bindingVersion)) fail('context-governance-archive-session-binding-invalid');
    const assignment = resolveArchiveAssignment({ archiveTaskId: context.taskId, targetHandoffId: target.id, actorId: DEFAULT_ARCHIVE_AGENT_ID });
    if (!assignment || !validId(assignment.assignmentId) || assignment.targetTaskId !== target.id
      || assignment.projectName !== (target.snapshot?.card?.projectName ?? null) || assignment.queueStatus !== 'acknowledged') fail('context-governance-archive-assignment-invalid');
    const evidence = { note: input.note, evidenceRefs: input.evidenceRefs ?? [] };
    store.db.prepare(`INSERT INTO workbench_context_archive_outcome_assessments
      (source_kind,source_id,source_digest,disposition,archive_employee_id,archive_handoff_id,assignment_id,evidence_json,assessed_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source_kind,source_id,source_digest) DO UPDATE SET disposition=excluded.disposition,
      archive_employee_id=excluded.archive_employee_id,archive_handoff_id=excluded.archive_handoff_id,assignment_id=excluded.assignment_id,
      evidence_json=excluded.evidence_json,assessed_at=excluded.assessed_at`)
      .run(input.sourceKind, input.sourceId, input.sourceDigest, input.disposition, DEFAULT_ARCHIVE_AGENT_ID, context.handoffId,
        assignment.assignmentId, JSON.stringify(evidence), new Date().toISOString());
    return { sourceKind: input.sourceKind, sourceId: input.sourceId, sourceDigest: input.sourceDigest,
      disposition: input.disposition, archiveEmployeeId: DEFAULT_ARCHIVE_AGENT_ID, archiveHandoffId: context.handoffId,
      assignmentId: assignment.assignmentId, evidence };
  }

  function readAssignedMaintenanceSource(input) {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['sourceKind','sourceId','sourceDigest','checkpointVersion'].includes(key))
      || !['checkpoint','handoff','goal_workflow','handoff_runtime'].includes(input.sourceKind) || !validId(input.sourceId)
      || !/^[a-f0-9]{64}$/.test(input.sourceDigest ?? '')
      || (input.sourceKind === 'checkpoint' ? !Number.isSafeInteger(input.checkpointVersion) || input.checkpointVersion < 1 : input.checkpointVersion !== undefined)) {
      fail('context-governance-maintenance-source-input-invalid');
    }
    if (typeof resolveArchiveAssignment !== 'function' || typeof resolveAgentContext !== 'function') fail('context-governance-archive-assignment-unavailable');
    const target = store.getHandoff(input.sourceId);
    if (!target || !target.snapshot?.card?.projectName) fail('context-governance-maintenance-source-not-found');
    const bind = () => {
      const context = resolveAgentContext({ action: 'context-governance-archive-source-read', handoff: target });
      if (!context || context.actorId !== DEFAULT_ARCHIVE_AGENT_ID || context.taskId !== context.handoffId
        || !validId(context.handoffId) || !validId(context.sessionId)) fail('context-governance-archive-identity-invalid');
      const archiveTask = store.getHandoff(context.handoffId);
      const archiveAgent = store.listAgents?.().find((item) => item.id === DEFAULT_ARCHIVE_AGENT_ID && item.status === 'enabled');
      const sessionRows = store.getAgentSessionState?.({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: context.taskId });
      const currentSessions = (Array.isArray(sessionRows) ? sessionRows : sessionRows ? [sessionRows] : []).filter((item) => item.isCurrent === true);
      if (!archiveTask || archiveTask.agentId !== DEFAULT_ARCHIVE_AGENT_ID || archiveTask.execution?.status !== 'running'
        || !archiveAgent || currentSessions.length !== 1 || currentSessions[0].employeeId !== DEFAULT_ARCHIVE_AGENT_ID
        || currentSessions[0].taskId !== context.taskId || currentSessions[0].handoffId !== context.handoffId
        || currentSessions[0].sessionId !== context.sessionId || !Number.isSafeInteger(currentSessions[0].bindingVersion)) fail('context-governance-archive-session-binding-invalid');
      const assignment = resolveArchiveAssignment({ archiveTaskId: context.taskId, targetHandoffId: target.id, actorId: context.actorId });
      if (!assignment || !validId(assignment.assignmentId) || assignment.targetTaskId !== target.id
        || assignment.projectName !== target.snapshot.card.projectName || assignment.queueStatus !== 'acknowledged') fail('context-governance-archive-assignment-invalid');
      return { context, archiveTaskId: archiveTask.id, archiveSessionId: context.sessionId, bindingVersion: currentSessions[0].bindingVersion,
        assignmentId: assignment.assignmentId };
    };
    const before = bind();
    let summary;
    let source;
    let checkpointVersion = null;
    if (input.sourceKind === 'checkpoint') {
      const checkpoint = get(input.sourceId);
      if (!checkpoint || checkpoint.version !== input.checkpointVersion) fail('context-governance-version-conflict');
      const checkpointSource = getCheckpointArchiveSource(input.sourceId, input.checkpointVersion);
      source = { kind: 'checkpoint', id: input.sourceId, digest: checkpointSource.summaryDigest, projectName: checkpointSource.projectName };
      checkpointVersion = checkpoint.version;
      summary = { stage: checkpoint.stage, progress: checkpoint.progress, blockers: checkpoint.blockers,
        nextStep: checkpoint.nextStep, evidenceRefs: checkpoint.evidenceRefs };
    } else if (input.sourceKind === 'handoff') {
      source = archiveMaintenance?.getAcceptedMaintenanceSource?.(input.sourceId);
      const acceptedReview = store.listReviewRequests?.().find((item) => item.handoffId === input.sourceId && item.status === 'accepted'
        && item.resultBinding !== 'stale' && item.resultDigest === source?.digest);
      if (!source || source.kind !== 'handoff' || source.digest !== input.sourceDigest || !acceptedReview) fail('context-governance-maintenance-source-not-currently-accepted');
      if (typeof acceptedReview.resultSummary !== 'string' || !acceptedReview.resultSummary.trim()) fail('context-governance-maintenance-source-summary-unavailable');
      summary = { resultSummary: acceptedReview.resultSummary.slice(0, 500) };
    } else if (input.sourceKind === 'goal_workflow') {
      source = archiveMaintenance?.getAcceptedGoalWorkflowSource?.(input.sourceId);
      if (!source || source.kind !== 'goal_workflow' || source.digest !== input.sourceDigest) fail('context-governance-maintenance-source-not-currently-accepted');
      const workflowSummary = archiveMaintenance.getAcceptedGoalWorkflowSummary?.(input.sourceId, input.sourceDigest);
      if (typeof workflowSummary !== 'string' || !workflowSummary.trim() || Buffer.byteLength(workflowSummary, 'utf8') > 16 * 1024) {
        fail('context-governance-maintenance-source-summary-unavailable');
      }
      summary = { resultSummary: workflowSummary };
    } else {
      const execution = target.execution ?? {};
      if (!['failed', 'interrupted'].includes(execution.status)) fail('context-governance-maintenance-source-not-current');
      source = { kind: 'handoff_runtime', id: target.id, digest: createHash('sha256').update(JSON.stringify({ id: target.id,
        status: execution.status, sessionId: execution.sessionId ?? null, requestId: execution.requestId ?? null,
        error: execution.error ?? null, diagnostic: execution.diagnostic ?? null, result: execution.result ?? null }), 'utf8').digest('hex'),
      projectName: target.snapshot?.card?.projectName ?? null };
      if (source.digest !== input.sourceDigest) fail('context-governance-maintenance-source-not-current');
      summary = { status: execution.status, error: typeof execution.error === 'string' ? execution.error.slice(0, 1000) : null,
        diagnosticSummary: typeof execution.diagnostic?.summary === 'string' ? execution.diagnostic.summary.slice(0, 1000) : null,
        partialResultSummary: typeof execution.result?.summary === 'string' ? execution.result.summary.slice(0, 500) : null };
    }
    if (source.kind !== input.sourceKind || source.id !== input.sourceId || source.digest !== input.sourceDigest) fail('context-governance-maintenance-source-not-current');
    if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > 16 * 1024) fail('context-governance-maintenance-source-summary-too-large');
    const after = bind();
    if (JSON.stringify(before) !== JSON.stringify(after)) fail('context-governance-maintenance-source-binding-changed');
    const current = input.sourceKind === 'checkpoint' ? (() => {
      const checkpointSource = getCheckpointArchiveSource(input.sourceId, checkpointVersion);
      return { kind: 'checkpoint', id: input.sourceId, digest: checkpointSource.summaryDigest };
    })()
      : input.sourceKind === 'handoff' ? archiveMaintenance.getAcceptedMaintenanceSource(input.sourceId)
        : input.sourceKind === 'goal_workflow' ? archiveMaintenance.getAcceptedGoalWorkflowSource(input.sourceId)
          : (() => {
            const execution = store.getHandoff(input.sourceId)?.execution ?? {};
            return { kind: 'handoff_runtime', id: input.sourceId, digest: createHash('sha256').update(JSON.stringify({ id: input.sourceId,
              status: execution.status, sessionId: execution.sessionId ?? null, requestId: execution.requestId ?? null,
              error: execution.error ?? null, diagnostic: execution.diagnostic ?? null, result: execution.result ?? null }), 'utf8').digest('hex') };
          })();
    if (!current || current.kind !== input.sourceKind || current.id !== input.sourceId || current.digest !== input.sourceDigest) fail('context-governance-maintenance-source-changed');
    return { sourceKind: source.kind, sourceId: source.id, sourceDigest: source.digest, projectName: source.projectName ?? target.snapshot.card.projectName,
      taskStatus: target.execution?.status ?? null, ...(checkpointVersion === null ? {} : { checkpointVersion }), assignmentId: before.assignmentId, summary };
  }

  async function assessSessionGovernanceEventAsArchive(input) {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['eventId','targetHandoffId','expectedVersion','sourceDigest','disposition','note','evidenceRefs'].includes(key))
      || !validId(input.eventId) || !validId(input.targetHandoffId)) fail('context-governance-event-assessment-invalid');
    if (typeof store.getAgentSessionGovernanceEvent !== 'function' || typeof store.acknowledgeSessionGovernanceEvent !== 'function') fail('context-governance-event-store-unavailable');
    const event = store.getAgentSessionGovernanceEvent(input.eventId);
    if (!event || event.handoffId !== input.targetHandoffId || event.taskId !== input.targetHandoffId) fail('context-governance-event-not-required');
    if (event.status !== 'required') fail('context-governance-event-not-required');
    const checkpoint = get(input.targetHandoffId);
    if (!checkpoint || checkpoint.version <= event.checkpointVersion || checkpoint.version !== input.expectedVersion) fail('context-governance-post-event-checkpoint-required');
    if (!validId(event.evidenceRef) || !Array.isArray(input.evidenceRefs) || !input.evidenceRefs.includes(event.evidenceRef)) fail('context-governance-event-evidence-required');
    if (event.employeeId !== store.getHandoff(input.targetHandoffId)?.agentId) fail('context-governance-event-employee-mismatch');
    const { eventId, ...assessmentInput } = input;
    const assessment = await assessQueuedTaskAsArchive({ ...assessmentInput, evidenceRefs: [...new Set(input.evidenceRefs)] });
    const assignment = assessment.archiveAssessment;
    const historyPages = store.db.prepare(`SELECT before_seq AS beforeSeq,next_before_seq AS nextBeforeSeq,has_more AS hasMore,turn_start_included AS turnStartIncluded,page_digest AS pageDigest,grant_id AS grantId
      FROM workbench_context_governance_history_pages WHERE event_id=? AND archive_handoff_id=? AND assignment_id=? ORDER BY before_seq DESC`).all(event.eventId, assignment.archiveHandoffId, assignment.assignmentId);
    const historyRefs = historyPages.map((page) => `session-history:${event.eventId}:${page.pageDigest}`);
    if (!historyPages.length || historyRefs.some((ref) => !input.evidenceRefs.includes(ref))) fail('context-governance-history-page-evidence-required');
    if (new Set(historyPages.map((page) => page.grantId)).size !== 1) fail('context-governance-history-grant-changed');
    if (input.disposition === 'no-content-change' && (historyPages.at(-1).hasMore !== 0 || historyPages.at(-1).turnStartIncluded !== 1
      || historyPages[0].beforeSeq !== event.eventSeq + 1
      || historyPages.slice(1).some((page, index) => page.beforeSeq !== historyPages[index].nextBeforeSeq))) fail('context-governance-history-recovery-incomplete');
    const assessmentId = `event-assess:${createHash('sha256').update(`${input.eventId}\n${input.expectedVersion}\n${input.sourceDigest}`, 'utf8').digest('hex')}`;
    const evidenceJson = JSON.stringify({ note: input.note, evidenceRefs: [...new Set(input.evidenceRefs)] });
    const stored = store.db.prepare(`INSERT INTO workbench_context_governance_event_assessments
      (event_id,handoff_id,checkpoint_version,source_digest,event_assessment_id,disposition,archive_employee_id,archive_handoff_id,assignment_id,evidence_json,assessed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO UPDATE SET source_digest=excluded.source_digest,event_assessment_id=excluded.event_assessment_id,
      disposition=excluded.disposition,archive_employee_id=excluded.archive_employee_id,archive_handoff_id=excluded.archive_handoff_id,
      assignment_id=excluded.assignment_id,evidence_json=excluded.evidence_json,assessed_at=excluded.assessed_at
      WHERE workbench_context_governance_event_assessments.handoff_id=excluded.handoff_id
        AND workbench_context_governance_event_assessments.checkpoint_version=excluded.checkpoint_version`).run(event.eventId, input.targetHandoffId, input.expectedVersion,
      input.sourceDigest, assessmentId, input.disposition, DEFAULT_ARCHIVE_AGENT_ID, assignment.archiveHandoffId, assignment.assignmentId, evidenceJson, new Date().toISOString());
    if (Number(stored.changes) !== 1) fail('context-governance-event-assessment-conflict');
    const acknowledged = store.acknowledgeSessionGovernanceEvent({ eventId: event.eventId, expectedStatus: 'required', assessmentId });
    if (!acknowledged || acknowledged.status !== 'resolved') fail('context-governance-event-acknowledgement-uncertain');
    return { event: acknowledged, assessment };
  }

  async function readSessionGovernanceHistoryPage(input) {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !['eventId','cursor','limit'].includes(key))
      || !validId(input.eventId) || (input.cursor !== undefined && !/^[1-9]\d{0,8}$/.test(input.cursor))
      || (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 20))) fail('context-governance-history-page-input-invalid');
    if (typeof readSessionHistoryPage !== 'function' || typeof authorizeSessionHistoryRead !== 'function') return { status: 'blocked', blockedReason: 'session-history-reader-or-grant-unavailable' };
    if (typeof store.getAgentSessionGovernanceEvent !== 'function') fail('context-governance-event-store-unavailable');
    const event = store.getAgentSessionGovernanceEvent(input.eventId);
    if (!event || event.status !== 'required') fail('context-governance-event-not-required');
    const target = store.getHandoff(event.handoffId);
    if (!target || target.agentId !== event.employeeId || event.taskId !== event.handoffId) fail('context-governance-event-binding-invalid');
    const context = resolveAgentContext?.({ action: 'context-governance-history-read', handoff: target });
    if (!context || context.actorId !== DEFAULT_ARCHIVE_AGENT_ID || !validId(context.handoffId)
      || context.taskId !== context.handoffId || !validId(context.sessionId)) fail('context-governance-archive-identity-invalid');
    const archiveTask = store.getHandoff(context.handoffId);
    const archiveSessions = store.getAgentSessionState?.({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: context.taskId }) ?? [];
    const currentArchiveSessions = (Array.isArray(archiveSessions) ? archiveSessions : [archiveSessions])
      .filter((item) => item?.isCurrent === true && item.sessionId === context.sessionId);
    if (!archiveTask || archiveTask.agentId !== DEFAULT_ARCHIVE_AGENT_ID || archiveTask.execution?.status !== 'running'
      || currentArchiveSessions.length !== 1 || !Number.isInteger(currentArchiveSessions[0].bindingVersion)) fail('context-governance-archive-session-binding-invalid');
    const targetSessions = store.getAgentSessionState?.({ employeeId: event.employeeId, taskId: event.taskId }) ?? [];
    if (!(Array.isArray(targetSessions) ? targetSessions : [targetSessions]).some((item) => item?.sessionId === event.sessionId
      && item.employeeId === event.employeeId && item.taskId === event.taskId && item.handoffId === event.handoffId)) fail('context-governance-event-session-binding-invalid');
    const assignment = resolveArchiveAssignment?.({ archiveTaskId: context.taskId, targetHandoffId: event.handoffId, actorId: context.actorId });
    if (!assignment || assignment.queueStatus !== 'acknowledged' || assignment.targetTaskId !== event.handoffId
      || assignment.projectName !== (target.snapshot?.card?.projectName ?? null)) fail('context-governance-archive-assignment-invalid');
    const grant = await authorizeSessionHistoryRead({ archiveEmployeeId: context.actorId, archiveTaskId: context.taskId,
      eventId: event.eventId, targetEmployeeId: event.employeeId, targetTaskId: event.taskId, sessionId: event.sessionId, assignmentId: assignment.assignmentId });
    if (!grant?.authorized || !validId(grant.grantId)) return { status: 'blocked', blockedReason: 'session-history-content-not-authorized' };
    if (!Number.isInteger(event.eventSeq) || event.eventSeq < 1) fail('context-governance-history-sequence-invalid');
    const beforeSeq = input.cursor === undefined ? event.eventSeq + 1 : Number(input.cursor);
    if (beforeSeq < 1 || beforeSeq > event.eventSeq + 1) fail('context-governance-history-cursor-invalid');
    if (input.cursor !== undefined) {
      const previousPage = store.db.prepare(`SELECT grant_id AS grantId FROM workbench_context_governance_history_pages
        WHERE event_id=? AND archive_handoff_id=? AND assignment_id=? AND next_before_seq=? AND has_more=1`).get(event.eventId, context.handoffId, assignment.assignmentId, beforeSeq);
      if (!previousPage || previousPage.grantId !== grant.grantId) fail('context-governance-history-cursor-unissued');
    }
    const page = await readSessionHistoryPage({ eventId: event.eventId, beforeSeq, limit: input.limit ?? 20 });
    if (!page || page.eventId !== event.eventId || page.handoffId !== event.handoffId || page.sessionId !== event.sessionId
      || page.requestId !== event.requestId || page.grantId !== grant.grantId || page.throughSeq !== event.eventSeq
      || typeof page.turnStartIncluded !== 'boolean' || !Array.isArray(page.records)
      || page.records.length > (input.limit ?? 20)) fail('context-governance-history-page-invalid');
    const entries = page.records.map((record) => record?.event ?? record);
    if (entries.some((entry) => !Number.isInteger(entry?.seq) || entry.seq < 1 || entry.seq >= beforeSeq || entry.seq > event.eventSeq)) fail('context-governance-history-sequence-invalid');
    const seqs = entries.map((entry) => entry.seq);
    if (new Set(seqs).size !== seqs.length || (page.hasMore === true && (!seqs.length || Math.min(...seqs) >= beforeSeq))) fail('context-governance-history-cursor-invalid');
    const serialized = JSON.stringify(entries);
    if (Buffer.byteLength(serialized, 'utf8') > 256 * 1024) fail('context-governance-history-page-too-large');
    const pageDigest = createHash('sha256').update(serialized, 'utf8').digest('hex');
    const nextBeforeSeq = page.hasMore === true ? page.nextBeforeSeq : null;
    if (page.hasMore === true && (!Number.isInteger(nextBeforeSeq) || nextBeforeSeq !== Math.min(...seqs) || nextBeforeSeq >= beforeSeq)) fail('context-governance-history-cursor-invalid');
    if (page.hasMore !== true && page.nextBeforeSeq !== null) fail('context-governance-history-cursor-invalid');
    const prior = store.db.prepare('SELECT page_digest AS pageDigest,grant_id AS grantId FROM workbench_context_governance_history_pages WHERE event_id=? AND archive_handoff_id=? AND assignment_id=? AND before_seq=?')
      .get(event.eventId, context.handoffId, assignment.assignmentId, beforeSeq);
    if (prior && (prior.pageDigest !== pageDigest || prior.grantId !== grant.grantId)) fail('context-governance-history-page-changed');
    store.db.prepare(`INSERT OR IGNORE INTO workbench_context_governance_history_pages
      (event_id,archive_handoff_id,assignment_id,grant_id,before_seq,through_seq,next_before_seq,has_more,turn_start_included,page_digest,record_count,read_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(event.eventId, context.handoffId, assignment.assignmentId, grant.grantId, beforeSeq, event.eventSeq,
      nextBeforeSeq, page.hasMore === true ? 1 : 0, page.turnStartIncluded === true ? 1 : 0, pageDigest, entries.length, new Date().toISOString());
    return { status: 'read', eventId: event.eventId, sessionId: event.sessionId, throughSeq: event.eventSeq, records: entries,
      hasMore: page.hasMore === true, cursor: nextBeforeSeq === null ? null : String(nextBeforeSeq), evidenceRef: `session-history:${event.eventId}:${pageDigest}`, grantId: grant.grantId };
  }

  return Object.freeze({
    get,
    recordRuntimeStatus,
    saveCheckpoint: (input) => saveCheckpoint(input, { kind: 'owner', actorId: null, sessionId: null }),
    saveCheckpointAsAgent(input) {
      const { context } = actorFor(input?.handoffId, 'context-governance-checkpoint');
      return saveCheckpoint(input, { kind: 'agent', actorId: context.actorId, sessionId: context.sessionId, context });
    },
    prepareRotation,
    prepareRotationAsAgent(handoffId, expectedVersion) {
      actorFor(handoffId, 'context-governance-rotation');
      return prepareRotation(handoffId, expectedVersion);
    },
    getCheckpointArchiveSource,
    attachArchiveProposal,
    assessQueuedTaskAsArchive,
    assessMaintenanceOutcomeAsArchive,
    readAssignedMaintenanceSource,
    scanRequiredMaintenanceQueue,
    scanSessionGovernanceQueue,
    assessSessionGovernanceEventAsArchive,
    readSessionGovernanceHistoryPage,
    readResumePacket,
    rebindParkedResumePacket,
    verifyResumePacketForTransition,
  });
}
