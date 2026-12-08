import { handoffsForCard } from './actions.mjs';
import { describeCardAssignee, describeTodoActivity, taskDisplayStatus, TODO_STATUSES } from './workspace-navigation.mjs';
import { localDateKey } from '../shared/local-dates.mjs';
import { BOUND_ARCHIVE_CARD_DESCRIPTION, DEFAULT_ARCHIVE_CARD_ID, DEFAULT_CARDS } from '../shared/default-organization.mjs';

const activeStatuses = new Set(['starting', 'running']);
const interruptedStatuses = new Set(['interrupted']);

export function isBoundArchiveSetupCard(card) {
  if (card.id !== DEFAULT_ARCHIVE_CARD_ID || card.description !== BOUND_ARCHIVE_CARD_DESCRIPTION) return false;
  const starter = DEFAULT_CARDS.find(item => item.id === card.id);
  return !card.groupName && !card.metrics?.length && ['title', 'projectName', 'responsibleAgentId'].every(key => card[key] === starter[key]);
}

export function untouchedStarterCardIds(cards, handoffs, cardLinks = [], projectProgress = []) {
  const referenced = new Set(handoffs.map(({ cardId }) => cardId));
  for (const { cardId, relatedCardId } of cardLinks) {
    referenced.add(cardId);
    referenced.add(relatedCardId);
  }
  const projectsInUse = new Set(projectProgress.map(({ projectName }) => projectName));
  return new Set(cards.filter(card => {
    const starter = DEFAULT_CARDS.find(({ id }) => id === card.id);
    return starter && !referenced.has(card.id) && !projectsInUse.has(card.projectName)
      && !card.groupName && !card.metrics?.length && card.createdAt === card.updatedAt
      && ['title', 'projectName', 'responsibleAgentId', 'description'].every(key => card[key] === starter[key]);
  }).map(({ id }) => id));
}

export function groupCardsByLabel(cards) {
  const groups = new Map();
  for (const card of cards) {
    const name = typeof card.groupName === 'string' ? card.groupName.trim() || null : null;
    if (!groups.has(name)) groups.set(name, { name, cards: [] });
    groups.get(name).cards.push(card);
  }
  return [...groups.values()];
}

export function projectTaskGroup(status) {
  if (activeStatuses.has(status)) return 'executing';
  if (status === 'queued') return 'queued';
  if (status === 'awaiting_acceptance') return 'awaitingAcceptance';
  if (status === 'failed') return 'failed';
  if (TODO_STATUSES.has(status)) return 'followUp';
  if (status === 'completed') return 'completed';
  if (status === 'cancelled') return 'other';
  return 'unknown';
}

export function groupCardsByProject(cards, agents, handoffs, statusForTask = taskDisplayStatus, projectAnchors = new Set()) {
  const projects = new Map();
  for (const card of cards) {
    const name = typeof card.projectName === 'string' && card.projectName.trim() ? card.projectName : null;
    const stable = name !== null && projectAnchors.has(card.id);
    const key = stable ? `project-card:${card.id}` : name === null ? null : `project:${name}`;
    if (!projects.has(key)) projects.set(key, { key, name, ...(stable ? { anchorCardId: card.id } : {}), cards: [], handoffs: [],
      counts: { executing: 0, queued: 0, followUp: 0, awaitingAcceptance: 0, failed: 0, completed: 0, other: 0, unknown: 0 } });
    projects.get(key).cards.push(card);
  }
  const cardProjects = new Map();
  for (const project of projects.values()) {
    for (const card of project.cards) cardProjects.set(card.id, project);
  }
  for (const handoff of handoffs) {
    const project = cardProjects.get(handoff.cardId);
    if (!project) continue;
    project.handoffs.push(handoff);
    project.counts[projectTaskGroup(statusForTask(handoff))] += 1;
  }
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  return [...projects.values()].map((project) => ({
    ...project,
    cards: project.cards.map((card) => {
      const agent = card.responsibleAgentId ? agentById.get(card.responsibleAgentId) ?? null : null;
      return { card, agent, agentState: describeCardAssignee(card, agent).state };
    }),
  }));
}

