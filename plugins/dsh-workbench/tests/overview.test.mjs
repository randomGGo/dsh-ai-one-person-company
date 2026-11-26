import { describe, expect, it } from 'vitest';

import { groupCardsByAgent, groupCardsByProject, indexOverviewHandoffsByCard, isBoundArchiveSetupCard, overviewMetric, overviewTaskTime, projectCycle, untouchedStarterCardIds } from '../src/client/overview.mjs';
import { taskDisplayStatus } from '../src/client/workspace-navigation.mjs';
import { BOUND_ARCHIVE_CARD_DESCRIPTION, DEFAULT_CARDS } from '../src/shared/default-organization.mjs';

describe('Agent card overview', () => {
  it('keeps starter labels on untouched defaults and removes them when the cards carry work', () => {
    const [archive, project, placeholder] = DEFAULT_CARDS.map(card => ({ ...card, createdAt: 'first', updatedAt: 'first', metrics: [] }));
    const cards = [archive, project, placeholder, { ...archive, id: 'new-card' }];
    expect(untouchedStarterCardIds(cards, [])).toEqual(new Set([archive.id, project.id, placeholder.id]));
    expect(untouchedStarterCardIds(cards, [{ cardId: archive.id }], [{ cardId: 'new-card', relatedCardId: placeholder.id }])).toEqual(new Set([project.id]));
    expect(untouchedStarterCardIds(cards, [], [], [{ projectName: project.projectName }])).toEqual(new Set([archive.id, placeholder.id]));
    expect(untouchedStarterCardIds([
      { ...archive, description: '我的真实项目说明' },
      { ...project, updatedAt: 'later' },
      { ...placeholder, metrics: [{ id: 'configured-metric' }] },
    ], [])).toEqual(new Set());
    const bound = { ...archive, description: BOUND_ARCHIVE_CARD_DESCRIPTION, updatedAt: 'later' };
    expect(isBoundArchiveSetupCard(bound)).toBe(true);
    expect(isBoundArchiveSetupCard({ ...bound, title: '我的档案业务' })).toBe(false);
    expect(isBoundArchiveSetupCard({ ...bound, responsibleAgentId: 'custom-owner' })).toBe(false);
  });
  it('groups business cards by responsible Agent and leaves unassigned cards separate', () => {
    const agents = [{ id: 'a1', name: 'Agent A' }, { id: 'a2', name: 'Agent B' }];
    const cards = [
      { id: 'c1', responsibleAgentId: 'a1', metrics: [] },
      { id: 'c2', responsibleAgentId: 'a1', metrics: [] },
      { id: 'c3', responsibleAgentId: null, metrics: [] },
    ];
    expect(groupCardsByAgent(cards, agents, []).map((group) => [group.agent?.id ?? null, group.cards.map(({ card }) => card.id)])).toEqual([
      ['a1', ['c1', 'c2']], ['a2', []], [null, ['c3']],
    ]);
  });

  it('prioritizes a still active handoff over newer completed or failed history', () => {
    const cards = [{ id: 'c1', responsibleAgentId: 'a1', metrics: [] }];
    const handoffs = [
      { cardId: 'c1', createdAt: '2026-11-04T10:00:00Z', execution: { status: 'completed' } },
      { cardId: 'c1', createdAt: '2026-11-04T09:00:00Z', execution: { status: 'failed' } },
      { cardId: 'c1', createdAt: '2026-11-04T08:00:00Z', execution: { status: 'running', startedAt: '2026-11-04T08:30:00Z' } },
    ];
    expect(groupCardsByAgent(cards, [{ id: 'a1' }], handoffs)[0].cards[0].handoff.execution.status).toBe('running');
    expect(overviewTaskTime(handoffs[2])).toBe('2026-11-04T08:30:00Z');
  });

  it('selects the same representative for each view without changing input order', () => {
    const row = (id, cardId, day, status) => ({ id, cardId, createdAt: '2026-11-' + day + 'T10:00:00Z', execution: { status } });
    const handoffs = [
      row('old-active', 'a', '10', 'running'),
      row('new-interrupted', 'a', '16', 'interrupted'),
      row('new-completed', 'a', '18', 'completed'),
      row('first-active', 'a', '12', 'starting'),
      row('tied-active', 'a', '12', 'running'),
      row('b-old-interrupted', 'b', '11', 'interrupted'),
      row('b-interrupted', 'b', '12', 'interrupted'),
      row('b-new-completed', 'b', '15', 'completed'),
      row('c-old', 'c', '10', 'completed'),
      row('c-new', 'c', '19', 'failed'),
      row('unassigned', null, '19', 'running'),
    ];
    const snapshot = structuredClone(handoffs);
    const indexed = indexOverviewHandoffsByCard(handoffs);
    expect([...indexed.values()].map((item) => item.id)).toEqual(['first-active', 'b-interrupted', 'c-new']);
    expect(indexed.get('a')).toBe(handoffs[3]);
    expect(indexed.has(null)).toBe(false);
    const cards = ['a', 'b', 'c', 'empty'].map((id) => ({ id, responsibleAgentId: null }));
    expect(groupCardsByAgent(cards, [], handoffs)[0].cards.map((card) => card.handoff?.id ?? null))
      .toEqual(['first-active', 'b-interrupted', 'c-new', null]);
    expect(handoffs).toEqual(snapshot);
  });

  it('shows the first observed value and otherwise preserves the first null metric', () => {
    const metrics = [{ name: '目标指标', value: null }, { name: '已观测', value: 0, unit: '次' }];
    expect(overviewMetric({ metrics })).toBe(metrics[1]);
    expect(overviewMetric({ metrics: [metrics[0]] })).toBe(metrics[0]);
  });

  it('keeps actionable card summaries ahead of newer history when workflow status is supplied', () => {
    const task = (id, cardId, date, status) => ({ id, cardId, createdAt: `2026-11-${date}T12:00:00Z`, execution: { status } });
    const rows = [
      task('new', 'first', '19', 'pending'),
      task('interrupted', 'first', '18', 'interrupted'),
      task('acceptance', 'first', '17', 'completed'),
      task('active', 'second', '17', 'running'),
      task('acceptance-2', 'second', '18', 'completed'),
      task('recent', 'third', '19', 'completed'),
      task('follow-up', 'third', '17', 'pending'),
    ];
    const status = item => item.id.startsWith('acceptance') ? 'awaiting_acceptance'
      : item.id === 'follow-up' ? 'workflow_followup' : item.execution.status;
    expect([...indexOverviewHandoffsByCard(rows, status).values()].map(item => item.id)).toEqual(['acceptance', 'active', 'follow-up']);
    expect([...indexOverviewHandoffsByCard(rows).values()].map(item => item.id)).toEqual(['interrupted', 'active', 'recent']);
  });
});

