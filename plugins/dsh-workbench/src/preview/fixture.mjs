import { ACTIVE_PROJECT_NAME, DEFAULT_AGENTS, DEFAULT_CARDS, DEFAULT_CEO_AGENT_ID, DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../shared/default-organization.mjs';
import { normalizeCardLink } from '../shared/contracts.mjs';
import { normalizeTopicCandidateKey, prepareTopicExploration, publicTopicSourcesMatch } from '../shared/topic-exploration.mjs';
import { executionPermissionScopeSignature, isUnstartedHandoffExecution, prepareExecutionPermissionScope } from '../shared/execution-permissions.mjs';
import { createBlockedModelTrial, modelTrialSignature, prepareModelTrial } from '../shared/model-trial.mjs';
import { SyntheticReadBroker } from '../shared/synthetic-read-grant.mjs';
import { SyntheticOfflineTrialService } from '../host/synthetic-offline-trial.mjs';
import { digestReviewResultInBrowser } from '../shared/review-result-binding.mjs';
import { normalizeLongTermModelContractDraft, longTermModelContractContentDigest, LONG_TERM_MODEL_CONTRACT_DIGEST_VERSION } from '../shared/long-term-model-contract.mjs';
import { mergeProjectProgress } from '../shared/project-progress.mjs';
import {
  SYNTHETIC_ARCHIVE_BASELINE,
  SYNTHETIC_ARCHIVE_BASELINE_SHA256,
  SYNTHETIC_ARCHIVE_FILE,
  SYNTHETIC_ARCHIVE_PROPOSAL,
  SYNTHETIC_ARCHIVE_PROPOSAL_SHA256,
  syntheticArchiveDiff,
} from '../shared/synthetic-archive-drill.mjs';

export function createFixtureAdapter({ firstRun = false } = {}) {
  const syntheticReadBroker = new SyntheticReadBroker();
  const withClientReadDeadline = (metadata) => {
    const grant = metadata?.grant;
    if (!grant || !Number.isFinite(grant.remainingMs) || grant.remainingMs < 0) return metadata;
    return { ...metadata, grant: { ...grant, clientMonotonicDeadline: performance.now() + grant.remainingMs } };
  };
  const syntheticOfflineTrial = new SyntheticOfflineTrialService();
  const now = new Date('2026-11-03T11:00:00.000Z').toISOString();
  let workspace = {
    cards: [{
      id: 'fixture-card-1', title: '抖音账号内容增长', projectName: '内容运营试验', responsibleAgentId: 'fixture-agent-1',
      description: '观察账号自然播放量。记录值按平台展示口径手动填写。', createdAt: now, updatedAt: now,
      metrics: [{ id: 'fixture-metric-1', cardId: 'fixture-card-1', name: '今日增加播放量', value: null, unit: '次', period: '2026-11-03', source: 'manual', sourceLabel: '待人工核对', updatedAt: now }],
    }, {
      id: 'fixture-card-2', title: '内容互动复盘', projectName: '内容运营试验', responsibleAgentId: 'fixture-agent-1',
      description: '汇总已人工核对的互动记录。', createdAt: now, updatedAt: now,
      metrics: [{ id: 'fixture-metric-2', cardId: 'fixture-card-2', name: '本期新增互动', value: 0, unit: '次', period: '2026-11-03', source: 'manual', sourceLabel: '合成预览示例', updatedAt: now }],
    }, {
      id: 'fixture-card-3', title: '资料归档核对', projectName: '内容运营试验', responsibleAgentId: 'fixture-agent-2',
      description: '核对项目资料是否齐全。', createdAt: now, updatedAt: now, metrics: [],
    }, {
      id: 'fixture-card-4', title: '开源发布核对', projectName: '开源发布准备', responsibleAgentId: null,
      description: '合成预览用的第二项目示例。', createdAt: now, updatedAt: now, metrics: [],
    }, ...DEFAULT_CARDS.map((card) => ({ ...card, createdAt: now, updatedAt: now, metrics: [] }))]
      .map((card) => ({ projectName: null, groupName: null, responsibleAgentId: null, description: '', ...card })),
    agents: [
      { id: 'fixture-agent-1', name: '内容观察员', description: '记录与核对内容指标', projectName: '内容运营试验', managerId: DEFAULT_CEO_AGENT_ID, status: 'enabled' },
      { id: 'fixture-agent-2', name: '资料整理员', description: '核对资料完整性', projectName: '内容运营试验', managerId: DEFAULT_CEO_AGENT_ID, status: 'enabled' },
      ...DEFAULT_AGENTS.map((agent) => ({ ...agent, managerId: agent.id === DEFAULT_CEO_AGENT_ID ? null : agent.managerId ?? DEFAULT_CEO_AGENT_ID, projectName: null, status: 'enabled' })),
    ],
    handoffs: [],
    unassignedTargets: [],
    reviewRequests: [],
    executionPermissionRequests: [],
    publicTopicSearchAvailable: false,
    topicCandidates: [],
    modelTrialPreparations: [],
    modelTrialAttempts: [],
    modelTrialRunAvailable: false,
    modelTrialReconcileAvailable: false,
    syntheticArchiveDrill: null,
    syntheticRead: null,
    syntheticOfflineTrial: null,
    longTermServiceContractDraft: null,
    cardLinks: [{ cardId: 'fixture-card-1', relatedCardId: 'fixture-card-2' }],
    projectProgress: [
      { projectName: '内容运营试验', checkDate: '2026-11-05', lastProgressDate: '2026-11-03', lastProgressNote: '已核对本周内容互动', businessStatus: 'normal', statusReason: '', updatedAt: now },
      { projectName: '开源发布准备', checkDate: null, lastProgressDate: '2026-11-02', lastProgressNote: '发布说明已整理', businessStatus: 'waiting_input', statusReason: '等待审核意见', updatedAt: now },
      { projectName: ACTIVE_PROJECT_NAME, checkDate: null, lastProgressDate: null, lastProgressNote: '', businessStatus: 'normal', statusReason: '', updatedAt: now },
    ],
  };
  const snapshot = (goal) => ({ version: 1, capturedAt: now, goal, card: structuredClone(workspace.cards[0]), agent: structuredClone(workspace.agents[0]) });
  workspace.handoffs = [
    {
      id: 'fixture-handoff-completed', requestId: 'fixture-request-completed', goal: '核对本期播放量并回写指标', cardId: 'fixture-card-1', agentId: 'fixture-agent-1',
      snapshot: snapshot('核对本期播放量并回写指标'), status: 'completed', createdAt: now,
      execution: { status: 'completed', sessionId: 'fixture-session-completed', completedAt: now, error: null, result: { version: 1, summary: '合成记录：本期增加 1,280 次播放。', metrics: [{ id: 'fixture-metric-1', value: 1280, period: '2026-11-03' }] } },
    },
    {
      id: 'fixture-handoff-completed-user-review', requestId: 'fixture-request-completed-user-review', goal: '复核内容互动记录', cardId: 'fixture-card-1', agentId: 'fixture-agent-1',
      snapshot: snapshot('复核内容互动记录'), status: 'completed', createdAt: new Date(Date.parse(now) - 30_000).toISOString(),
      execution: { status: 'completed', sessionId: 'fixture-session-user-review', completedAt: now, error: null, result: { version: 1, summary: '合成记录：发布说明清单已整理，等待用户验收。', metrics: [] } },
    },
    {
      id: 'fixture-handoff-failed', requestId: 'fixture-request-failed', goal: '检查播放量变化', cardId: 'fixture-card-1', agentId: 'fixture-agent-1',
      snapshot: snapshot('检查播放量变化'), status: 'failed', createdAt: new Date(Date.parse(now) - 60_000).toISOString(),
      execution: { status: 'failed', error: '模型请求频率超限，本次任务未完成。', diagnostic: { reasonKind: 'error', code: 'RATE_LIMIT', retry: 0, maxRetries: 5 }, result: null },
    },
    {
      id: 'fixture-handoff-queued', requestId: 'fixture-request-queued', goal: '等待队列执行', cardId: 'fixture-card-1', agentId: 'fixture-agent-1',
      snapshot: snapshot('等待队列执行'), status: 'pending_execution_adapter', createdAt: new Date(Date.parse(now) - 90_000).toISOString(),
      execution: { status: 'queued', error: null, queue: { state: 'queued', seq: 1, requestedAt: new Date(Date.parse(now) - 90_000).toISOString(), pauseReason: null }, result: null },
    },
    {
      id: 'fixture-handoff-queued-paused', requestId: 'fixture-request-queued-paused', goal: '继续已批准的队列任务', cardId: 'fixture-card-1', agentId: 'fixture-agent-1',
      snapshot: snapshot('继续已批准的队列任务'), status: 'pending_execution_adapter', createdAt: new Date(Date.parse(now) - 120_000).toISOString(),
      execution: { status: 'queued_paused', error: 'RATE_LIMIT 后暂停了剩余已批准任务；等待用户确认继续。', queue: { state: 'queued_paused', seq: 2, requestedAt: new Date(Date.parse(now) - 120_000).toISOString(), pauseReason: 'RATE_LIMIT' }, result: null },
    },
    {
      id: 'fixture-handoff-cancelled', requestId: 'fixture-request-cancelled', goal: '已撤回的预览任务', cardId: 'fixture-card-1', agentId: 'fixture-agent-1',
      snapshot: snapshot('已撤回的预览任务'), status: 'pending_execution_adapter', createdAt: new Date(Date.parse(now) - 180_000).toISOString(),
      execution: { status: 'cancelled', error: null, queue: { state: 'cancelled', seq: 3, requestedAt: new Date(Date.parse(now) - 180_000).toISOString(), pauseReason: null }, result: null },
    },
    {
      id: 'fixture-handoff-running', requestId: 'fixture-request-running', goal: '等待复核本期播放量', cardId: 'fixture-card-1', agentId: 'fixture-agent-1',
      snapshot: snapshot('等待复核本期播放量'), status: 'running', createdAt: new Date(Date.parse(now) - 240_000).toISOString(),
      execution: { status: 'running', startedAt: new Date(Date.parse(now) - 210_000).toISOString(), error: null, result: null },
    },
  ];
  if (firstRun) {
    workspace = { ...workspace, cards: [], handoffs: [], cardLinks: [], projectProgress: [],
      agents: workspace.agents.filter(agent => agent.id === DEFAULT_PROJECT_MANAGER_AGENT_ID)
        .map(agent => ({ ...agent, managerId: null })) };
  }
  const metricHistory = new Map();
  const deletedCardIds = new Set();
  const requests = new Map();
  const unassignedRequests = new Map();
  let queueSequence = 3;
  let syntheticArchiveDigest = null;
  return {
    async getWorkspace() {
      return { ...structuredClone(workspace), longTermServiceContractDraftConcurrencyAvailable: typeof globalThis.crypto?.subtle?.digest === 'function', unassignedTargets: structuredClone(workspace.unassignedTargets ?? []), syntheticRead: withClientReadDeadline(syntheticReadBroker.getMetadata()), syntheticOfflineTrial: syntheticOfflineTrial.getCurrent() };
    },
    async saveUnassignedTarget(input) {
      if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'requestId') || !Object.hasOwn(input, 'goal')) throw new Error('invalid-unassigned-target-request');
      const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId) || !goal || goal.length > 500) throw new Error('invalid-unassigned-target-request');
      const signature = JSON.stringify([goal]);
      const prior = unassignedRequests.get(input.requestId);
      if (prior) {
        if (prior.signature !== signature) throw new Error('request-id-conflict');
        return structuredClone(prior.target);
      }
      const target = { id: `fixture-unassigned-${workspace.unassignedTargets.length + 1}`, requestId: input.requestId, goal, status: 'pending_attribution', cardId: null, createdAt: new Date().toISOString() };
      unassignedRequests.set(input.requestId, { signature, target });
      workspace.unassignedTargets.unshift(target);
      return structuredClone(target);
    },
    async updateUnassignedTargetCard(input) {
      if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).length !== 3 || !Object.hasOwn(input, 'targetId') || !Object.hasOwn(input, 'cardId') || !Object.hasOwn(input, 'expectedCardId')) throw new Error('invalid-unassigned-target-update');
      if (typeof input.targetId !== 'string' || input.targetId.length < 1 || input.targetId.length > 80
        || (input.cardId !== null && (typeof input.cardId !== 'string' || input.cardId.length < 1 || input.cardId.length > 80))
        || (input.expectedCardId !== null && (typeof input.expectedCardId !== 'string' || input.expectedCardId.length < 1 || input.expectedCardId.length > 80))) throw new Error('invalid-unassigned-target-update');
      const target = workspace.unassignedTargets.find((item) => item.id === input.targetId);
      if (!target) throw new Error('unassigned-target-not-found');
      if ((target.cardId ?? null) === input.cardId) return structuredClone(target);
      if ((target.cardId ?? null) !== input.expectedCardId) throw new Error('unassigned-target-version-conflict');
      if (input.cardId !== null && !workspace.cards.some((card) => card.id === input.cardId)) throw new Error('card-not-found');
      target.cardId = input.cardId;
      target.status = target.cardId ? 'associated' : 'pending_attribution';
      return structuredClone(target);
    },
    async saveLongTermModelContractDraft(input) {
      const parsed = normalizeLongTermModelContractDraft(input);
      let contentDigest;
      try { contentDigest = await longTermModelContractContentDigest(parsed); } catch {}
      const current = workspace.longTermServiceContractDraft;
      if (current && (contentDigest ? current.contentDigest === contentDigest : ['supplierName', 'providerId', 'chargePolicy', 'retentionPolicy'].every((field) => current[field] === parsed[field]))) return structuredClone(current);
      if (Object.hasOwn(parsed, 'expectedContentDigest')
        && (!current ? parsed.expectedContentDigest !== null : !current.contentDigest || current.contentDigest !== parsed.expectedContentDigest)) {
        throw new Error('long-term-model-contract-version-conflict');
      }
      const saved = {
        id: 'fixture-long-term-model-contract',
        supplierName: parsed.supplierName,
        providerId: parsed.providerId,
        chargePolicy: parsed.chargePolicy,
        retentionPolicy: parsed.retentionPolicy,
        contentScope: 'synthetic_only',
        credentialPolicy: 'local_user_configuration',
        verificationStatus: 'pending_verification',
        approvalStatus: 'pending_approval',
        updatedAt: new Date().toISOString(),
      };
      if (contentDigest) {
        saved.contentDigestVersion = LONG_TERM_MODEL_CONTRACT_DIGEST_VERSION;
        saved.contentDigest = contentDigest;
      }
      workspace.longTermServiceContractDraft = saved;
      return structuredClone(saved);
    },
    async exploreTopic(input) {
      const { topic, topicKey, mode, entries } = prepareTopicExploration(input);
      const createdAt = new Date().toISOString();
      let createdCount = 0;
      let sourceAddedCount = 0;
      let duplicateCount = 0;
      const outcomes = [];
      const savedIds = new Set();
      for (const entry of entries) {
        const titleKey = normalizeTopicCandidateKey(entry.title);
        const candidate = workspace.topicCandidates.find((item) => normalizeTopicCandidateKey(item.topic) === topicKey && normalizeTopicCandidateKey(item.title) === titleKey);
        const source = { ...entry.source, registeredAt: createdAt };
        if (!candidate) {
          const record = { id: crypto.randomUUID(), topic, title: entry.title, status: 'pending_evaluation', sources: [source], createdAt, updatedAt: createdAt };
          workspace.topicCandidates.unshift(record);
          createdCount++;
          sourceAddedCount++;
          savedIds.add(record.id);
          outcomes.push({ candidateId: record.id, title: record.title, result: 'created' });
          continue;
        }
        savedIds.add(candidate.id);
        if (candidate.sources.some((item) => publicTopicSourcesMatch(item, source))) {
          duplicateCount++;
          outcomes.push({ candidateId: candidate.id, title: candidate.title, result: 'duplicate', reason: 'same_source_already_registered' });
        } else {
          candidate.sources.push(source);
          candidate.updatedAt = createdAt;
          sourceAddedCount++;
          outcomes.push({ candidateId: candidate.id, title: candidate.title, result: 'source_added' });
        }
      }
      return {
        topic, mode,
        candidates: workspace.topicCandidates.filter((item) => savedIds.has(item.id)).map((item) => structuredClone(item)),
        outcomes, createdCount, sourceAddedCount, duplicateCount,
      };
    },
    async prepareModelTrial(input) {
      const params = prepareModelTrial(input);
      const signature = modelTrialSignature(params);
      const existing = workspace.modelTrialPreparations.find((item) => modelTrialSignature({
        providerId: item.providerId, modelId: item.modelId, currency: item.currency,
        amountCeiling: item.amountCeiling, billingBasis: item.billingBasis,
      }) === signature);
      if (existing) return structuredClone(existing);
      const record = createBlockedModelTrial(params, { id: crypto.randomUUID(), createdAt: new Date().toISOString() });
      workspace.modelTrialPreparations.unshift(record);
      return structuredClone(record);
    },
    async runSyntheticOfflineTrial(input) { return syntheticOfflineTrial.run(input); },
    async startSyntheticArchiveDrill() {
      if (workspace.syntheticArchiveDrill && ['written', 'write_readback_failed', 'rollback_readback_failed'].includes(workspace.syntheticArchiveDrill.status)) {
        throw new Error('archive-drill-must-rollback-before-restart');
      }
      syntheticArchiveDigest = SYNTHETIC_ARCHIVE_BASELINE_SHA256;
      workspace.syntheticArchiveDrill = {
        id: crypto.randomUUID(), sampleFile: SYNTHETIC_ARCHIVE_FILE, status: 'proposed',
        baselineText: SYNTHETIC_ARCHIVE_BASELINE, proposalText: SYNTHETIC_ARCHIVE_PROPOSAL, diff: syntheticArchiveDiff(),
        baselineDigest: SYNTHETIC_ARCHIVE_BASELINE_SHA256, proposalDigest: SYNTHETIC_ARCHIVE_PROPOSAL_SHA256,
        review: null, backupDigest: null, writtenDigest: null, rollbackDigest: null, writeError: null, rollbackError: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      return structuredClone(workspace.syntheticArchiveDrill);
    },
    async reviewSyntheticArchiveDrill(input) {
      const drill = workspace.syntheticArchiveDrill;
      if (!input || Object.keys(input).some((key) => !['id', 'proposalDigest'].includes(key)) || !drill || input.id !== drill.id) throw new Error('archive-drill-session-expired');
      if (input.proposalDigest !== drill.proposalDigest || syntheticArchiveDigest !== drill.baselineDigest) throw new Error('archive-drill-proposal-stale');
      if (drill.status === 'reviewed') return structuredClone(drill);
      if (drill.status !== 'proposed') throw new Error('archive-drill-review-stage-conflict');
      drill.review = { status: 'synthetic_review_only', label: '合成规则核查完成', outcome: 'pass', proposalDigest: drill.proposalDigest, checkedAt: new Date().toISOString(), note: '程序检查固定合成变更；不是独立真人复核或正式批准。' };
      drill.status = 'reviewed'; drill.updatedAt = drill.review.checkedAt;
      return structuredClone(drill);
    },
    async confirmSyntheticArchiveDrill(input) {
      const drill = workspace.syntheticArchiveDrill;
      if (!input || Object.keys(input).some((key) => !['id', 'proposalDigest', 'confirmed'].includes(key)) || !drill || input.id !== drill.id) throw new Error('archive-drill-session-expired');
      if (input.proposalDigest !== drill.proposalDigest) throw new Error('archive-drill-proposal-stale');
      if (input.confirmed !== true) throw new Error('archive-drill-user-confirmation-required');
      if (drill.status === 'written') {
        if (syntheticArchiveDigest !== drill.writtenDigest) throw new Error('archive-drill-current-content-changed');
        return structuredClone(drill);
      }
      if (drill.status !== 'reviewed' || drill.review?.proposalDigest !== drill.proposalDigest || syntheticArchiveDigest !== drill.baselineDigest) throw new Error('archive-drill-review-required');
      drill.backupDigest = drill.baselineDigest;
      syntheticArchiveDigest = drill.proposalDigest;
      drill.writtenDigest = drill.proposalDigest;
      drill.status = 'written'; drill.updatedAt = new Date().toISOString();
      return structuredClone(drill);
    },
    async rollbackSyntheticArchiveDrill(input) {
      const drill = workspace.syntheticArchiveDrill;
      if (!input || Object.keys(input).some((key) => !['id', 'proposalDigest', 'confirmed'].includes(key)) || !drill || input.id !== drill.id) throw new Error('archive-drill-session-expired');
      if (input.proposalDigest !== drill.proposalDigest) throw new Error('archive-drill-proposal-stale');
      if (input.confirmed !== true) throw new Error('archive-drill-rollback-confirmation-required');
      if (drill.status === 'rolled_back') {
        if (syntheticArchiveDigest !== drill.baselineDigest) throw new Error('archive-drill-current-content-changed');
        return structuredClone(drill);
      }
      if (drill.status !== 'written' || syntheticArchiveDigest !== drill.writtenDigest || drill.backupDigest !== drill.baselineDigest) throw new Error('archive-drill-current-content-changed');
      syntheticArchiveDigest = drill.baselineDigest;
      drill.rollbackDigest = drill.baselineDigest;
      drill.status = 'rolled_back'; drill.updatedAt = new Date().toISOString();
      return structuredClone(drill);
    },
    async issueSyntheticReadGrant(input) { syntheticReadBroker.issue(input); return withClientReadDeadline(syntheticReadBroker.getMetadata()); },
    async readSyntheticResource(input) { return syntheticReadBroker.read(input); },
    async revokeSyntheticReadGrant(input) { syntheticReadBroker.revoke(input); return syntheticReadBroker.getMetadata(); },
    async createExecutionPermissionRequest(input) {
      const scope = prepareExecutionPermissionScope(input);
      const handoff = workspace.handoffs.find((item) => item.id === scope.handoffId);
      if (!handoff) throw new Error('handoff-not-found');
      if (!isUnstartedHandoffExecution(handoff)) throw new Error('execution-permission-request-requires-unstarted-handoff');
      const scopeSignature = executionPermissionScopeSignature(scope);
      const existing = workspace.executionPermissionRequests.find((item) => item.handoffId === handoff.id
        && executionPermissionScopeSignature({ ...item, terminalCommands: item.terminalCommands ?? [] }) === scopeSignature);
      if (existing) return structuredClone(existing);
      const record = {
        id: crypto.randomUUID(), handoffId: handoff.id, handoffGoal: handoff.goal, ...scope,
        status: 'recorded_unverified', createdAt: new Date().toISOString(),
      };
      workspace.executionPermissionRequests.unshift(record);
      return structuredClone(record);
    },
    async createReviewRequest(input) {
      if (!input || Object.keys(input).some((key) => !['handoffId', 'risk', 'rationale', 'authorizationRef', 'escalateRequestId', 'expectedResultDigest'].includes(key))) throw new Error('invalid-review-request');
      const handoff = workspace.handoffs.find((item) => item.id === input.handoffId);
      if (!handoff || handoff.execution?.status !== 'completed' || !handoff.execution.sessionId || !handoff.execution.result) throw new Error('review-result-unavailable');
      if (!['ordinary', 'important', 'irreversible', 'outside_scope'].includes(input.risk)) throw new Error('invalid-review-risk');
      if (typeof input.rationale !== 'string' || !input.rationale.trim() || input.rationale.length > 1000) throw new Error('invalid-review-rationale');
      const authorizationRef = typeof input.authorizationRef === 'string' ? input.authorizationRef.trim() : null;
      const escalation = input.escalateRequestId != null;
      if (escalation && input.risk === 'ordinary') throw new Error('invalid-review-escalation');
      if (!escalation && input.risk === 'ordinary' && !authorizationRef) throw new Error('review-authorization-required');
      const resultDigest = await digestReviewResultInBrowser(handoff.id, handoff.execution.sessionId, handoff.execution.result);
      if (input.expectedResultDigest !== undefined && input.expectedResultDigest !== resultDigest) throw new Error('review-result-stale');
      const existing = workspace.reviewRequests.find((item) => item.handoffId === handoff.id);
      if (escalation) {
        if (!existing || existing.id !== input.escalateRequestId) throw new Error('review-request-conflict');
        if (existing.sessionId !== handoff.execution.sessionId || existing.resultDigest !== resultDigest) throw new Error('review-result-stale');
        if (existing.status === 'pending_user' && existing.escalatedAt && existing.risk === input.risk && existing.escalationReason === input.rationale.trim()) return structuredClone(existing);
        if (existing.status !== 'pending_review' || existing.risk !== 'ordinary' || existing.decidedAt != null) throw new Error('review-request-conflict');
        Object.assign(existing, { risk: input.risk, status: 'pending_user', originalRisk: 'ordinary', originalRationale: existing.rationale, escalationReason: input.rationale.trim(), escalatedAt: new Date().toISOString(), reviewerId: null, reviewEvidence: null, reviewSignature: null, reviewerKeyFingerprint: null });
        return structuredClone(existing);
      }
      if (existing) {
        if (existing.risk !== input.risk || existing.rationale !== input.rationale.trim() || existing.authorizationRef !== authorizationRef) throw new Error('review-request-conflict');
        if (existing.sessionId !== handoff.execution.sessionId || existing.resultDigest !== resultDigest) throw new Error('review-result-stale');
        return structuredClone(existing);
      }
      const record = {
        id: crypto.randomUUID(), handoffId: handoff.id, sessionId: handoff.execution.sessionId, resultDigest,
        risk: input.risk, rationale: input.rationale.trim(), authorizationRef, status: input.risk === 'ordinary' ? 'pending_review' : 'pending_user',
        createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null, reason: null, resultSummary: handoff.execution.result.summary, originalRisk: null, originalRationale: null, escalationReason: null, escalatedAt: null,
      };
      workspace.reviewRequests.push(record);
      return structuredClone(record);
    },
    async decideReviewRequest(input) {
      if (!input || Object.keys(input).some((key) => !['id', 'decision', 'reason'].includes(key))) throw new Error('invalid-review-decision');
      const request = workspace.reviewRequests.find((item) => item.id === input.id);
      if (!request) throw new Error('review-request-not-found');
      if (!['accept', 'reject'].includes(input.decision)) throw new Error('invalid-review-decision');
      if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 1000) throw new Error('invalid-review-reason');
      if (request.risk === 'ordinary' || request.status === 'pending_review') throw new Error('review-independent-review-required');
      await assertFixtureReviewCurrent(workspace, request);
      if (request.status !== 'pending_user') {
        const expectedStatus = input.decision === 'accept' ? 'accepted' : 'rejected';
        if (request.status !== expectedStatus || request.decidedBy !== 'owner' || request.reason !== input.reason.trim()) throw new Error('review-request-conflict');
        return structuredClone(request);
      }
      Object.assign(request, { status: input.decision === 'accept' ? 'accepted' : 'rejected', decidedAt: new Date().toISOString(), decidedBy: 'owner', reason: input.reason.trim() });
      return structuredClone(request);
    },
    async submitIndependentReview(input) {
      if (!input || Object.keys(input).some((key) => !['id', 'reviewerId', 'decision', 'evidence', 'signature'].includes(key))) throw new Error('invalid-independent-review');
      const request = workspace.reviewRequests.find((item) => item.id === input.id);
      if (!request || request.status !== 'pending_review') throw new Error('review-not-pending-review');
      await assertFixtureReviewCurrent(workspace, request);
      throw new Error('预览不执行签名验真；独立复核凭证只能由 Host 验签');
    },
    async saveProjectProgress(input) {
      if (typeof input.projectName !== 'string' || !input.projectName.trim() || !workspace.cards.some((card) => card.projectName === input.projectName)) throw new Error('project-not-found');
      for (const [field, value] of [['checkDate', input.checkDate], ['lastProgressDate', input.lastProgressDate]]) {
        if (value != null && !validFixtureDate(value)) throw new Error('invalid-' + field);
      }
      const desired = { checkDate: input.checkDate, lastProgressDate: input.lastProgressDate, lastProgressNote: input.lastProgressDate ? input.lastProgressNote.trim() : '', businessStatus: input.businessStatus, statusReason: input.businessStatus !== 'normal' ? input.statusReason.trim() : '' };
      const existing = workspace.projectProgress.find((item) => item.projectName === input.projectName);
      const current = existing ?? { projectName: input.projectName, checkDate: null, lastProgressDate: null, lastProgressNote: '', businessStatus: 'normal', statusReason: '' };
      const values = input.baseline ? mergeProjectProgress(input.baseline, current, desired) : desired;
      if (input.baseline && existing && ['checkDate', 'lastProgressDate', 'lastProgressNote', 'businessStatus', 'statusReason'].every((field) => values[field] === current[field])) return structuredClone(existing);
      const saved = { projectName: input.projectName, ...values, updatedAt: new Date().toISOString() };
      workspace.projectProgress = [...workspace.projectProgress.filter((item) => item.projectName !== saved.projectName), saved];
      return structuredClone(saved);
    },
    async getCard(id) { return structuredClone(workspace.cards.find((card) => card.id === id) ?? null); },
    async listCardLinks(cardId) { return { links: structuredClone(workspace.cardLinks.filter((link) => link.cardId === cardId || link.relatedCardId === cardId)) }; },
    async addCardLink({ cardId, relatedCardId }) {
      if (cardId === relatedCardId) throw new Error('card-link-self');
      if (!workspace.cards.some((card) => card.id === cardId) || !workspace.cards.some((card) => card.id === relatedCardId)) throw new Error('card-not-found');
      const [first, second] = normalizeCardLink(cardId, relatedCardId);
      const link = { cardId: first, relatedCardId: second };
      if (!workspace.cardLinks.some((item) => item.cardId === first && item.relatedCardId === second)) workspace.cardLinks.push(link);
      return structuredClone(link);
    },
    async removeCardLink({ cardId, relatedCardId }) {
      const [first, second] = normalizeCardLink(cardId, relatedCardId);
      const before = workspace.cardLinks.length;
      workspace.cardLinks = workspace.cardLinks.filter((link) => link.cardId !== first || link.relatedCardId !== second);
      return { removed: before - workspace.cardLinks.length };
    },
    async saveCard(input) {
      const fields = ['id', 'title', 'projectName', 'groupName', 'responsibleAgentId', 'description', 'createOnly', 'expectedBaseline'];
      if (!input || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype
        || Reflect.ownKeys(input).some((key) => typeof key !== 'string' || !fields.includes(key))) throw new Error('invalid-card-input');
      const createOnly = input.createOnly === true;
      const hasExpectedBaseline = Object.hasOwn(input, 'expectedBaseline');
      if ((Object.hasOwn(input, 'createOnly') && !createOnly)
        || (createOnly && (typeof input.id !== 'string' || !input.id.trim() || hasExpectedBaseline))) throw new Error('invalid-card-create-only');
      if (hasExpectedBaseline && (typeof input.id !== 'string' || !input.id.trim())) throw new Error('invalid-card-expected-baseline');
      const expectedBaseline = hasExpectedBaseline ? input.expectedBaseline : null;
      const baselineFields = ['title', 'projectName', 'groupName', 'responsibleAgentId', 'description', 'updatedAt'];
      if (hasExpectedBaseline && (!expectedBaseline || Array.isArray(expectedBaseline) || Object.getPrototypeOf(expectedBaseline) !== Object.prototype
        || Reflect.ownKeys(expectedBaseline).length !== baselineFields.length
        || baselineFields.some((key) => !Object.hasOwn(expectedBaseline, key)))) throw new Error('invalid-card-expected-baseline');
      const id = input.id ?? crypto.randomUUID();
      const previous = workspace.cards.find((row) => row.id === id);
      const conflict = () => { const error = new Error('card-version-conflict'); error.code = error.message; throw error; };
      const optional = (value, field, max) => {
        if (value == null || value === '') return null;
        if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(`invalid-${field}`);
        return value.trim();
      };
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      const projectName = optional(input.projectName, 'project-name', 120);
      const responsibleAgentId = optional(input.responsibleAgentId, 'agent-id', 80);
      const description = typeof input.description === 'string' ? input.description.trim().slice(0, 4000) : '';
      const groupName = input.groupName === undefined ? undefined : optional(input.groupName, 'group-name', 80);
      if (!title || title.length > 120 || (projectName && projectName.length > 120) || (responsibleAgentId && responsibleAgentId.length > 80)
        || (typeof input.description === 'string' && input.description.length > 4000) || (groupName && groupName.length > 80)) throw new Error('invalid-card-input');
      if (expectedBaseline && (typeof expectedBaseline.title !== 'string' || !expectedBaseline.title.trim() || expectedBaseline.title.length > 120
        || (expectedBaseline.projectName !== null && (typeof expectedBaseline.projectName !== 'string' || expectedBaseline.projectName.length > 120))
        || (expectedBaseline.groupName !== null && (typeof expectedBaseline.groupName !== 'string' || expectedBaseline.groupName.length > 80))
        || (expectedBaseline.responsibleAgentId !== null && (typeof expectedBaseline.responsibleAgentId !== 'string' || !expectedBaseline.responsibleAgentId || expectedBaseline.responsibleAgentId.length > 80))
        || typeof expectedBaseline.description !== 'string' || expectedBaseline.description.length > 4000
        || typeof expectedBaseline.updatedAt !== 'string' || !expectedBaseline.updatedAt || expectedBaseline.updatedAt.length > 100)) {
        throw new Error('invalid-card-expected-baseline');
      }
      if ((createOnly || expectedBaseline) && deletedCardIds.has(id)) conflict();
      const content = { id, title, projectName, groupName: groupName === undefined
        ? (createOnly ? null : expectedBaseline ? expectedBaseline.groupName : previous?.groupName ?? null) : groupName,
      responsibleAgentId, description };
      const same = Boolean(previous && ['title', 'projectName', 'groupName', 'responsibleAgentId', 'description']
        .every((key) => (previous[key] ?? null) === (content[key] ?? null)));
      if (createOnly && previous) { if (!same) conflict(); return structuredClone(previous); }
      if (expectedBaseline) {
        if (!previous) conflict();
        const matches = ['title', 'projectName', 'groupName', 'responsibleAgentId', 'description'].every((key) => (previous[key] ?? null) === (expectedBaseline[key] ?? null))
          && previous.updatedAt === expectedBaseline.updatedAt;
        if (!matches) { if (same) return structuredClone(previous); conflict(); }
        if (same) return structuredClone(previous);
      }
      const card = { ...content, createdAt: previous?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString(), metrics: previous?.metrics ?? [] };
      workspace.cards = previous ? workspace.cards.map((row) => row.id === id ? card : row) : [card, ...workspace.cards];
      deletedCardIds.delete(id);
      return structuredClone(card);
    },
    async deleteCard(cardId) {
      if (!workspace.cards.some((card) => card.id === cardId)) throw new Error('card-not-found');
      workspace.cards = workspace.cards.filter((card) => card.id !== cardId);
      deletedCardIds.add(cardId);
      workspace.cardLinks = workspace.cardLinks.filter((link) => link.cardId !== cardId && link.relatedCardId !== cardId);
      workspace.unassignedTargets = workspace.unassignedTargets.map((target) => target.cardId === cardId
        ? { ...target, cardId: null, status: 'pending_attribution' }
        : target);
      return { deleted: true };
    },
    async saveMetric(input) {
      const card = workspace.cards.find((row) => row.id === input.cardId);
      if (!card) throw new Error('card-not-found');
      const createOnly = input.createOnly === true;
      if ((input.createOnly !== undefined && !createOnly)
        || (createOnly && (typeof input.id !== 'string' || !input.id.trim() || Object.hasOwn(input, 'expectedBaseline')))) throw new Error('invalid-metric-create-only');
      const { expectedBaseline, createOnly: _createOnly, ...values } = input;
      const metric = {
        ...values,
        name: typeof input.name === 'string' ? input.name.trim().slice(0, 120) : '',
        unit: typeof input.unit === 'string' ? input.unit.trim().slice(0, 40) : '',
        period: typeof input.period === 'string' ? input.period.trim().slice(0, 120) : '',
        sourceLabel: typeof input.sourceLabel === 'string' ? input.sourceLabel.trim().slice(0, 120) : '',
        value: input.value === '' || input.value == null ? null : Number(input.value),
        id: input.id || crypto.randomUUID(),
        updatedAt: new Date().toISOString(),
      };
      const otherCardMetric = createOnly && workspace.cards.some((row) => row.id !== card.id && row.metrics.some((item) => item.id === metric.id));
      const previous = card.metrics.find((row) => row.id === metric.id);
      const same = Boolean(previous && previous.name === metric.name && previous.value === metric.value
        && previous.unit === metric.unit && previous.period === metric.period && previous.source === metric.source && previous.sourceLabel === metric.sourceLabel);
      if (createOnly && (otherCardMetric || (previous && !same))) {
        const error = new Error('metric-version-conflict');
        error.code = 'metric-version-conflict';
        throw error;
      }
      if (createOnly && previous) return structuredClone(card);
      if (previous) {
        if (expectedBaseline && (previous.name !== expectedBaseline.name || previous.value !== expectedBaseline.value
          || previous.unit !== expectedBaseline.unit || previous.period !== expectedBaseline.period || previous.source !== expectedBaseline.source
          || previous.sourceLabel !== expectedBaseline.sourceLabel || previous.updatedAt !== expectedBaseline.updatedAt)) {
          if (same && previous.source === 'manual') return structuredClone(card);
          const error = new Error('metric-version-conflict');
          error.code = 'metric-version-conflict';
          throw error;
        }
        if (!same) {
          const key = card.id + ":" + metric.id;
          const history = metricHistory.get(key) ?? [];
          history.unshift({ ...previous, capturedAt: metric.updatedAt });
          metricHistory.set(key, history);
          card.metrics = card.metrics.map((row) => row.id === metric.id ? metric : row);
        }
      } else {
        if (expectedBaseline) {
          const error = new Error('metric-version-conflict');
          error.code = 'metric-version-conflict';
          throw error;
        }
        card.metrics = [metric, ...card.metrics];
      }
      return structuredClone(card);
    },
    async listMetricHistory(cardId, metricId) {
      const card = workspace.cards.find((row) => row.id === cardId);
      if (!card) throw new Error("card-not-found");
      if (!card.metrics.some((row) => row.id === metricId)) throw new Error("metric-not-found");
      return structuredClone(metricHistory.get(cardId + ":" + metricId) ?? []);
    },
    async createAgent(input) {
      if (input.managerId && !workspace.agents.some((row) => row.id === input.managerId)) throw new Error('未知的直属上级');
      const managerId = input.managerId ?? DEFAULT_CEO_AGENT_ID;
      if (managerId === input.id || (managerId && !workspace.agents.some((row) => row.id === managerId))) throw new Error('未知的直属上级');
      const agent = { ...input, managerId, id: crypto.randomUUID(), status: 'enabled' };
      workspace.agents = [...workspace.agents, agent];
      return structuredClone(agent);
    },
    async updateAgent(input) {
      const agent = workspace.agents.find((row) => row.id === input.id);
      if (!agent) throw new Error('agent-not-found');
      const ceoId = DEFAULT_CEO_AGENT_ID;
      if (agent.id === ceoId && input.managerId) throw new Error('CEO 不能设置直属上级');
      const managerId = Object.hasOwn(input, 'managerId') ? input.managerId : agent.managerId;
      if (agent.id !== ceoId && !managerId) throw new Error('直属上级必须归属 CEO 组织');
      if (managerId && !workspace.agents.some((row) => row.id === managerId)) throw new Error('未知的直属上级');
      let cursor = managerId;
      const seen = new Set([agent.id]);
      while (cursor) {
        if (seen.has(cursor)) throw new Error('该上级关系会形成组织环');
        seen.add(cursor);
        cursor = workspace.agents.find((row) => row.id === cursor)?.managerId ?? null;
      }
      Object.assign(agent, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.description === undefined ? {} : { description: input.description }),
        managerId,
      });
      return structuredClone(agent);
    },
    async deleteAgent(agentId) {
      const ceoId = DEFAULT_CEO_AGENT_ID;
      const agent = workspace.agents.find((row) => row.id === agentId);
      if (!agent) throw new Error('agent-not-found');
      if (agent.id === ceoId) throw new Error('CEO 是固定组织根节点');
      const successorId = agent.managerId ?? ceoId;
      workspace.agents = workspace.agents.filter((row) => row.id !== agentId).map((row) => row.managerId === agentId ? { ...row, managerId: successorId } : row);
      workspace.cards = workspace.cards.map((card) => card.responsibleAgentId === agentId ? { ...card, responsibleAgentId: null } : card);
      return { deleted: true };
    },
    async createHandoff(input) {
      const temporaryReason = input.temporaryReason === undefined
        ? null
        : typeof input.temporaryReason === 'string' ? input.temporaryReason.trim() : null;
      if (input.temporaryReason !== undefined && (temporaryReason === null || !temporaryReason || temporaryReason.length > 240)) throw new Error('invalid-temporary-reason');
      const signature = temporaryReason === null
        ? JSON.stringify([input.goal.trim(), input.cardId, input.agentId])
        : JSON.stringify([input.goal.trim(), input.cardId, input.agentId, temporaryReason]);
      const prior = requests.get(input.requestId);
      if (prior) {
        if (prior.signature !== signature) throw new Error('request-id-conflict');
        return structuredClone(prior.handoff);
      }
      const card = workspace.cards.find((row) => row.id === input.cardId);
      const agent = workspace.agents.find((row) => row.id === input.agentId);
      const isTemporary = temporaryReason !== null;
      if (!card) throw new Error('card-not-found');
      if (input.requireCardAssignee && card.responsibleAgentId !== input.agentId) throw new Error('handoff-card-owner-changed');
      if (!agent || agent.status !== 'enabled') throw new Error('agent-unavailable');
      if (isTemporary && agent.id === card.responsibleAgentId) throw new Error('temporary-agent-must-differ');
      if (isTemporary && (!card.projectName?.trim() || agent.projectName !== card.projectName)) throw new Error('temporary-agent-must-belong-to-project');
      if (!isTemporary && agent.projectName !== null && agent.projectName !== card.projectName) throw new Error('agent-project-mismatch');
      const handoff = {
        id: crypto.randomUUID(), requestId: input.requestId, goal: input.goal.trim(), cardId: card.id, agentId: agent.id,
        snapshot: {
          version: 1, capturedAt: new Date().toISOString(), goal: input.goal.trim(), card: structuredClone(card), agent: structuredClone(agent),
          ...(isTemporary ? { temporaryAssignment: { reason: temporaryReason, scope: 'this_handoff_only' } } : {}),
        },
        status: 'pending_execution_adapter', createdAt: new Date().toISOString(),
        execution: { status: 'pending', error: null, diagnostic: null, result: null, queue: null },
      };
      workspace.handoffs = [handoff, ...workspace.handoffs];
      requests.set(input.requestId, { signature, handoff });
      return structuredClone(handoff);
    },
    async getHandoffCreateReceipt({ requestId }) {
      const saved = requests.get(requestId)?.handoff;
      return saved ? structuredClone(workspace.handoffs.find((handoff) => handoff.id === saved.id) ?? null) : null;
    },
    async executeHandoff(id) {
      const handoff = workspace.handoffs.find((item) => item.id === id);
      if (!handoff) throw new Error('handoff-not-found');
      if (handoff.snapshot.temporaryAssignment) throw new Error('temporary-assignment-isolation-required');
      if (!['pending', 'queued_paused'].includes(handoff.execution?.status)) throw new Error('handoff-not-queueable');
      const requestedAt = handoff.execution.queue?.requestedAt ?? new Date().toISOString();
      handoff.execution = {
        ...handoff.execution,
        status: 'queued',
        error: null,
        queue: { ...handoff.execution.queue, state: 'queued', seq: handoff.execution.queue?.seq ?? ++queueSequence, requestedAt, pauseReason: null },
      };
      return structuredClone(handoff);
    },
    async cancelQueuedHandoff(id) {
      const handoff = workspace.handoffs.find((item) => item.id === id);
      if (!handoff) throw new Error('handoff-not-found');
      if (!['queued', 'queued_paused'].includes(handoff.execution?.status)) throw new Error('handoff-not-queued');
      handoff.execution = { ...handoff.execution, status: 'cancelled', queue: { ...handoff.execution.queue, state: 'cancelled' } };
      return structuredClone(handoff);
    },
  };
}

function validFixtureDate(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

async function assertFixtureReviewCurrent(workspace, request) {
  const handoff = workspace.handoffs.find((item) => item.id === request.handoffId);
  if (!handoff || handoff.execution?.sessionId !== request.sessionId
    || await digestReviewResultInBrowser(handoff.id, handoff.execution.sessionId, handoff.execution.result) !== request.resultDigest) throw new Error('review-result-stale');
}