export function operatingProjectCard(project) {
  return project.cards.find(({ card }) => card.id === project.anchorCardId)?.card
    ?? project.cards.find(({ card }) => card.id === 'dsh-workbench-default-card-v1-workbench')?.card
    ?? project.cards[0]?.card;
}

export function groupCardsByAgent(cards, agents, handoffs) {
  const groups = agents.map((agent) => ({ agent, cards: [] }));
  if (!cards.length) return groups;
  const byAgent = new Map(groups.map((group) => [group.agent.id, group]));
  const unassigned = { agent: null, cards: [] };
  const handoffByCard = indexOverviewHandoffsByCard(handoffs);

  for (const card of cards) {
    const group = byAgent.get(card.responsibleAgentId) ?? unassigned;
    group.cards.push({ card, handoff: handoffByCard.get(card.id) ?? null });
  }

  return [...groups, ...(unassigned.cards.length ? [unassigned] : [])];
}

export function indexOverviewHandoffsByCard(handoffs, statusForTask) {
  const byCard = new Map();
  for (const handoff of handoffs) {
    if (!handoff.cardId) continue;
    if (!byCard.has(handoff.cardId)) byCard.set(handoff.cardId, []);
    byCard.get(handoff.cardId).push(handoff);
  }

  const representative = new Map();
  for (const [cardId, rows] of byCard) {
    const related = handoffsForCard(rows, cardId);
    representative.set(cardId, related.find((item) => activeStatuses.has(item.execution?.status))
      ?? (statusForTask && related.find((item) => statusForTask(item) === 'awaiting_acceptance'))
      ?? related.find((item) => interruptedStatuses.has(item.execution?.status))
      ?? (statusForTask && related.find((item) => statusForTask(item) === 'workflow_followup'))
      ?? related[0]);
  }
  return representative;
}

export function overviewMetric(card) {
  return card.metrics.find((metric) => metric.value !== null && metric.value !== undefined) ?? card.metrics[0] ?? null;
}

export function overviewTaskTime(handoff) {
  return handoff?.execution?.completedAt ?? handoff?.execution?.startedAt ?? handoff?.createdAt ?? null;
}

export function projectCycle(handoffs, progress, today, days, { activeWorkflowByTask, completedDeliveryByTask, deliveriesByTask } = {}) {
  let startDate = null;
  if (days !== null) {
    const start = new Date(`${today}T12:00:00`);
    start.setDate(start.getDate() - days + 1);
    startDate = localDateKey(start.toString());
  }
  const inPeriod = (date) => date && date >= startDate && date <= today;
  const activities = handoffs.map((handoff) => {
    const deliveries = deliveriesByTask?.get(handoff.id);
    const completedDelivery = completedDeliveryByTask?.get(handoff.id);
    const { recentAt } = describeTodoActivity(handoff, { deliveries, completedDelivery });
    const workflowAt = activeWorkflowByTask?.get(handoff.id)?.recordedAt;
    const workflowIsLatest = Date.parse(workflowAt) >= (recentAt == null ? -Infinity : Date.parse(recentAt));
    const recordedAt = workflowIsLatest ? workflowAt : recentAt;
    const activityLabel = workflowIsLatest ? '工作流更新'
      : recordedAt && completedDelivery?.acceptedAt === recordedAt ? '终验回执'
      : recordedAt && deliveries?.some(delivery => delivery.reviewedAt === recordedAt) ? '交付复核' : null;
    return { handoff, recordedAt, activityLabel, date: localDateKey(recordedAt) };
  }).filter((item) => days === null || inPeriod(item.date))
    .sort((a, b) => (b.date ? Date.parse(b.recordedAt) : -Infinity) - (a.date ? Date.parse(a.recordedAt) : -Infinity)
      || a.handoff.id.localeCompare(b.handoff.id));
  return { startDate, activities, businessProgress: days !== null && inPeriod(progress?.lastProgressDate) ? progress : null };
}
