import { ACTIVE_PROJECT_NAME, DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';

export const GRAPH_VIEW_KEY = 'dsh-workbench:graph-view:v7';
export const LEGACY_GRAPH_VIEW_KEY = 'dsh-workbench:graph-view:v6';
export const PREVIOUS_GRAPH_VIEW_KEY = 'dsh-workbench:graph-view:v5';
export const OLDER_GRAPH_VIEW_KEY = 'dsh-workbench:graph-view:v4';
export const OLDEST_V3_GRAPH_VIEW_KEY = 'dsh-workbench:graph-view:v3';
export const OLDEST_V2_GRAPH_VIEW_KEY = 'dsh-workbench:graph-view:v2';
export const OLDEST_GRAPH_VIEW_KEY = 'dsh-workbench:graph-view:v1';
export const GRAPH_ROOT_NAME_KEY = 'dsh-workbench:graph-root-name:v1';
export const DEFAULT_GRAPH_ROOT_NAME = ACTIVE_PROJECT_NAME;
const LEGACY_GRAPH_ROOT_NAMES = new Set(['工作台总览', 'AI 工作台', 'AI工作台']);
export const MAX_GRAPH_ROOT_NAME_LENGTH = 32;
export const GRAPH_VIEW_VERSION = 7;
export const MIN_GRAPH_ZOOM = 0.55;
export const MAX_GRAPH_ZOOM = 1.6;
export const MAX_INITIAL_GRAPH_ZOOM = 1.12;
export const GRAPH_NODE_SIZES = Object.freeze({
  root: Object.freeze({ width: 460, height: 124 }),
  coordinator: Object.freeze({ width: 380, height: 160 }),
  agent: Object.freeze({ width: 380, height: 160 }),
  card: Object.freeze({ width: 360, height: 140 }),
});
const LEGACY_GRAPH_NODE_SIZES = Object.freeze({
  root: Object.freeze({ width: 280, height: 104 }),
  agent: Object.freeze({ width: 280, height: 110 }),
  card: Object.freeze({ width: 282, height: 128 }),
});
const ROOT_AGENT_GAP = 76;
const AGENT_CARD_GAP = 54;
const CARD_GAP = 10;
const CARD_BRANCH_RADIUS = 10;
const CARD_MOTION_INSET = 8;
const EDGE_MOTION_SPEED = 72;
export const GRAPH_EDGE_FLOW_DASH_LENGTH = 30;
const EDGE_MOTION_WAIT = 0.8;
const GRAPH_MOTION_MARGIN = 96;
const AGENT_LEVEL_GAP = 76;
const GRAPH_SLOT_WIDTH = 424;
const AGENT_PALETTE = ['#e5a35d', '#63c6d8', '#7bc892', '#df82ac', '#9f91e2'];

export function createGraphLayout(groups, viewportWidth = 1200, { legacy = false } = {}) {
  const { roots, nodes } = graphTree(groups);
  const sizes = legacy ? LEGACY_GRAPH_NODE_SIZES : GRAPH_NODE_SIZES;
  const weight = (node) => {
    node.weight = Math.max(1, (node.group.cards.length ? 1 : 0) + node.children.reduce((sum, child) => sum + weight(child), 0));
    return node.weight;
  };
  const totalSlots = roots.reduce((sum, node) => sum + weight(node), 0);
  const slotWidth = legacy ? 330 : GRAPH_SLOT_WIDTH;
  const width = Math.max(960, viewportWidth, totalSlots * slotWidth);
  const primaryRoot = roots.filter((node) => node.group.agent).sort((a, b) => b.weight - a.weight)[0] ?? null;
  const centerX = (node) => width * (node.startSlot + node.weight / 2) / Math.max(1, totalSlots);
  let nextSlot = 0;
  for (const root of roots) {
    root.startSlot = nextSlot;
    nextSlot += root.weight;
  }
  const rootCenterY = sizes.root.height / 2 + 8;
  const positions = { root: { x: legacy || !primaryRoot ? width / 2 : centerX(primaryRoot), y: rootCenterY } };
  let maxY = sizes.root.height / 2;
  const place = (node, startSlot, parent) => {
    node.startSlot = startSlot;
    const centerX = width * (startSlot + node.weight / 2) / Math.max(1, totalSlots);
    const size = legacy ? sizes.agent : graphNodeSize(node.id, groups);
    const gap = legacy ? parent.id === 'root' ? 24 : 42 : parent.id === 'root' ? ROOT_AGENT_GAP : AGENT_LEVEL_GAP;
    const y = parent.position.y + parent.size.height / 2 + gap + size.height / 2;
    const position = { x: centerX, y };
    if (node.group.agent || legacy) positions[node.id] = position;
    if (node.group.cards.length) {
      const cardX = width * (startSlot + 0.5) / Math.max(1, totalSlots);
      const unassignedCardY = node.group.agent || legacy ? null : (() => {
        const parentPosition = primaryRoot ? positions[primaryRoot.id] : positions.root;
        const parentSize = primaryRoot ? graphNodeSize(primaryRoot.id, groups) : sizes.root;
        const childrenBottom = primaryRoot?.children.reduce((bottom, child) => {
          const childPosition = positions[child.id];
          return childPosition ? Math.max(bottom, childPosition.y + graphNodeSize(child.id, groups).height / 2) : bottom;
        }, parentPosition.y + parentSize.height / 2) ?? parentPosition.y + parentSize.height / 2;
        return childrenBottom + AGENT_CARD_GAP + sizes.card.height / 2;
      })();
      node.group.cards.forEach(({ card }, cardIndex) => {
        const cardGap = legacy ? 24 : AGENT_CARD_GAP;
        const cardStep = sizes.card.height + (legacy ? 24 : CARD_GAP);
        const cardY = unassignedCardY === null
          ? y + size.height / 2 + cardGap + sizes.card.height / 2 + cardIndex * cardStep
          : unassignedCardY + cardIndex * cardStep;
        positions[cardNodeId(card)] = { x: cardX, y: cardY };
        maxY = Math.max(maxY, cardY + sizes.card.height / 2);
      });
    } else {
      maxY = Math.max(maxY, y + size.height / 2);
    }
    let nextSlot = startSlot + (node.group.cards.length ? 1 : 0);
    for (const child of node.children) {
      place(child, nextSlot, { id: node.id, position, size });
      nextSlot += child.weight;
    }
  };
  for (const root of roots) {
    place(root, root.startSlot, { id: 'root', position: positions.root, size: sizes.root });
  }
  return { width, height: Math.max(620, maxY + 48), positions, nodes, groups, primaryRootId: primaryRoot?.id ?? null, slotWidth };
}

export function agentNodeId(agent) {
  return agent ? `agent:${agent.id}` : 'agent:unassigned';
}

export function cardNodeId(card) {
  return `card:${card.id}`;
}

export function graphNodeSize(nodeId, groups) {
  if (nodeId === 'root') return GRAPH_NODE_SIZES.root;
  if (nodeId.startsWith('card:')) return GRAPH_NODE_SIZES.card;
  const agentId = nodeId.startsWith('agent:') ? nodeId.slice(6) : '';
  const hasDirectReports = groups.some((group) => group.agent?.managerId === agentId);
  return hasDirectReports ? GRAPH_NODE_SIZES.coordinator : GRAPH_NODE_SIZES.agent;
}

export function graphAgentAccent(group, index, groups) {
  const directReports = group.agent && groups.some((child) => child.agent?.managerId === group.agent.id);
  if (group.agent?.color) return group.agent.color;
  if (group.agent?.id === DEFAULT_CEO_AGENT_ID) return '#54c4d6';
  return !group.agent || !group.agent.managerId ? '#bc8751'
    : directReports ? '#55bdd0' : AGENT_PALETTE[(index + 1) % AGENT_PALETTE.length];
}

export function buildGraphEdges(groups, positions) {
  const readState = graphEdgeStateReader(groups);
  return buildGraphEdgeGeometry(groups, positions).map((edge) => ({ ...edge, state: readState(edge) }));
}

export function graphEdgeStateReader(groups) {
  const states = new Map();
  for (const group of groups) {
    if (!group.agent) continue;
    const statuses = branchExecutionStatuses(group, groups);
    const status = statuses.some((value) => value === 'starting' || value === 'running') ? 'running'
      : statuses.find((value) => value === 'failed' || value === 'interrupted');
    states.set(agentNodeId(group.agent), graphStatusKind(status));
    for (const { card, handoff } of group.cards) states.set(cardNodeId(card), graphStatusKind(handoff?.execution?.status));
  }
  return (edge) => states.get(edge.kind === 'cards-trunk' ? edge.from : edge.to) ?? 'idle';
}

export function buildGraphEdgeGeometry(groups, positions) {
  const edges = [];
  const agentIds = new Set(groups.filter((group) => group.agent).map((group) => group.agent.id));
  groups.forEach((group, index) => {
    if (!group.agent) return;
    const color = graphAgentAccent(group, index, groups);
    const agentId = agentNodeId(group.agent);
    const agent = positions[agentId];
    const parentId = group.agent?.managerId && agentIds.has(group.agent.managerId) ? agentNodeId({ id: group.agent.managerId }) : 'root';
    const parent = positions[parentId];
    if (agent && parent) {
      const parentGroup = groups.find((candidate) => candidate.agent?.id === group.agent.managerId);
      const edgeColor = parentGroup && group.agent.managerId !== DEFAULT_CEO_AGENT_ID
        ? graphAgentAccent(parentGroup, groups.indexOf(parentGroup), groups) : color;
      const path = connectionPath(parent, agent, graphNodeSize(parentId, groups).height, graphNodeSize(agentId, groups).height);
      const source = { x: parent.x, y: parent.y + graphNodeSize(parentId, groups).height / 2 };
      const target = { x: agent.x, y: agent.y - graphNodeSize(agentId, groups).height / 2 };
      const controlY = source.y + (target.y - source.y) * 0.5;
      edges.push({
        id: `${parentId}:${agentId}`, from: parentId, to: agentId, color: edgeColor, path,
        motionPath: path,
        motionBounds: { left: Math.min(source.x, target.x), right: Math.max(source.x, target.x),
          top: Math.min(source.y, target.y), bottom: Math.max(source.y, target.y) },
        motionLength: cubicLength(source, { x: source.x, y: controlY }, { x: target.x, y: controlY }, target),
      });
    }
    const cards = group.cards.map(({ card }) => ({ nodeId: cardNodeId(card), target: positions[cardNodeId(card)] }))
      .filter(({ target }) => target);
    if (!agent || !cards.length) return;
    const agentSize = graphNodeSize(agentId, groups);
    const cardSize = GRAPH_NODE_SIZES.card;
    const sourceX = agent.x - agentSize.width / 2;
    const sourceY = agent.y;
    const trunkX = Math.min(sourceX, ...cards.map(({ target }) => target.x - cardSize.width / 2)) - 14;
    const cardEntries = cards.map(({ target }) => target.y - CARD_BRANCH_RADIUS);
    const agentTurnX = trunkX + CARD_BRANCH_RADIUS;
    const agentTurnY = sourceY + (cards.some(({ target }) => target.y - CARD_BRANCH_RADIUS > sourceY) ? CARD_BRANCH_RADIUS : -CARD_BRANCH_RADIUS);
    const trunkTop = Math.min(agentTurnY, ...cardEntries);
    const trunkBottom = Math.max(agentTurnY, ...cardEntries);
    const trunkPath = `M ${sourceX} ${sourceY} H ${agentTurnX} Q ${trunkX} ${sourceY} ${trunkX} ${agentTurnY} V ${trunkTop} V ${trunkBottom}`;
    edges.push({
      id: `${agentId}:cards:trunk`, from: agentId, to: `cards:${agentId}`, color,
      kind: 'cards-trunk',
      path: trunkPath,
    });
    const agentCurveLength = quadraticLength({ x: agentTurnX, y: sourceY }, { x: trunkX, y: sourceY }, { x: trunkX, y: agentTurnY });
    for (const { nodeId, target } of cards) {
      const targetEntry = target.y - CARD_BRANCH_RADIUS;
      const cardLeft = target.x - cardSize.width / 2;
      const path = `M ${trunkX} ${targetEntry} Q ${trunkX} ${target.y} ${trunkX + CARD_BRANCH_RADIUS} ${target.y} H ${cardLeft}`;
      const motionPath = `M ${sourceX} ${sourceY} H ${agentTurnX} Q ${trunkX} ${sourceY} ${trunkX} ${agentTurnY} V ${targetEntry} Q ${trunkX} ${target.y} ${trunkX + CARD_BRANCH_RADIUS} ${target.y} H ${cardLeft + CARD_MOTION_INSET}`;
      const cardCurveLength = quadraticLength({ x: trunkX, y: targetEntry }, { x: trunkX, y: target.y }, { x: trunkX + CARD_BRANCH_RADIUS, y: target.y });
      const motionLength = Math.abs(sourceX - agentTurnX) + agentCurveLength + Math.abs(targetEntry - agentTurnY) + cardCurveLength + Math.abs(cardLeft + CARD_MOTION_INSET - (trunkX + CARD_BRANCH_RADIUS));
      edges.push({
        id: `${agentId}:${nodeId}`, from: agentId, to: nodeId, color,
        kind: 'card-branch',
        // 卡片分支共用长主干。按各自的末段判断动效范围，主干与分支底线始终保留。
        motionBounds: { left: Math.min(trunkX, cardLeft + CARD_MOTION_INSET),
          right: Math.max(trunkX + CARD_BRANCH_RADIUS, cardLeft + CARD_MOTION_INSET), top: targetEntry, bottom: target.y },
        path, motionPath, motionLength,
      });
    }
  });
  return assignEdgeMotionTiming(edges);
}

function assignEdgeMotionTiming(edges) {
  const animated = edges.filter((edge) => edge.kind !== 'cards-trunk' && edge.motionLength > 0);
  if (!animated.length) return edges;
  const cycle = Math.max(...animated.map((edge) => (edge.motionLength + GRAPH_EDGE_FLOW_DASH_LENGTH) / EDGE_MOTION_SPEED)) + EDGE_MOTION_WAIT;
  const phaseStep = cycle / animated.length;
  let index = 0;
  for (const edge of animated) {
    const travel = (edge.motionLength + GRAPH_EDGE_FLOW_DASH_LENGTH) / EDGE_MOTION_SPEED;
    edge.motionCycle = cycle;
    edge.motionTravel = travel;
    edge.motionKeyTime = travel / cycle;
    edge.motionBegin = phaseStep * index++ - cycle;
  }
  return edges;
}

function quadraticLength(start, control, end) {
  let length = 0;
  let previous = start;
  for (let step = 1; step <= 12; step += 1) {
    const t = step / 12;
    const inverse = 1 - t;
    const point = {
      x: inverse * inverse * start.x + 2 * inverse * t * control.x + t * t * end.x,
      y: inverse * inverse * start.y + 2 * inverse * t * control.y + t * t * end.y,
    };
    length += Math.hypot(point.x - previous.x, point.y - previous.y);
    previous = point;
  }
  return length;
}

function cubicLength(start, control1, control2, end) {
  let length = 0;
  let previous = start;
  for (let step = 1; step <= 20; step += 1) {
    const t = step / 20;
    const inverse = 1 - t;
    const point = {
      x: inverse ** 3 * start.x + 3 * inverse ** 2 * t * control1.x + 3 * inverse * t ** 2 * control2.x + t ** 3 * end.x,
      y: inverse ** 3 * start.y + 3 * inverse ** 2 * t * control1.y + 3 * inverse * t ** 2 * control2.y + t ** 3 * end.y,
    };
    length += Math.hypot(point.x - previous.x, point.y - previous.y);
    previous = point;
  }
  return length;
}

export function createGraphView(layout, viewport = { width: 960, height: 640 }) {
  return createBranchFocusView(layout, viewport);
}

export function createBranchFocusView(layout, viewport, positions = layout.positions) {
  const focusIds = ['root'];
  const primary = layout.nodes.get(layout.primaryRootId);
  if (primary) {
    focusIds.push(primary.id, ...primary.children.map((node) => node.id));
  }
  const firstUnassignedCard = layout.groups.find((group) => !group.agent)?.cards[0]?.card;
  if (firstUnassignedCard) {
    const unassignedCardId = cardNodeId(firstUnassignedCard);
    const candidateBounds = graphBounds(positions, layout, [...focusIds, unassignedCardId]);
    const candidateWidth = candidateBounds.right - candidateBounds.left;
    const candidateHeight = candidateBounds.bottom - candidateBounds.top;
    if (candidateWidth * MIN_GRAPH_ZOOM <= viewport.width - 80
      && candidateHeight * MIN_GRAPH_ZOOM <= viewport.height - 40) focusIds.push(unassignedCardId);
  }
  const bounds = graphBounds(positions, layout, focusIds);
  const width = Math.max(1, bounds.right - bounds.left);
  const height = Math.max(1, bounds.bottom - bounds.top);
  const scale = clampZoom(Math.min(MAX_INITIAL_GRAPH_ZOOM, Math.max(1, viewport.width - 80) / width,
    viewport.height ? Math.max(1, viewport.height - 96) / height : MAX_INITIAL_GRAPH_ZOOM));
  const centerX = (bounds.left + bounds.right) / 2;
  return {
    version: GRAPH_VIEW_VERSION,
    scale,
    offset: {
      x: viewport.width / 2 - centerX * scale,
      y: 40 - bounds.top * scale,
    },
    positions: structuredClone(positions),
    manualOffsets: {},
  };
}

export function reconcileGraphGeometry(offsets, layout) {
  const positions = { ...layout.positions };
  const manualOffsets = {};
  const entries = Object.entries(offsets ?? {});
  for (const [id, offset] of entries) {
    if (!Object.hasOwn(positions, id) || !isPoint(offset) || (offset.x === 0 && offset.y === 0)) continue;
    positions[id] = { x: positions[id].x + offset.x, y: positions[id].y + offset.y };
    manualOffsets[id] = { x: offset.x, y: offset.y };
  }
  return { positions, manualOffsets: offsets && entries.length === Object.keys(manualOffsets).length ? offsets : manualOffsets };
}

export function reconcileGraphView(view, layout) {
  return {
    version: GRAPH_VIEW_VERSION,
    scale: normalizeGraphScale(view?.scale),
    offset: isPoint(view?.offset) ? { x: view.offset.x, y: view.offset.y } : { x: 0, y: 24 },
    ...reconcileGraphGeometry(view?.manualOffsets, layout),
  };
}

export function readGraphView(storage, layout, viewport = { width: 960, height: 640 }) {
  const fallback = () => createGraphView(layout, viewport);
  try {
    const serialized = storage?.getItem(GRAPH_VIEW_KEY);
    if (serialized) {
      const value = JSON.parse(serialized);
      if (isValidStoredView(value)) return keepGraphRootVisible(reconcileGraphView(value, layout), layout, viewport);
    }
    const previousV6 = storage?.getItem(LEGACY_GRAPH_VIEW_KEY);
    if (previousV6) {
      const value = JSON.parse(previousV6);
      if (isValidStoredView(value, 6)) {
        const migrated = migrateV6GraphView(value, layout);
        writeGraphView(storage, migrated);
        return keepGraphRootVisible(migrated, layout, viewport);
      }
    }
    const resetPreviousLayout = (key, version) => {
      const serialized = storage?.getItem(key);
      if (!serialized) return null;
      const previous = JSON.parse(serialized);
      if (isValidStoredView(previous, version)) {
        const refreshed = fallback();
        writeGraphView(storage, refreshed);
        return refreshed;
      }
      return null;
    };
    const migratedV5 = resetPreviousLayout(PREVIOUS_GRAPH_VIEW_KEY, 5);
    if (migratedV5) return migratedV5;
    const migratedV4 = resetPreviousLayout(OLDER_GRAPH_VIEW_KEY, 4);
    if (migratedV4) return migratedV4;
    const migratedV3 = resetPreviousLayout(OLDEST_V3_GRAPH_VIEW_KEY, 3);
    if (migratedV3) return migratedV3;
    const migratedV2 = resetPreviousLayout(OLDEST_V2_GRAPH_VIEW_KEY, 2);
    if (migratedV2) return migratedV2;
    const oldestSerialized = storage?.getItem(OLDEST_GRAPH_VIEW_KEY);
    if (!oldestSerialized) return fallback();
    const oldest = JSON.parse(oldestSerialized);
    if (!isValidStoredView(oldest, 1) || !isPoint(oldest.positions.root)) return fallback();
    const migrated = migrateLegacyGraphView(oldest, layout, viewport);
    writeGraphView(storage, migrated);
    return migrated;
  } catch {
    return fallback();
  }
}

export function readGraphRootName(storage) {
  try {
    const name = storage?.getItem(GRAPH_ROOT_NAME_KEY)?.trim();
    return name && !LEGACY_GRAPH_ROOT_NAMES.has(name) ? name.slice(0, MAX_GRAPH_ROOT_NAME_LENGTH) : DEFAULT_GRAPH_ROOT_NAME;
  } catch {
    return DEFAULT_GRAPH_ROOT_NAME;
  }
}

export function writeGraphRootName(storage, value) {
  const name = typeof value === 'string' ? value.trim().slice(0, MAX_GRAPH_ROOT_NAME_LENGTH) : '';
  if (!name) return false;
  try {
    storage?.setItem(GRAPH_ROOT_NAME_KEY, name);
    return Boolean(storage);
  } catch {
    return false;
  }
}

function keepGraphRootVisible(view, layout, viewport) {
  const bounds = graphBounds(view.positions, layout);
  if (bounds.left * view.scale + view.offset.x >= 0
    && bounds.right * view.scale + view.offset.x <= viewport.width
    && bounds.top * view.scale + view.offset.y >= 0
    && bounds.bottom * view.scale + view.offset.y <= viewport.height) return view;
  const root = view.positions.root ?? layout.positions.root;
  const size = GRAPH_NODE_SIZES.root;
  const padding = 24;
  const scale = Math.min(view.scale, Math.max(MIN_GRAPH_ZOOM, (viewport.width - padding * 2) / size.width));
  const halfWidth = size.width * scale / 2;
  const halfHeight = size.height * scale / 2;
  const minX = padding + halfWidth - root.x * scale;
  const maxX = viewport.width - padding - halfWidth - root.x * scale;
  const minY = padding + halfHeight - root.y * scale;
  const maxY = viewport.height - padding - halfHeight - root.y * scale;
  return {
    ...view,
    scale,
    offset: {
      x: Math.min(maxX, Math.max(minX, view.offset.x)),
      y: Math.min(maxY, Math.max(minY, view.offset.y)),
    },
  };
}

export function hasSavedGraphView(storage) {
  try {
    const serialized = storage?.getItem(GRAPH_VIEW_KEY);
    if (serialized && isValidStoredView(JSON.parse(serialized))) return true;
    const legacy = storage?.getItem(LEGACY_GRAPH_VIEW_KEY);
    if (legacy && isValidStoredView(JSON.parse(legacy), 6)) return true;
    const previous = storage?.getItem(PREVIOUS_GRAPH_VIEW_KEY);
    if (previous && isValidStoredView(JSON.parse(previous), 5)) return true;
    const older = storage?.getItem(OLDER_GRAPH_VIEW_KEY);
    if (older && isValidStoredView(JSON.parse(older), 4)) return true;
    const oldestV3 = storage?.getItem(OLDEST_V3_GRAPH_VIEW_KEY);
    if (oldestV3 && isValidStoredView(JSON.parse(oldestV3), 3)) return true;
    const oldestV2 = storage?.getItem(OLDEST_V2_GRAPH_VIEW_KEY);
    if (oldestV2 && isValidStoredView(JSON.parse(oldestV2), 2)) return true;
    const oldest = storage?.getItem(OLDEST_GRAPH_VIEW_KEY);
    return Boolean(oldest && isValidStoredView(JSON.parse(oldest), 1));
  } catch {
    return false;
  }
}

export function shouldFitMeasuredGraphView({ measured, hasSavedView, userInteracted, alreadyFitted }) {
  return Boolean(measured && !hasSavedView && !userInteracted && !alreadyFitted);
}

export function shouldInitializeGraphView({ hasGroups, measuredViewport, loaded }) {
  return Boolean(hasGroups && measuredViewport && !loaded);
}

export function writeGraphView(storage, view) {
  try {
    const manualOffsets = Object.fromEntries(Object.entries(view.manualOffsets ?? {})
      .filter(([, point]) => isPoint(point) && (point.x !== 0 || point.y !== 0)));
    storage?.setItem(GRAPH_VIEW_KEY, JSON.stringify({
      version: GRAPH_VIEW_VERSION,
      scale: view.scale,
      offset: view.offset,
      manualOffsets,
    }));
    return Boolean(storage);
  } catch {
    return false;
  }
}

export function migrateLegacyGraphView(legacy, layout, viewport) {
  const oldWidth = Math.max(960, legacy.positions.root.x * 2);
  const oldLayout = createGraphLayout(layout.groups, oldWidth, { legacy: true });
  const scaleX = layout.width / oldLayout.width;
  const scaleY = (GRAPH_NODE_SIZES.coordinator.height + AGENT_LEVEL_GAP)
    / (LEGACY_GRAPH_NODE_SIZES.agent.height + 42);
  const manualOffsets = {};
  for (const [id, oldPoint] of Object.entries(legacy.positions)) {
    const oldBase = oldLayout.positions[id];
    const newBase = layout.positions[id];
    if (!oldBase || !newBase || id === 'root' || !isPoint(oldPoint)) continue;
    manualOffsets[id] = {
      x: (oldPoint.x - oldBase.x) * scaleX,
      y: (oldPoint.y - oldBase.y) * scaleY,
    };
  }
  const positions = { ...layout.positions };
  for (const [id, delta] of Object.entries(manualOffsets)) {
    positions[id] = { x: positions[id].x + delta.x, y: positions[id].y + delta.y };
  }
  return reconcileGraphView({ ...createBranchFocusView(layout, viewport, positions), manualOffsets }, layout);
}

function migrateV6GraphView(previous, layout) {
  const manualOffsets = {};
  for (const [id, point] of Object.entries(previous.positions)) {
    const base = layout.positions[id];
    if (base && isPoint(point)) manualOffsets[id] = { x: point.x - base.x, y: point.y - base.y };
  }
  for (const group of layout.groups) {
    if (!group.cards.length) continue;
    const ownerId = agentNodeId(group.agent);
    const ownerBase = layout.positions[ownerId] ?? layout.positions.root;
    const ownerSaved = previous.positions[ownerId] ?? previous.positions.root ?? ownerBase;
    const ownerDelta = { x: ownerSaved.x - ownerBase.x, y: ownerSaved.y - ownerBase.y };
    const firstCard = group.cards[0].card;
    const firstId = cardNodeId(firstCard);
    const firstBase = layout.positions[firstId];
    if (!firstBase) continue;
    const x = firstBase.x + ownerDelta.x;
    const y = firstBase.y + ownerDelta.y;
    for (const { card } of group.cards) {
      const id = cardNodeId(card);
      const point = previous.positions[id];
      if (!point) continue;
      const cardBase = layout.positions[id];
      if (!cardBase) continue;
      const step = GRAPH_NODE_SIZES.card.height + CARD_GAP;
      const slot = Math.round((point.y - y) / step);
      const onGrid = Math.abs(point.x - x) <= 1 && slot >= 0 && Math.abs(point.y - (y + slot * step)) <= 1;
      manualOffsets[id] = onGrid ? { ...ownerDelta } : { x: point.x - cardBase.x, y: point.y - cardBase.y };
    }
  }
  return reconcileGraphView({
    version: GRAPH_VIEW_VERSION,
    scale: normalizeGraphScale(previous.scale),
    offset: { ...previous.offset },
    manualOffsets,
  }, layout);
}

export function zoomGraphView(view, factor, anchor) {
  // Below the usual floor (explicit Fit), zoom-in stays incremental and
  // zoom-out never paradoxically zooms in.
  const manualFloor = Math.min(MIN_GRAPH_ZOOM, view.scale);
  const scale = Math.min(MAX_GRAPH_ZOOM, Math.max(manualFloor, view.scale * factor));
  const ratio = scale / view.scale;
  return {
    ...view,
    scale,
    offset: {
      x: anchor.x - (anchor.x - view.offset.x) * ratio,
      y: anchor.y - (anchor.y - view.offset.y) * ratio,
    },
  };
}

export function focusGraphNode(view, nodeId, viewport, scale = 1) {
  const position = view.positions[nodeId];
  if (!position || viewport.width <= 0 || viewport.height <= 0) return view;
  const nextScale = Math.min(MAX_GRAPH_ZOOM, Math.max(1, scale));
  return {
    ...view,
    scale: nextScale,
    offset: {
      x: viewport.width / 2 - position.x * nextScale,
      y: viewport.height / 2 - position.y * nextScale,
    },
  };
}

export function panGraphView(view, delta) {
  return { ...view, offset: { x: view.offset.x + delta.x, y: view.offset.y + delta.y } };
}

export function moveGraphNodes(view, nodeIds, screenDelta, scale = view.scale) {
  const delta = { x: screenDelta.x / scale, y: screenDelta.y / scale };
  const positions = { ...view.positions };
  const manualOffsets = { ...(view.manualOffsets ?? {}) };
  for (const id of nodeIds) {
    const position = positions[id];
    if (position) {
      positions[id] = { x: position.x + delta.x, y: position.y + delta.y };
      const previous = isPoint(manualOffsets[id]) ? manualOffsets[id] : { x: 0, y: 0 };
      manualOffsets[id] = { x: previous.x + delta.x, y: previous.y + delta.y };
    }
  }
  return { ...view, positions, manualOffsets };
}

export function fitGraphView(view, layout, viewport) {
  const bounds = graphBounds(view.positions, layout);
  const width = Math.max(1, bounds.right - bounds.left);
  const height = Math.max(1, bounds.bottom - bounds.top);
  // Fit is an overview command, not a manual zoom step. It must be able to
  // show all bounds even in a short pane or with a dense graph.
  const scale = normalizeGraphScale(Math.min(Math.max(1, viewport.width) / width, Math.max(1, viewport.height) / height) * 0.92);
  return {
    ...view,
    scale,
    offset: {
      x: (viewport.width - width * scale) / 2 - bounds.left * scale,
      y: (viewport.height - height * scale) / 2 - bounds.top * scale,
    },
  };
}

export function resetGraphView(layout, viewport) {
  return createGraphView(layout, viewport);
}

export function resetGraphZoom(view, layout, viewport) {
  return { ...view, scale: 1, offset: { x: (viewport.width - layout.width) / 2, y: 24 } };
}

export function screenToGraph(point, view) {
  return { x: (point.x - view.offset.x) / view.scale, y: (point.y - view.offset.y) / view.scale };
}

export function graphMotionViewport(view, viewport) {
  const { scrollLeft = 0, scrollTop = 0 } = viewport;
  const start = screenToGraph({ x: scrollLeft - GRAPH_MOTION_MARGIN, y: scrollTop - GRAPH_MOTION_MARGIN }, view);
  const end = screenToGraph({
    x: scrollLeft + viewport.width + GRAPH_MOTION_MARGIN, y: scrollTop + viewport.height + GRAPH_MOTION_MARGIN,
  }, view);
  return { left: start.x, top: start.y, right: end.x, bottom: end.y };
}

export function graphMotionIntersects(bounds, viewport) {
  return bounds.right >= viewport.left && bounds.left <= viewport.right
    && bounds.bottom >= viewport.top && bounds.top <= viewport.bottom;
}

export function dragThresholdPassed(start, current, threshold = 4) {
  return Math.hypot(current.x - start.x, current.y - start.y) >= threshold;
}

export function connectionPath(source, target, sourceHeight, targetHeight = 0) {
  const x1 = source.x;
  const y1 = source.y + sourceHeight / 2;
  const x2 = target.x;
  const y2 = target.y - targetHeight / 2;
  const controlY = y1 + (y2 - y1) * 0.5;
  return `M ${x1} ${y1} C ${x1} ${controlY}, ${x2} ${controlY}, ${x2} ${y2}`;
}

function graphTree(groups) {
  const nodes = new Map();
  for (const group of groups) {
    const id = agentNodeId(group.agent);
    nodes.set(id, { id, group, children: [], parentId: null, weight: 1 });
  }
  for (const node of nodes.values()) {
    const managerId = node.group.agent?.managerId;
    node.parentId = managerId && nodes.has(agentNodeId({ id: managerId })) ? agentNodeId({ id: managerId }) : null;
    const visited = new Set([node.id]);
    let parentId = node.parentId;
    while (parentId) {
      if (visited.has(parentId)) { node.parentId = null; break; }
      visited.add(parentId);
      parentId = nodes.get(parentId)?.parentId ?? null;
    }
  }
  for (const node of nodes.values()) if (node.parentId) nodes.get(node.parentId).children.push(node);
  const roots = [...nodes.values()].filter((node) => !node.parentId);
  return { roots, nodes };
}

function branchExecutionStatuses(group, groups, seen = new Set()) {
  const agentId = group.agent?.id;
  if (agentId && seen.has(agentId)) return [];
  if (agentId) seen.add(agentId);
  const own = group.cards.map(({ handoff }) => handoff?.execution?.status).filter(Boolean);
  if (!agentId) return own;
  const descendants = groups.filter((item) => item.agent?.managerId === agentId)
    .flatMap((child) => branchExecutionStatuses(child, groups, seen));
  return [...own, ...descendants];
}

function graphBounds(positions, layout, nodeIds = Object.keys(layout.positions)) {
  let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
  for (const id of nodeIds) {
    const fallback = layout.positions[id];
    if (!fallback) continue;
    const point = isPoint(positions?.[id]) ? positions[id] : fallback;
    const size = graphNodeSize(id, layout.groups);
    left = Math.min(left, point.x - size.width / 2);
    right = Math.max(right, point.x + size.width / 2);
    top = Math.min(top, point.y - size.height / 2);
    bottom = Math.max(bottom, point.y + size.height / 2);
  }
  return { left, top, right, bottom };
}

export function graphStatusKind(status) {
  if (status === 'starting' || status === 'running') return 'active';
  if (status === 'failed' || status === 'interrupted') return 'warning';
  return 'idle';
}

export function attachGraphWheel(element, onWheel) {
  if (!element?.addEventListener) return () => {};
  const handler = (event) => {
    event.preventDefault();
    onWheel(event);
  };
  element.addEventListener('wheel', handler, { passive: false });
  return () => element.removeEventListener('wheel', handler, { passive: false });
}

function normalizeGraphScale(value) {
  if (!Number.isFinite(value) || value <= 0) return MIN_GRAPH_ZOOM;
  return Math.min(MAX_GRAPH_ZOOM, Math.max(0.001, value));
}

function clampZoom(value) {
  return Math.min(MAX_GRAPH_ZOOM, Math.max(MIN_GRAPH_ZOOM, value));
}

function isValidStoredView(value, version = GRAPH_VIEW_VERSION) {
  if (value?.version !== version || !Number.isFinite(value.scale) || value.scale <= 0 || !isPoint(value.offset)
    || (version !== GRAPH_VIEW_VERSION && (!value.positions || typeof value.positions !== 'object' || Array.isArray(value.positions)))
    || (value.positions !== undefined && (!value.positions || typeof value.positions !== 'object' || Array.isArray(value.positions)))) return false;
  return Object.values(value.positions ?? {}).every(isPoint)
    && (version !== GRAPH_VIEW_VERSION || value.manualOffsets === undefined || isOffsetMap(value.manualOffsets));
}

function isOffsetMap(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every(isPoint));
}

function isPoint(value) {
  return Boolean(value && Number.isFinite(value.x) && Number.isFinite(value.y)
    && Math.abs(value.x) <= 100_000 && Math.abs(value.y) <= 100_000);
}