describe('Project overview aggregation', () => {
  it('uses local calendar bounds and actual recorded times, with manual progress reported separately', () => {
    const rows = [
      { id: 'old', createdAt: '2026-11-12T23:59:59', execution: { status: 'pending' } },
      { id: 'start', createdAt: '2026-11-13T00:00:00', execution: { status: 'pending' } },
      { id: 'latest', createdAt: '2026-11-01T12:00:00',
        execution: { status: 'running', telemetry: { firstVisibleAt: '2026-11-19T10:05:00' } } },
      { id: 'undated', execution: { status: 'failed' } },
      { id: 'future', createdAt: '2026-11-20T00:00:00', execution: { status: 'pending' } },
    ];
    const progress = { lastProgressDate: '2026-11-18', lastProgressNote: '用户登记的业务进展', checkDate: '2026-11-19' };
    const cycle = projectCycle(rows, progress, '2026-11-19', 7);
    expect(cycle.startDate).toBe('2026-11-13');
    expect(cycle.activities.map(({ handoff }) => handoff.id)).toEqual(['latest', 'start']);
    expect(cycle.activities[0]).toMatchObject({ recordedAt: '2026-11-19T10:05:00', handoff: rows[2] });
    expect(cycle.businessProgress).toBe(progress);
    expect(projectCycle(rows, { ...progress, lastProgressDate: '2026-11-12' }, '2026-11-19', 7).businessProgress).toBeNull();
    expect(projectCycle(rows, null, '2026-11-19', 30).activities.map(({ handoff }) => handoff.id)).toEqual(['latest', 'start', 'old']);
  });

  it('uses recent workflow updates and delivery receipts to place earlier tasks in the current period', () => {
    const rows = ['workflow', 'review', 'final', 'newer-execution', 'unchanged'].map(id => ({
      id, createdAt: '2026-11-01T09:00:00', execution: { status: 'pending' },
    }));
    rows[3].execution = { status: 'completed', completedAt: '2026-11-19T12:00:00' };
    const cycle = projectCycle(rows, null, '2026-11-19', 7, {
      activeWorkflowByTask: new Map([
        ['workflow', { recordedAt: '2026-11-19T11:00:00' }],
        ['newer-execution', { recordedAt: '2026-11-19T07:00:00' }],
        ['unchanged', { recordedAt: 'unavailable' }],
      ]),
      completedDeliveryByTask: new Map([['final', { acceptedAt: '2026-11-19T13:00:00' }]]),
      deliveriesByTask: new Map([['review', [{ reviewedAt: '2026-11-18T15:00:00' }]]]),
    });
    expect(cycle.activities.map(({ handoff, activityLabel }) => [handoff.id, activityLabel])).toEqual([
      ['final', '终验回执'], ['newer-execution', null], ['workflow', '工作流更新'], ['review', '交付复核'],
    ]);
  });

  it('groups exact project names, keeps unassigned cards distinct, counts handoff statuses by current card ownership, and preserves inputs', () => {
    const cards = [
      { id: 'c1', projectName: 'Alpha', responsibleAgentId: 'a1' },
      { id: 'c2', projectName: 'Alpha', responsibleAgentId: 'missing' },
      { id: 'c3', projectName: 'Alpha ', responsibleAgentId: null },
      { id: 'c4', projectName: '未归属项目', responsibleAgentId: null },
      { id: 'c5', projectName: '  ', responsibleAgentId: null },
    ];
    const agents = [{ id: 'a1', name: 'Agent A' }];
    const handoffs = [
      { id: 'h1', cardId: 'c1', execution: { status: 'running' } },
      { id: 'h2', cardId: 'c1', execution: { status: 'queued_paused' } },
      { id: 'h3', cardId: 'c1', execution: { status: 'failed' } },
      { id: 'h4', cardId: 'c2', execution: { status: 'completed' } },
      { id: 'h5', cardId: 'c2', execution: { status: 'new-status' } },
      { id: 'waiting-launch', cardId: 'c2', execution: { status: 'queued' } },
      { id: 'completed-flow', cardId: 'c2', execution: { status: 'pending' } },
      { id: 'acceptance', cardId: 'c2', execution: { status: 'pending' } },
      { id: 'orphan', cardId: 'removed-card', execution: { status: 'completed' } },
    ];
    const before = structuredClone({ cards, agents, handoffs });
    const completed = new Set(['completed-flow', 'acceptance']);
    const pendingDelivery = new Set(['acceptance']);
    const groups = groupCardsByProject(cards, agents, handoffs, item => taskDisplayStatus(item, completed, pendingDelivery));
    expect(groups.map((project) => [project.key, project.name, project.cards.map(({ card }) => card.id)])).toEqual([
      ['project:Alpha', 'Alpha', ['c1', 'c2']], ['project:Alpha ', 'Alpha ', ['c3']],
      ['project:未归属项目', '未归属项目', ['c4']], [null, null, ['c5']],
    ]);
    expect(groups[0].counts).toEqual({ executing: 1, queued: 1, followUp: 1, awaitingAcceptance: 1, failed: 1, completed: 2, other: 0, unknown: 1 });
    expect(groups[0].cards.map(({ agent }) => agent?.name ?? null)).toEqual(['Agent A', null]);
    expect(groups[0].handoffs.map(({ id }) => id)).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 'waiting-launch', 'completed-flow', 'acceptance']);
    expect(groupCardsByProject([], [], [])).toEqual([]);
    expect({ cards, agents, handoffs }).toEqual(before);
  });
});
