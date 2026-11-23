import { describe, expect, it } from 'vitest';

import { groupCardsByAgent } from '../src/client/overview.mjs';
import { DEFAULT_AGENTS, DEFAULT_CARDS, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import {
  DEFAULT_GRAPH_ROOT_NAME, GRAPH_EDGE_FLOW_DASH_LENGTH, GRAPH_NODE_SIZES, GRAPH_ROOT_NAME_KEY, GRAPH_VIEW_KEY, LEGACY_GRAPH_VIEW_KEY, PREVIOUS_GRAPH_VIEW_KEY, OLDER_GRAPH_VIEW_KEY, OLDEST_V3_GRAPH_VIEW_KEY, OLDEST_V2_GRAPH_VIEW_KEY, OLDEST_GRAPH_VIEW_KEY, MAX_GRAPH_ZOOM, MAX_INITIAL_GRAPH_ZOOM, MIN_GRAPH_ZOOM, attachGraphWheel, buildGraphEdges, cardNodeId,
  createGraphLayout, createGraphView, dragThresholdPassed, fitGraphView, focusGraphNode, graphAgentAccent, graphNodeSize, graphStatusKind, hasSavedGraphView,
  moveGraphNodes, panGraphView, readGraphRootName, readGraphView, reconcileGraphGeometry, resetGraphView, resetGraphZoom, screenToGraph, writeGraphRootName,
  shouldFitMeasuredGraphView, shouldInitializeGraphView, writeGraphView, zoomGraphView,
} from '../src/client/graph-view.mjs';

const org = () => {
  const agents = [
    { id: 'ceo', name: 'CEO Agent', managerId: null, roleLabel: '组织负责人' },
    { id: 'archive', name: '协作档案 Agent', managerId: 'ceo' },
    { id: 'project', name: '项目管理 Agent', managerId: 'ceo' },
  ];
  const cards = [
    { id: 'archive-card', responsibleAgentId: 'archive', metrics: [] },
    { id: 'project-card-a', responsibleAgentId: 'project', metrics: [] },
    { id: 'project-card-b', responsibleAgentId: 'project', metrics: [] },
  ];
  const groups = groupCardsByAgent(cards, agents, []);
  return { agents, cards, groups };
};

describe('Graph view math and local layout', () => {
  it('centers a requested node at a readable scale without changing node positions', () => {
    const view = { scale: 0.28, offset: { x: 2, y: 3 }, positions: { 'agent:ceo': { x: 700, y: 240 } }, manualOffsets: {} };
    const focused = focusGraphNode(view, 'agent:ceo', { width: 520, height: 260 });
    expect(focused.scale).toBe(1);
    expect(focused.offset).toEqual({ x: -440, y: -110 });
    expect(focused.positions).toBe(view.positions);
    expect(focused.manualOffsets).toBe(view.manualOffsets);
    expect(focusGraphNode(view, 'missing', { width: 520, height: 260 })).toBe(view);
  });
  it('keeps the pointer anchor fixed while zooming and clamps zoom limits', () => {
    const view = { version: 1, scale: 1, offset: { x: 10, y: -20 }, positions: {} };
    const anchor = { x: 350, y: 210 };
    const before = screenToGraph(anchor, view);
    const zoomed = zoomGraphView(view, 1.5, anchor);
    expect(screenToGraph(anchor, zoomed)).toEqual(before);
    expect(zoomGraphView(view, 100, anchor).scale).toBe(MAX_GRAPH_ZOOM);
    expect(zoomGraphView(view, 0.001, anchor).scale).toBe(MIN_GRAPH_ZOOM);
  });

  it('converts screen drag distance to graph coordinates after zoom', () => {
    const view = { version: 1, scale: 2, offset: { x: 0, y: 0 }, positions: { node: { x: 100, y: 200 }, child: { x: 300, y: 400 } } };
    const moved = moveGraphNodes(view, ['node', 'child'], { x: 40, y: -20 });
    expect(moved.positions).toEqual({ node: { x: 120, y: 190 }, child: { x: 320, y: 390 } });
    expect(view.positions.node).toEqual({ x: 100, y: 200 });
    expect(panGraphView(view, { x: 40, y: -20 }).offset).toEqual({ x: 40, y: -20 });
  });

  it('reuses layout offsets through viewport moves and removes obsolete offsets', () => {
    const { groups } = org();
    const layout = createGraphLayout(groups, 960);
    const original = createGraphView(layout);
    const nodeId = 'card:project-card-a';
    const dragged = moveGraphNodes(original, [nodeId], { x: 60, y: -40 });
    const panned = panGraphView(dragged, { x: 240, y: -20 });
    const zoomed = zoomGraphView(panned, 1.2, { x: 400, y: 300 });
    const geometry = reconcileGraphGeometry(zoomed.manualOffsets, layout);
    expect(geometry.manualOffsets).toBe(dragged.manualOffsets);
    expect(geometry.positions[nodeId]).toEqual(dragged.positions[nodeId]);
    expect(geometry.positions.root).toEqual(layout.positions.root);
    const staleOffsets = { ...geometry.manualOffsets, 'card:removed': { x: 10, y: 20 }, root: { x: 0, y: 0 } };
    expect(reconcileGraphGeometry(staleOffsets, layout)).toEqual(geometry);
  });

  it('lays out manager relationships, card columns, and agents without cards', () => {
    const { groups } = org();
    expect(groups.map((group) => group.agent.id)).toEqual(['ceo', 'archive', 'project']);
    const layout = createGraphLayout(groups, 1000);
    expect(layout.positions['agent:ceo'].y).toBeLessThan(layout.positions['agent:archive'].y);
    expect(layout.positions['agent:archive'].y).toBeLessThan(layout.positions['card:archive-card'].y);
    expect(layout.positions['agent:ceo'].y - layout.positions.root.y - (GRAPH_NODE_SIZES.root.height + GRAPH_NODE_SIZES.coordinator.height) / 2).toBe(76);
    expect(layout.positions['agent:archive'].y - layout.positions['agent:ceo'].y - (GRAPH_NODE_SIZES.coordinator.height + GRAPH_NODE_SIZES.agent.height) / 2).toBe(76);
    expect(layout.positions['card:archive-card'].y - layout.positions['agent:archive'].y - (GRAPH_NODE_SIZES.agent.height + GRAPH_NODE_SIZES.card.height) / 2).toBe(54);
    expect(layout.positions['card:project-card-a'].x).toBe(layout.positions['card:project-card-b'].x);
    expect(layout.positions['agent:ceo']).toBeDefined();
    expect(layout.slotWidth).toBe(424);
    expect(GRAPH_NODE_SIZES.agent).toEqual({ width: 380, height: 160 });
    expect(GRAPH_NODE_SIZES.coordinator).toEqual(GRAPH_NODE_SIZES.agent);
    expect(GRAPH_NODE_SIZES.card).toEqual({ width: 360, height: 140 });
  });

  it('lays out the CEO branch and a four-card history branch without overlap, with a readable first camera', () => {
    const history = { id: 'history', name: '历史记录 Agent', managerId: null };
    const historyCards = Array.from({ length: 4 }, (_, index) => ({ id: `history-${index}`, title: `历史卡片 ${index + 1}`, responsibleAgentId: history.id, metrics: [] }));
    const groups = groupCardsByAgent([...DEFAULT_CARDS, ...historyCards], [...DEFAULT_AGENTS, history], []);
    const layout = createGraphLayout(groups, 2237);
    const rects = Object.entries(layout.positions).map(([id, point]) => {
      const size = graphNodeSize(id, groups);
      return { id, left: point.x - size.width / 2, right: point.x + size.width / 2, top: point.y - size.height / 2, bottom: point.y + size.height / 2 };
    });
    for (let left = 0; left < rects.length; left += 1) for (let right = left + 1; right < rects.length; right += 1) {
      const a = rects[left]; const b = rects[right];
      expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, `${a.id} overlaps ${b.id}`).toBe(true);
    }
    for (const group of groups) {
      const agent = rects.find((rect) => rect.id === `agent:${group.agent.id}`);
      for (const { card } of group.cards) {
        const business = rects.find((rect) => rect.id === `card:${card.id}`);
        expect(business.top - agent.bottom).toBeGreaterThanOrEqual(54);
      }
      const orderedCards = group.cards.map(({ card }) => rects.find((rect) => rect.id === `card:${card.id}`)).sort((a, b) => a.top - b.top);
      for (let index = 1; index < orderedCards.length; index += 1) expect(orderedCards[index].top - orderedCards[index - 1].bottom).toBeGreaterThanOrEqual(10);
    }
    expect(layout.positions.root.x).toBe(layout.positions['agent:dsh-workbench-default-org-v1-ceo'].x);
    expect(graphNodeSize('agent:dsh-workbench-default-org-v1-ceo', groups)).toEqual(GRAPH_NODE_SIZES.coordinator);
    const firstView = createGraphView(layout, { width: 2237, height: 1000 });
    const focusIds = ['root', 'agent:dsh-workbench-default-org-v1-ceo', 'agent:dsh-workbench-default-org-v1-archive', 'agent:dsh-workbench-default-org-v1-project-manager'];
    const focusRects = focusIds.map((id) => {
      const point = firstView.positions[id]; const size = graphNodeSize(id, groups);
      return { left: point.x * firstView.scale + firstView.offset.x - size.width * firstView.scale / 2, right: point.x * firstView.scale + firstView.offset.x + size.width * firstView.scale / 2, top: point.y * firstView.scale + firstView.offset.y - size.height * firstView.scale / 2, bottom: point.y * firstView.scale + firstView.offset.y + size.height * firstView.scale / 2 };
    });
    expect(firstView.scale).toBeLessThanOrEqual(MAX_INITIAL_GRAPH_ZOOM);
    expect(firstView.scale).toBeGreaterThan(1);
    expect(GRAPH_NODE_SIZES.coordinator.width * firstView.scale / 2237).toBeGreaterThanOrEqual(0.18);
    expect(Math.min(...focusRects.map((rect) => rect.left))).toBeGreaterThanOrEqual(0);
    expect(Math.max(...focusRects.map((rect) => rect.right))).toBeLessThanOrEqual(2237);
    expect(Math.min(...focusRects.map((rect) => rect.top))).toBeGreaterThanOrEqual(0);
    expect(Math.max(...focusRects.map((rect) => rect.bottom))).toBeLessThanOrEqual(1000);
    expect(rects.some((rect) => rect.id === 'card:history-3' && rect.bottom > layout.positions['agent:dsh-workbench-default-org-v1-ceo'].y)).toBe(true);
  });

  it('uses available space for the first fit on a large viewport', () => {
    const layout = createGraphLayout(groupCardsByAgent(DEFAULT_CARDS, DEFAULT_AGENTS, []), 1800);
    const view = createGraphView(layout, { width: 1800, height: 1200 });
    expect(view.scale).toBeGreaterThan(1);
    expect(view.scale).toBeLessThanOrEqual(MAX_GRAPH_ZOOM);
  });

  it('builds manager edges and recomputes their curves when nodes move', () => {
    const { groups } = org();
    const layout = createGraphLayout(groups, 1000);
    const edges = buildGraphEdges(groups, layout.positions);
    expect(edges.find((edge) => edge.to === 'agent:ceo').from).toBe('root');
    expect(graphAgentAccent(groups.find((group) => group.agent?.id === 'ceo'), 0, groups)).toBe('#bc8751');
    expect(edges.find((edge) => edge.to === 'agent:archive').from).toBe('agent:ceo');
    expect(edges.find((edge) => edge.to === cardNodeId({ id: 'project-card-a' })).from).toBe('agent:project');
    const moved = moveGraphNodes({ version: 1, scale: 1, offset: { x: 0, y: 0 }, positions: layout.positions }, ['agent:project'], { x: 90, y: 30 });
    expect(buildGraphEdges(groups, moved.positions).find((edge) => edge.to === 'agent:project').path).not.toBe(edges.find((edge) => edge.to === 'agent:project').path);
  });

  it('uses an explicit Agent color on its node accent and connecting edges', () => {
    const groups = groupCardsByAgent([], [{ id: 'custom-color', name: 'A', managerId: null, color: '#aabbcc' }], []);
    const layout = createGraphLayout(groups);
    expect(graphAgentAccent(groups[0], 0, groups)).toBe('#aabbcc');
    expect(buildGraphEdges(groups, layout.positions).find((edge) => edge.to === 'agent:custom-color').color).toBe('#aabbcc');
  });

  it('uses one reciprocal 72px/s timing for idle and active motion paths', () => {
    const { agents, cards, groups } = org();
    const layout = createGraphLayout(groups, 1000);
    const idleEdges = buildGraphEdges(groups, layout.positions).filter((edge) => edge.motionCycle);
    const activeGroups = groupCardsByAgent(cards, agents, [{ cardId: 'project-card-a', execution: { status: 'running' } }]);
    const activeEdges = buildGraphEdges(activeGroups, layout.positions).filter((edge) => edge.motionCycle);
    const activeById = new Map(activeEdges.map((edge) => [edge.id, edge]));

    expect(idleEdges.length).toBeGreaterThan(0);
    expect(activeEdges.map((edge) => edge.id)).toEqual(idleEdges.map((edge) => edge.id));
    for (const edge of idleEdges) {
      const active = activeById.get(edge.id);
      expect(edge.motionTravel * 72).toBeCloseTo(edge.motionLength + GRAPH_EDGE_FLOW_DASH_LENGTH, 5);
      expect(active.motionTravel).toBe(edge.motionTravel);
      expect(edge.motionBegin).toBeLessThan(0);
      expect(active.motionBegin).toBeLessThan(0);
    }
    expect(new Set(idleEdges.map((edge) => edge.motionCycle)).size).toBe(1);
    expect(buildGraphEdges(groups, layout.positions).filter((edge) => edge.kind === 'cards-trunk').every((edge) => !edge.motionCycle)).toBe(true);
  });

  it('keeps the CEO identity cyan and colors its outgoing Agent links for each receiver', () => {
    const agents = [
      { id: DEFAULT_CEO_AGENT_ID, name: 'CEO Agent', managerId: null },
      { id: 'ceo-report', name: '直属 Agent', managerId: DEFAULT_CEO_AGENT_ID },
    ];
    const groups = groupCardsByAgent([], agents, []);
    const layout = createGraphLayout(groups, 960);
    const edges = buildGraphEdges(groups, layout.positions);
    const ceoGroup = groups.find((group) => group.agent?.id === DEFAULT_CEO_AGENT_ID);
    const reportGroup = groups.find((group) => group.agent?.id === 'ceo-report');
    expect(graphAgentAccent(ceoGroup, groups.indexOf(ceoGroup), groups)).toBe('#54c4d6');
    expect(edges.find((edge) => edge.to === `agent:${DEFAULT_CEO_AGENT_ID}`).color).toBe('#54c4d6');
    expect(edges.find((edge) => edge.from === `agent:${DEFAULT_CEO_AGENT_ID}` && edge.to === 'agent:ceo-report').color)
      .toBe(graphAgentAccent(reportGroup, groups.indexOf(reportGroup), groups));
  });

  it('draws one shared card trunk per Agent and recomputes branches after card movement', () => {
    const { groups } = org();
    const layout = createGraphLayout(groups, 1000);
    const edges = buildGraphEdges(groups, layout.positions);
    const trunks = edges.filter((edge) => edge.kind === 'cards-trunk');
    const branches = edges.filter((edge) => edge.kind === 'card-branch');
    expect(trunks.map((edge) => edge.id)).toEqual(['agent:archive:cards:trunk', 'agent:project:cards:trunk']);
    expect(branches).toHaveLength(3);
    expect(trunks.find((edge) => edge.from === 'agent:archive').color).toBe(graphAgentAccent(groups[1], 1, groups));
    expect(branches.find((edge) => edge.to === 'card:project-card-a').path).toMatch(/^M .* H .*$/);
    expect(edges.filter((edge) => edge.kind === 'cards-trunk' && edge.from === 'agent:project')).toHaveLength(1);
    const projectAgent = layout.positions['agent:project'];
    const projectTrunk = trunks.find((edge) => edge.from === 'agent:project');
    expect(projectTrunk.path.startsWith(`M ${projectAgent.x - GRAPH_NODE_SIZES.agent.width / 2} ${projectAgent.y} H `)).toBe(true);
    const projectBranch = branches.find((edge) => edge.to === 'card:project-card-a');
    const projectCard = layout.positions['card:project-card-a'];
    const branchStartX = Number(projectBranch.path.split(' ')[1]);
    expect(projectBranch.path).toBe(`M ${branchStartX} ${projectCard.y - 10} Q ${branchStartX} ${projectCard.y} ${branchStartX + 10} ${projectCard.y} H ${projectCard.x - GRAPH_NODE_SIZES.card.width / 2}`);
    const projectAgentLeft = projectAgent.x - GRAPH_NODE_SIZES.agent.width / 2;
    expect(projectTrunk.path.startsWith(`M ${projectAgentLeft} ${projectAgent.y} H `)).toBe(true);
    expect(projectTrunk.motionPath).toBeUndefined();
    for (const { id } of branches.filter((edge) => edge.from === 'agent:project')) {
      const edge = branches.find((candidate) => candidate.id === id);
      const card = layout.positions[edge.to];
      expect(edge.motionPath.startsWith(`M ${projectAgentLeft} ${projectAgent.y} H `)).toBe(true);
      expect(edge.motionPath.endsWith(`H ${card.x - GRAPH_NODE_SIZES.card.width / 2 + 8}`)).toBe(true);
    }

    const moved = moveGraphNodes({ version: 1, scale: 1, offset: { x: 0, y: 0 }, positions: layout.positions }, ['card:project-card-b'], { x: 60, y: 40 });
    const movedEdges = buildGraphEdges(groups, moved.positions);
    expect(movedEdges.find((edge) => edge.id === 'agent:project:cards:trunk').path).not.toBe(trunks.find((edge) => edge.from === 'agent:project').path);
    expect(movedEdges.find((edge) => edge.to === 'card:project-card-b').path).not.toBe(branches.find((edge) => edge.to === 'card:project-card-b').path);

    const movedAboveAndLeft = moveGraphNodes({ version: 1, scale: 1, offset: { x: 0, y: 0 }, positions: layout.positions }, ['card:project-card-a', 'card:project-card-b'], { x: -450, y: -500 });
    const aboveEdges = buildGraphEdges(groups, movedAboveAndLeft.positions);
    const aboveCard = movedAboveAndLeft.positions['card:project-card-b'];
    const topCardY = Math.min(...['card:project-card-a', 'card:project-card-b'].map((id) => movedAboveAndLeft.positions[id].y));
    const aboveTrunk = aboveEdges.find((edge) => edge.id === 'agent:project:cards:trunk');
    const aboveBranch = aboveEdges.find((edge) => edge.to === 'card:project-card-b');
    const agentLeft = movedAboveAndLeft.positions['agent:project'].x - GRAPH_NODE_SIZES.agent.width / 2;
    expect(aboveTrunk.path).toContain(`M ${agentLeft} ${movedAboveAndLeft.positions['agent:project'].y} H `);
    expect(aboveTrunk.path).toContain(`V ${topCardY - 10}`);
    expect(aboveBranch.path).toContain(`H ${aboveCard.x - GRAPH_NODE_SIZES.card.width / 2}`);
    expect(aboveBranch.motionPath.startsWith(`M ${agentLeft} ${movedAboveAndLeft.positions['agent:project'].y} H `)).toBe(true);
    expect(aboveBranch.motionPath.endsWith(`H ${aboveCard.x - GRAPH_NODE_SIZES.card.width / 2 + 8}`)).toBe(true);
  });

  it('places an unassigned business card below the CEO branch without a virtual Agent or edge', () => {
    const unassignedCard = { id: 'unassigned-card', title: '开源发布核对', metrics: [] };
    const groups = groupCardsByAgent([...DEFAULT_CARDS, unassignedCard], DEFAULT_AGENTS, []);
    const layout = createGraphLayout(groups, 1215);
    const cardId = cardNodeId(unassignedCard);
    const ceoId = 'dsh-workbench-default-org-v1-ceo';
    const directReports = groups.filter((group) => group.agent?.managerId === ceoId);
    const maxReportBottom = Math.max(...directReports.map((group) => layout.positions[`agent:${group.agent.id}`].y + GRAPH_NODE_SIZES.agent.height / 2));
    const card = layout.positions[cardId];
    expect(layout.positions['agent:unassigned']).toBeUndefined();
    expect(card.y - GRAPH_NODE_SIZES.card.height / 2 - maxReportBottom).toBe(54);
    expect(card.x).toBeGreaterThan(Math.max(...directReports.map((group) => layout.positions[`agent:${group.agent.id}`].x)));
    const edges = buildGraphEdges(groups, layout.positions);
    expect(edges.some((edge) => edge.from === 'agent:unassigned' || edge.to === 'agent:unassigned' || edge.to === cardId)).toBe(false);

    const view = createGraphView(layout, { width: 1215, height: 900 });
    const cardLeft = card.x * view.scale + view.offset.x - GRAPH_NODE_SIZES.card.width * view.scale / 2;
    const cardRight = card.x * view.scale + view.offset.x + GRAPH_NODE_SIZES.card.width * view.scale / 2;
    expect(view.scale).toBeGreaterThanOrEqual(MIN_GRAPH_ZOOM);
    expect(cardLeft).toBeGreaterThanOrEqual(0);
    expect(cardRight).toBeLessThanOrEqual(1215);
  });

  it('keeps an unassigned card in view when there are no Agents', () => {
    const card = { id: 'only-unassigned', title: '待归属业务卡', metrics: [] };
    const groups = groupCardsByAgent([card], [], []);
    const layout = createGraphLayout(groups, 960);
    expect(layout.positions[cardNodeId(card)]).toBeDefined();
    expect(layout.positions['agent:unassigned']).toBeUndefined();
    expect(buildGraphEdges(groups, layout.positions)).toEqual([]);
  });

  it('marks ancestor edges active when a descendant card has a running execution', () => {
    const { agents, cards } = org();
    const handoffs = [{ cardId: 'project-card-a', execution: { status: 'running' } }];
    const groups = groupCardsByAgent(cards, agents, handoffs);
    const layout = createGraphLayout(groups, 1000);
    const edges = buildGraphEdges(groups, layout.positions);
    expect(edges.find((edge) => edge.to === 'agent:ceo').state).toBe('active');
    expect(edges.find((edge) => edge.to === 'agent:project').state).toBe('active');
    expect(edges.find((edge) => edge.to === 'card:project-card-a').state).toBe('active');
    expect(edges.find((edge) => edge.to === 'card:project-card-b').state).toBe('idle');
  });

  it('migrates v1 dragged offsets once, preserves the old key, and restores v2 unchanged', () => {
    const { groups, cards } = org();
    const oldLayout = createGraphLayout(groups, 1200, { legacy: true });
    const layout = createGraphLayout(groups, 1800);
    const workspaceBefore = structuredClone(cards);
    const legacyPositions = structuredClone(oldLayout.positions);
    legacyPositions['agent:project'] = { x: legacyPositions['agent:project'].x + 90, y: legacyPositions['agent:project'].y - 40 };
    legacyPositions['card:project-card-b'] = { x: legacyPositions['card:project-card-b'].x + 35, y: legacyPositions['card:project-card-b'].y + 50 };
    const legacyText = JSON.stringify({ version: 1, scale: 0.88, offset: { x: -30, y: 15 }, positions: legacyPositions });
    const values = new Map([[OLDEST_GRAPH_VIEW_KEY, legacyText]]);
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const loaded = readGraphView(storage, layout, { width: 1800, height: 900 });
    expect(values.get(OLDEST_GRAPH_VIEW_KEY)).toBe(legacyText);
    expect(JSON.parse(values.get(GRAPH_VIEW_KEY)).version).toBe(7);
    expect(loaded.positions.root).toEqual(layout.positions.root);
    expect(loaded.positions['agent:project'].x - layout.positions['agent:project'].x).toBeCloseTo(90 * layout.width / oldLayout.width);
    expect(loaded.positions['agent:project'].y - layout.positions['agent:project'].y).toBeCloseTo(-40 * (GRAPH_NODE_SIZES.coordinator.height + 76) / (110 + 42));
    expect(loaded.positions['card:project-card-b'].x - layout.positions['card:project-card-b'].x).toBeCloseTo(35 * layout.width / oldLayout.width);
    expect(loaded.scale).toBeLessThanOrEqual(MAX_INITIAL_GRAPH_ZOOM);
    expect(loaded.positions['card:archive-card']).toEqual(layout.positions['card:archive-card']);
    expect(readGraphView(storage, layout, { width: 1800, height: 900 })).toEqual(loaded);
    expect(cards).toEqual(workspaceBefore);

    const invalid = readGraphView({ getItem: () => JSON.stringify({ version: 2, scale: 1, offset: { x: 0, y: 0 }, positions: { root: { x: Number.NaN, y: 0 } } }) }, layout);
    expect(invalid).toEqual(createGraphView(layout));
    expect(cards).toEqual(workspaceBefore);
  });

  it('does not write on default load and handles storage write failures', () => {
    const layout = createGraphLayout([], 900);
    let writes = 0;
    const storage = { getItem: () => null, setItem: () => { writes += 1; } };
    const view = readGraphView(storage, layout);
    expect(writes).toBe(0);
    expect(view).toEqual(createGraphView(layout));
    const throwing = { setItem: () => { throw new Error('denied'); } };
    expect(writeGraphView(throwing, view)).toBe(false);
    expect(hasSavedGraphView({ getItem: (key) => key === OLDEST_GRAPH_VIEW_KEY ? JSON.stringify({ version: 1, scale: 1, offset: { x: 0, y: 0 }, positions: { root: { x: 480, y: 60 } } }) : null })).toBe(true);
    expect(hasSavedGraphView({ getItem: () => '{bad json' })).toBe(false);
  });

  it('keeps the root visible when restoring a saved camera and stores a separate trimmed root name', () => {
    const { groups } = org();
    const layout = createGraphLayout(groups, 1000);
    const saved = createGraphView(layout, { width: 1000, height: 700 });
    saved.offset = { x: -5000, y: -5000 };
    const values = new Map([[GRAPH_VIEW_KEY, JSON.stringify(saved)]]);
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const restored = readGraphView(storage, layout, { width: 1000, height: 700 });
    const rootX = layout.positions.root.x * restored.scale + restored.offset.x;
    const rootY = layout.positions.root.y * restored.scale + restored.offset.y;
    expect(rootX).toBeGreaterThanOrEqual(24);
    expect(rootY).toBeGreaterThanOrEqual(24);
    expect(restored.positions).toEqual(saved.positions);
    expect(values.get(GRAPH_VIEW_KEY)).toBe(JSON.stringify(saved));

    expect(readGraphRootName(storage)).toBe(DEFAULT_GRAPH_ROOT_NAME);
    for (const legacyName of ['工作台总览', 'AI 工作台', 'AI工作台']) {
      expect(readGraphRootName({ getItem: () => legacyName })).toBe(DEFAULT_GRAPH_ROOT_NAME);
    }
    expect(readGraphRootName({ getItem: () => '自定义组织名' })).toBe('自定义组织名');
    expect(writeGraphRootName(storage, '  我的工作台  ')).toBe(true);
    expect(values.get(GRAPH_ROOT_NAME_KEY)).toBe('我的工作台');
    expect(readGraphRootName(storage)).toBe('我的工作台');
    expect(writeGraphRootName(storage, '   ')).toBe(false);
    expect(readGraphRootName({ getItem: () => ` ${'名'.repeat(40)} ` })).toHaveLength(32);
  });

  it('rebuilds v2/v3/v4/v5 positions once for the new spacing and writes future state as v7', () => {
    const { groups } = org();
    const layout = createGraphLayout(groups, 1200);
    const outdated = createGraphView(layout, { width: 1200, height: 800 });
    outdated.positions['agent:archive'] = { x: 777, y: 888 };
    for (const [key, version] of [[PREVIOUS_GRAPH_VIEW_KEY, 5], [OLDER_GRAPH_VIEW_KEY, 4], [OLDEST_V3_GRAPH_VIEW_KEY, 3], [OLDEST_V2_GRAPH_VIEW_KEY, 2]]) {
      const oldText = JSON.stringify({ ...outdated, version });
      const values = new Map([[key, oldText]]);
      const storage = { getItem: (candidate) => values.get(candidate) ?? null, setItem: (candidate, value) => values.set(candidate, value) };
      const restored = readGraphView(storage, layout, { width: 1200, height: 800 });
      expect(restored.positions).toEqual(layout.positions);
      expect(JSON.parse(values.get(GRAPH_VIEW_KEY)).version).toBe(7);
      expect(values.get(key)).toBe(oldText);
    }
  });

  it('migrates grid-aligned v6 card rows to current order and keeps branch translation', () => {
    const cards = ['profile', 'entry', 'collab', 'rules', 'project'].map((id) => ({ card: { id }, handoff: null }));
    const groups = [{ agent: { id: 'archive', name: 'Archive', managerId: null }, cards }];
    const layout = createGraphLayout(groups, 1200);
    const savedPositions = structuredClone(layout.positions);
    const agentId = 'agent:archive';
    const branchDelta = { x: 25, y: 40 };
    savedPositions[agentId] = { x: savedPositions[agentId].x + branchDelta.x, y: savedPositions[agentId].y + branchDelta.y };
    const cardIds = cards.map(({ card }) => cardNodeId(card));
    const firstY = layout.positions[cardIds[0]].y + branchDelta.y;
    for (const [index, slot] of [0, 1, 0, 3, 4].entries()) {
      savedPositions[cardIds[index]] = { x: layout.positions[cardIds[index]].x + branchDelta.x, y: firstY + slot * 150 };
    }
    const oldText = JSON.stringify({ version: 6, scale: 0.9, offset: { x: 25, y: 30 }, positions: savedPositions });
    const values = new Map([[LEGACY_GRAPH_VIEW_KEY, oldText]]);
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const restored = readGraphView(storage, layout, { width: 1800, height: 1200 });

    expect(cardIds.map((id) => restored.positions[id].y)).toEqual(cardIds.map((id) => layout.positions[id].y + branchDelta.y));
    expect(new Set(cardIds.map((id) => restored.positions[id].y)).size).toBe(cardIds.length);
    expect(restored.positions[agentId]).toEqual(savedPositions[agentId]);
    expect(restored.offset).toEqual({ x: 25, y: 30 });
    expect(JSON.parse(values.get(GRAPH_VIEW_KEY)).version).toBe(7);
    expect(values.get(LEGACY_GRAPH_VIEW_KEY)).toBe(oldText);
  });

  it('reconciles automatic rows after membership order changes while retaining explicit drag offsets', () => {
    const { groups } = org();
    const layout = createGraphLayout(groups, 1200);
    const view = createGraphView(layout);
    const moved = moveGraphNodes(view, ['card:project-card-b'], { x: 40 * view.scale, y: 70 * view.scale });
    const values = new Map();
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    writeGraphView(storage, moved);
    const reorderedGroups = groups.map((group) => ({
      ...group,
      cards: [...group.cards].reverse(),
    }));
    const reorderedLayout = createGraphLayout(reorderedGroups, 1200);
    const restored = readGraphView(storage, reorderedLayout, { width: 1800, height: 1200 });

    expect(restored.positions['card:project-card-a']).toEqual(reorderedLayout.positions['card:project-card-a']);
    expect(restored.positions['card:project-card-b']).toEqual({
      x: reorderedLayout.positions['card:project-card-b'].x + 40,
      y: reorderedLayout.positions['card:project-card-b'].y + 70,
    });
  });

  it('waits for real measured size before loading or migrating a saved view', () => {
    expect(shouldInitializeGraphView({ hasGroups: true, measuredViewport: false, loaded: false })).toBe(false);
    expect(shouldInitializeGraphView({ hasGroups: false, measuredViewport: true, loaded: false })).toBe(false);
    expect(shouldInitializeGraphView({ hasGroups: true, measuredViewport: true, loaded: false })).toBe(true);
    expect(shouldInitializeGraphView({ hasGroups: true, measuredViewport: true, loaded: true })).toBe(false);
  });

  it('fits the first measured viewport once but respects saved or user-adjusted views', () => {
    expect(shouldFitMeasuredGraphView({ measured: true, hasSavedView: false, userInteracted: false, alreadyFitted: false })).toBe(true);
    expect(shouldFitMeasuredGraphView({ measured: true, hasSavedView: true, userInteracted: false, alreadyFitted: false })).toBe(false);
    expect(shouldFitMeasuredGraphView({ measured: true, hasSavedView: false, userInteracted: true, alreadyFitted: false })).toBe(false);
    expect(shouldFitMeasuredGraphView({ measured: true, hasSavedView: false, userInteracted: false, alreadyFitted: true })).toBe(false);
  });

  it('preserves status meaning and distinguishes a click from a node drag', () => {
    expect(graphStatusKind('running')).toBe('active');
    expect(graphStatusKind('failed')).toBe('warning');
    expect(graphStatusKind('interrupted')).toBe('warning');
    expect(graphStatusKind('completed')).toBe('idle');
    expect(dragThresholdPassed({ x: 10, y: 10 }, { x: 12, y: 12 })).toBe(false);
    expect(dragThresholdPassed({ x: 10, y: 10 }, { x: 14, y: 10 })).toBe(true);
  });

  it('fits and resets the view without changing business records', () => {
    const { groups, cards } = org();
    const before = structuredClone(cards);
    const layout = createGraphLayout(groups, 1200);
    const view = createGraphView(layout, { width: 800 });
    expect(fitGraphView(view, layout, { width: 800, height: 520 }).scale).toBeGreaterThan(0);
    expect(resetGraphZoom({ ...view, scale: 1.3 }, layout, { width: 800 }).scale).toBe(1);
    expect(resetGraphView(layout, { width: 800 }).positions).toEqual(layout.positions);
    expect(cards).toEqual(before);
  });

  it('explicitly fits a short viewport below the normal zoom floor and persists that view', () => {
    const { groups } = org();
    const viewport = { width: 620, height: 260 };
    const layout = createGraphLayout(groups, 1200);
    const original = createGraphView(layout, viewport);
    const fitted = fitGraphView(original, layout, viewport);
    expect(fitted.scale).toBeLessThan(MIN_GRAPH_ZOOM);
    expect(fitted.positions).toBe(original.positions);
    const anchor = { x: 200, y: 100 };
    expect(zoomGraphView(fitted, 1 / 1.15, anchor).scale).toBe(fitted.scale);
    expect(zoomGraphView(fitted, 1.15, anchor).scale).toBeCloseTo(fitted.scale * 1.15);
    const values = new Map(), storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    writeGraphView(storage, fitted);
    expect(readGraphView(storage, layout, viewport)).toEqual(fitted);
  });

  it('fits the current node bounds after a node was dragged far from its default layout', () => {
    const { groups } = org();
    const layout = createGraphLayout(groups, 1000);
    const view = createGraphView(layout, { width: 800 });
    const dragged = moveGraphNodes(view, ['card:project-card-b'], { x: 420, y: 250 });
    const fitted = fitGraphView(dragged, layout, { width: 2200, height: 1200 });
    const positions = Object.values(fitted.positions).map((point) => ({
      x: point.x * fitted.scale + fitted.offset.x,
      y: point.y * fitted.scale + fitted.offset.y,
    }));
    expect(Math.min(...positions.map((point) => point.x))).toBeGreaterThanOrEqual(0);
    expect(Math.max(...positions.map((point) => point.x))).toBeLessThan(2200);
    expect(Math.min(...positions.map((point) => point.y))).toBeGreaterThanOrEqual(0);
    expect(Math.max(...positions.map((point) => point.y))).toBeLessThan(1200);
  });

  it('registers a non-passive wheel handler only on the canvas and cleans it up', () => {
    const listeners = new Map();
    let addedOptions;
    let removed;
    const stage = {
      addEventListener(type, listener, options) { listeners.set(type, listener); addedOptions = options; },
      removeEventListener(type, listener, options) { removed = { type, listener, options }; listeners.delete(type); },
    };
    let prevented = 0;
    let received = 0;
    const cleanup = attachGraphWheel(stage, () => { received += 1; });
    expect(addedOptions).toEqual({ passive: false });
    listeners.get('wheel')({ preventDefault() { prevented += 1; } });
    expect([prevented, received]).toEqual([1, 1]);
    cleanup();
    expect(removed).toEqual({ type: 'wheel', listener: expect.any(Function), options: { passive: false } });
    expect(listeners.size).toBe(0);
    expect(GRAPH_VIEW_KEY).toBe('dsh-workbench:graph-view:v7');
    expect(LEGACY_GRAPH_VIEW_KEY).toBe('dsh-workbench:graph-view:v6');
    expect(PREVIOUS_GRAPH_VIEW_KEY).toBe('dsh-workbench:graph-view:v5');
    expect(OLDER_GRAPH_VIEW_KEY).toBe('dsh-workbench:graph-view:v4');
    expect(OLDEST_V2_GRAPH_VIEW_KEY).toBe('dsh-workbench:graph-view:v2');
    expect(OLDEST_GRAPH_VIEW_KEY).toBe('dsh-workbench:graph-view:v1');
  });
});
