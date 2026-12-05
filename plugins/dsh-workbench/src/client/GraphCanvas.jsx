import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { overviewMetric, overviewTaskTime } from './overview.mjs';
import { attachPopoverEscape, clearPopoverTimer, dismissGraphPopover, focusGraphPopoverAction, observePopoverResize, positionGraphPopover, schedulePopoverTimer } from './graph-popover.mjs';
import {
  GRAPH_VIEW_VERSION, GRAPH_EDGE_FLOW_DASH_LENGTH, GRAPH_NODE_SIZES, MAX_GRAPH_ZOOM, MIN_GRAPH_ZOOM, agentNodeId, attachGraphWheel, buildGraphEdgeGeometry, cardNodeId, createGraphLayout, createGraphView, graphEdgeStateReader, graphNodeSize,
  dragThresholdPassed, fitGraphView, focusGraphNode, graphAgentAccent, hasSavedGraphView, moveGraphNodes, panGraphView, readGraphView, reconcileGraphView, shouldFitMeasuredGraphView,
  graphMotionIntersects, graphMotionViewport, reconcileGraphGeometry,
  DEFAULT_GRAPH_ROOT_NAME, MAX_GRAPH_ROOT_NAME_LENGTH, readGraphRootName, resetGraphView, resetGraphZoom, shouldInitializeGraphView, writeGraphRootName, writeGraphView, zoomGraphView,
} from './graph-view.mjs';
import { agentBranchIds, taskGoalPreview, taskGoalText } from './workspace-navigation.mjs';
import { displayAgentDescription, displayCardDescription } from '../shared/default-organization.mjs';
import * as graphCanvasStyles from './graph-canvas.css';

const LARGE_GRAPH_NODE_THRESHOLD = 64;
const WHEEL_ZOOM_IDLE_MS = 200;
const GRAPH_MOTION_IDLE_MS = 12_000;
const CARDS_PER_BATCH = 20;
const CARD_BATCH_PAINT_MARGIN = 96;

export function GraphCanvas({ groups, agents = groups.map((group) => group.agent).filter(Boolean), handoffs = [], displayGoals, starterCardIds, selectedId, busy, visible = true, overviewRef, onSelectCard, onEditAgent, onOpenAgentCards, executionStatus, formatDate }) {
  const graphId = useId();
  const stageRef = useRef(null);
  const viewRef = useRef(null);
  const loadedRef = useRef(null);
  const savedViewRef = useRef(false);
  const viewTouchedRef = useRef(false);
  const firstMeasuredFitRef = useRef(false);
  const panRef = useRef(null);
  const dragRef = useRef(null);
  const hoverTimerRef = useRef(null);
  const popoverRef = useRef(null);
  const pinnedTargetRef = useRef(null);
  const [viewport, setViewport] = useState({ width: 960, height: 640, measured: false });
  // Only ordered node identities, hierarchy and color affect geometry. Workspace refreshes replace display records.
  const geometryKey = useMemo(() => JSON.stringify(groups.map(({ agent, cards }) => [
    agent ? [agent.id, agent.managerId, agent.color] : null, cards.map(({ card }) => card.id),
  ])), [groups]);
  const geometryGroups = useMemo(() => JSON.parse(geometryKey).map(([agent, cardIds]) => ({
    agent: agent && { id: agent[0], managerId: agent[1], color: agent[2] },
    cards: cardIds.map((id) => ({ card: { id } })),
  })), [geometryKey]);
  const layout = useMemo(() => createGraphLayout(geometryGroups, Math.max(960, viewport.width)), [geometryGroups, viewport.width]);
  const [view, setView] = useState(() => createGraphView(createGraphLayout([], 960)));
  const { manualOffsets } = view;
  const geometry = useMemo(() => reconcileGraphGeometry(manualOffsets, layout), [manualOffsets, layout]);
  const renderView = { ...view, ...geometry };
  const [isPanning, setIsPanning] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState(null);
  const [reducedMotion, setReducedMotion] = useState(() => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [hoverTarget, setHoverTarget] = useState(null);
  const [relationAgentId, setRelationAgentId] = useState(null);
  const [popoverPosition, setPopoverPosition] = useState({ left: 8, top: 80, placement: 'right' });
  const [rootName, setRootName] = useState(DEFAULT_GRAPH_ROOT_NAME);
  const [rootNameDraft, setRootNameDraft] = useState(rootName);
  const [editingRootName, setEditingRootName] = useState(false);
  const [rootNameError, setRootNameError] = useState('');

  useEffect(() => {
    if (typeof document === 'undefined' || typeof graphCanvasStyles.default !== 'string' || document.querySelector('style[data-graph-canvas]')) return;
    const style = document.createElement('style');
    style.dataset.graphCanvas = '';
    style.textContent = graphCanvasStyles.default;
    document.head.appendChild(style);
  }, []);

  viewRef.current = renderView;

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        setViewport((current) => ({ ...current, width, height, measured: true }));
      }
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(media.matches);
    update();
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);

  useEffect(() => () => clearPopoverTimer(window, hoverTimerRef), []);

  useEffect(() => {
    if (!hoverTarget) return undefined;
    const overview = overviewRef?.current;
    const recalculate = () => {
      const stage = stageRef.current;
      const popup = popoverRef.current;
      if (!overview || !stage || !popup) return;
      const node = [...stage.querySelectorAll('[data-graph-node-id]')].find((item) => item.dataset.graphNodeId === hoverTarget.nodeId);
      if (!node) return;
      const overviewBounds = overview.getBoundingClientRect();
      const rects = positionGraphPopover(node.getBoundingClientRect(), overviewBounds, popup.getBoundingClientRect());
      setPopoverPosition({ ...rects, left: rects.left - overviewBounds.left, top: rects.top - overviewBounds.top });
    };
    recalculate();
    window.addEventListener('resize', recalculate);
    window.addEventListener('scroll', recalculate, true);
    const stopObserving = observePopoverResize(typeof ResizeObserver === 'undefined' ? null : ResizeObserver, [overview, popoverRef.current], recalculate);
    return () => {
      window.removeEventListener('resize', recalculate);
      window.removeEventListener('scroll', recalculate, true);
      stopObserving();
    };
  }, [hoverTarget, overviewRef, selectedId, viewport.width, viewport.height]);

  useEffect(() => {
    if (!hoverTarget && !relationAgentId) return undefined;
    return attachPopoverEscape(window, (event) => {
      if (event.defaultPrevented || event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      pinnedTargetRef.current = null;
      setRelationAgentId(null);
      if (hoverTarget?.type === 'agent' && popoverRef.current?.contains(document.activeElement)) {
        const origin = [...(stageRef.current?.querySelectorAll('[data-graph-node-id]') ?? [])]
          .find((node) => node.dataset.graphNodeId === hoverTarget.nodeId);
        origin?.querySelector('.graph-agent-select')?.focus({ preventScroll: true });
      }
      dismissGraphPopover(window, hoverTimerRef, () => setHoverTarget(null));
    });
  }, [hoverTarget, relationAgentId]);

  useEffect(() => {
    if (shouldInitializeGraphView({ hasGroups: layout.groups.length > 0, measuredViewport: viewport.measured, loaded: loadedRef.current === GRAPH_VIEW_VERSION })) {
      const storage = browserStorage();
      savedViewRef.current = hasSavedGraphView(storage);
      const next = readGraphView(storage, layout, viewport);
      const storedRootName = readGraphRootName(storage);
      setRootName(storedRootName);
      setRootNameDraft(storedRootName);
      loadedRef.current = GRAPH_VIEW_VERSION;
      firstMeasuredFitRef.current = true;
      viewRef.current = next;
      setView(next);
      return;
    }
    setView((current) => {
      let next;
      next = reconcileGraphView(current, layout);
      if (layout.groups.length && viewport.measured && !firstMeasuredFitRef.current) {
        firstMeasuredFitRef.current = true;
        if (shouldFitMeasuredGraphView({ measured: viewport.measured, hasSavedView: savedViewRef.current, userInteracted: viewTouchedRef.current, alreadyFitted: false })) {
          const fitted = createGraphView(layout, viewport);
          next = { ...fitted, positions: next.positions };
        }
      }
      viewRef.current = next;
      return next;
    });
  }, [layout, viewport.width, viewport.height, viewport.measured]);

  const commitView = useCallback((next, persist = true) => {
    viewTouchedRef.current = true;
    viewRef.current = next;
    setView(next);
    if (persist) writeGraphView(browserStorage(), next);
  }, []);

  const clearHover = useCallback(() => {
    pinnedTargetRef.current = null;
    clearPopoverTimer(window, hoverTimerRef);
    setHoverTarget(null);
  }, []);
  const scheduleHover = useCallback((target, delay = 100) => {
    if (!pinnedTargetRef.current) schedulePopoverTimer(window, hoverTimerRef, () => setHoverTarget(target), delay);
  }, []);
  const scheduleHide = useCallback(() => {
    if (!pinnedTargetRef.current) schedulePopoverTimer(window, hoverTimerRef, () => setHoverTarget(null), 170);
  }, []);
  const keepHover = useCallback(() => clearPopoverTimer(window, hoverTimerRef), []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!visible || !stage) return undefined;
    const world = stage.querySelector('.graph-world');
    let wheelIdleTimer;
    const restoreWheelTransition = () => {
      window.clearTimeout(wheelIdleTimer);
      wheelIdleTimer = undefined;
      world?.removeAttribute('data-wheel-zoom');
    };
    const detachWheel = attachGraphWheel(stage, (event) => {
      if (world?.hasAttribute('data-large-graph')) {
        if (wheelIdleTimer === undefined) world.setAttribute('data-wheel-zoom', '');
        window.clearTimeout(wheelIdleTimer);
        wheelIdleTimer = window.setTimeout(restoreWheelTransition, WHEEL_ZOOM_IDLE_MS);
      }
      clearHover();
      const bounds = stage.getBoundingClientRect();
      const factor = Math.exp(-event.deltaY * 0.001);
      commitView(zoomGraphView(viewRef.current, factor, { x: event.clientX - bounds.left, y: event.clientY - bounds.top }));
    });
    window.addEventListener('blur', restoreWheelTransition);
    return () => {
      detachWheel();
      window.removeEventListener('blur', restoreWheelTransition);
      restoreWheelTransition();
    };
  }, [visible]);

  useEffect(() => {
    const overview = stageRef.current?.closest('.graph-overview');
    const edges = overview?.querySelector('.graph-edges');
    if (!visible || reducedMotion || !edges) return undefined;

    let idleTimer;
    const setPaused = (paused) => {
      if (overview.hasAttribute('data-graph-motion-paused') === paused) return;
      overview.toggleAttribute('data-graph-motion-paused', paused);
      if (paused) edges.pauseAnimations?.();
      else edges.unpauseAnimations?.();
    };
    const resume = () => {
      setPaused(false);
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => setPaused(true), GRAPH_MOTION_IDLE_MS);
    };
    const inputs = ['pointerdown', 'pointermove', 'wheel', 'keydown', 'focusin'];
    for (const input of inputs) overview.addEventListener(input, resume, { passive: true });
    resume();
    return () => {
      for (const input of inputs) overview.removeEventListener(input, resume);
      window.clearTimeout(idleTimer);
      setPaused(false);
    };
  }, [visible, reducedMotion]);

  const edges = useMemo(() => buildGraphEdgeGeometry(geometryGroups, renderView.positions), [geometryGroups, renderView.positions]);
  const readEdgeState = useMemo(() => graphEdgeStateReader(groups), [groups]);
  const cardCount = groups.reduce((count, group) => count + group.cards.length, 0);
  const agentCount = groups.filter((group) => group.agent).length;
  const largeGraph = cardCount + agentCount > LARGE_GRAPH_NODE_THRESHOLD;
  const positionedGroups = useMemo(() => groups.map((group, index) => {
    const nodeId = agentNodeId(group.agent);
    const branchNodeIds = group.agent ? collectSubtreeNodeIds(group, groups) : [];
    return {
      group, nodeId, branchNodeIds,
      branchCardCount: branchNodeIds.filter((id) => id.startsWith('card:')).length,
      nodeSize: graphNodeSize(nodeId, groups),
      directReports: group.agent ? groups.filter((child) => child.agent?.managerId === group.agent.id).length : 0,
      accent: graphAgentAccent(group, index, groups),
      batches: largeGraph && group.cards.length > 1 ? createCardBatches(group.cards, geometry.positions) : null,
    };
  }), [groups, largeGraph, geometry.positions]);
  const motionViewport = graphMotionViewport(renderView, viewport);
  const nodeMotionOutside = (position, size) => !visible || (largeGraph && !graphMotionIntersects({
    left: position.x - size.width / 2, right: position.x + size.width / 2,
    top: position.y - size.height / 2, bottom: position.y + size.height / 2,
  }, motionViewport)) || undefined;
  useEffect(() => {
    if (relationAgentId && !geometryGroups.some(({ agent }) => agent?.id === relationAgentId)) setRelationAgentId(null);
  }, [geometryGroups, relationAgentId]);
  const activeCount = useMemo(() => handoffs.filter((item) => ['starting', 'running'].includes(item.execution?.status)).length, [handoffs]);
  const rootPosition = renderView.positions.root;
  const rootSize = graphNodeSize('root', groups);
  const relation = useMemo(() => {
    const group = relationAgentId && geometryGroups.find(({ agent }) => agent?.id === relationAgentId);
    if (!group) return null;
    const node = agentNodeId(group.agent);
    const parent = group.agent.managerId ? agentNodeId({ id: group.agent.managerId }) : 'root';
    const upstream = edges.find((edge) => edge.from === parent && edge.to === node && !edge.kind);
    const nodes = new Set([node, ...group.cards.map(({ card }) => cardNodeId(card))]);
    if (upstream) nodes.add(upstream.from);
    const edgeIds = new Set(edges.filter((edge) => edge === upstream || (edge.from === node && edge.kind)).map((edge) => edge.id));
    return { node, nodes, edgeIds };
  }, [relationAgentId, geometryGroups, edges]);
  const nodeRelationClass = (id) => !relation ? '' : relation.node === id ? 'is-relation-selected' : relation.nodes.has(id) ? 'is-relation-linked' : 'is-relation-muted';

  const anchorAtCenter = () => ({ x: viewport.width / 2, y: viewport.height / 2 });
  const zoom = (factor) => { clearHover(); commitView(zoomGraphView(viewRef.current, factor, anchorAtCenter())); };
  const resetZoom = () => { clearHover(); commitView(resetGraphZoom(viewRef.current, layout, viewport)); };
  const fit = () => {
    clearHover();
    const stage = stageRef.current;
    // A browser resize can precede the observer callback by one frame.
    const fitViewport = stage?.clientWidth > 0 && stage.clientHeight > 0
      ? { width: stage.clientWidth, height: stage.clientHeight } : viewport;
    commitView(fitGraphView(viewRef.current, layout, fitViewport));
  };
  const locateNode = (nodeId, focusCard = false) => {
    clearHover();
    const stage = stageRef.current;
    const fitViewport = stage?.clientWidth > 0 && stage.clientHeight > 0
      ? { width: stage.clientWidth, height: stage.clientHeight } : viewport;
    commitView(focusGraphNode(viewRef.current, nodeId, fitViewport, 1));
    if (focusCard) stage?.querySelector(`[data-graph-node-id="${CSS.escape(nodeId)}"] > .graph-card-select`)?.focus({ preventScroll: true });
  };
  const inspectAgent = (agent) => {
    const nodeId = agentNodeId(agent);
    pinnedTargetRef.current = { type: 'agent', id: agent.id, nodeId };
    setRelationAgentId(null);
    setHoverTarget({ type: 'agent', id: agent.id, nodeId });
    requestAnimationFrame(() => popoverRef.current?.focus({ preventScroll: true }));
  };
  const resetLayout = () => { clearHover(); commitView(resetGraphView(layout, viewport)); };

  const beginPan = (event) => {
    if (event.button !== 0) return;
    if (event.target.closest?.('[data-graph-node]') || event.target.closest?.('[data-graph-tool]')) return;
    clearHover();
    setRelationAgentId(null);
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    panRef.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, base: viewRef.current, moved: false };
    setIsPanning(false);
  };

  const movePan = (event) => {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    const current = { x: event.clientX, y: event.clientY };
    if (!pan.moved && !dragThresholdPassed(pan.start, current)) return;
    pan.moved = true;
    setIsPanning(true);
    commitView(panGraphView(pan.base, { x: current.x - pan.start.x, y: current.y - pan.start.y }), false);
  };

  const endPan = (event) => {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    panRef.current = null;
    setIsPanning(false);
    if (pan.moved) writeGraphView(browserStorage(), viewRef.current);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const beginNodeDrag = useCallback((event, nodeId, nodeIds) => {
    if (event.button !== 0) return;
    clearHover();
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      nodeId,
      nodeIds,
      start: { x: event.clientX, y: event.clientY },
      base: viewRef.current,
      moved: false,
    };
    setDraggingNodeId(null);
  }, [clearHover]);

  const moveNodeDrag = useCallback((event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const current = { x: event.clientX, y: event.clientY };
    if (!drag.moved && !dragThresholdPassed(drag.start, current)) return;
    drag.moved = true;
    setDraggingNodeId(drag.nodeId);
    commitView(moveGraphNodes(drag.base, drag.nodeIds, { x: current.x - drag.start.x, y: current.y - drag.start.y }), false);
  }, [commitView]);

  const endNodeDrag = useCallback((event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDraggingNodeId(null);
    if (drag.moved) {
      writeGraphView(browserStorage(), viewRef.current);
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }, []);

  const cancelPointer = useCallback((event) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      if (dragRef.current.moved) writeGraphView(browserStorage(), viewRef.current);
      dragRef.current = null;
      setDraggingNodeId(null);
    }
    if (panRef.current?.pointerId === event.pointerId) {
      if (panRef.current.moved) writeGraphView(browserStorage(), viewRef.current);
      panRef.current = null;
      setIsPanning(false);
    }
  }, []);

  const dragHandle = useCallback((nodeId, nodeIds, label) => <button
    type="button"
    className="graph-drag-handle"
    aria-label={`拖动${label}`}
    title="拖动此节点"
    disabled={busy}
    onPointerDown={(event) => beginNodeDrag(event, nodeId, nodeIds)}
    onPointerMove={moveNodeDrag}
    onPointerUp={endNodeDrag}
    onPointerCancel={cancelPointer}
  ><span aria-hidden="true">⠿</span></button>, [busy, beginNodeDrag, moveNodeDrag, endNodeDrag, cancelPointer]);
  const hoverProps = useCallback((target) => ({
    onPointerEnter: (event) => {
      setOrbitPlaybackRate(event, target, true);
      if (target.type === 'root' && window.matchMedia?.('(max-width: 620px)').matches) return;
      scheduleHover(target);
    },
    onPointerLeave: (event) => { setOrbitPlaybackRate(event, target, false); scheduleHide(); },
    onFocus: (event) => {
      if (pinnedTargetRef.current) return;
      if (target.type === 'card' && event.target.matches('.graph-card-select')) return;
      if (target.type === 'root' && (event.target !== event.currentTarget || window.matchMedia?.('(max-width: 620px)').matches)) return;
      if (target.type === 'agent' && event.target.matches('.graph-agent-select') && !event.target.matches(':focus-visible')) return;
      keepHover();
      setHoverTarget(target);
    },
    onBlur: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) scheduleHide(); },
  }), [scheduleHover, scheduleHide, keepHover]);

  const openGraphCard = (event) => {
    const button = event.target.closest?.('.graph-card-select');
    if (!button || button.disabled) return;
    const nodeId = button.parentElement?.dataset.graphNodeId;
    for (const { cards } of groups) {
      const entry = cards.find(({ card }) => cardNodeId(card) === nodeId);
      if (entry) {
        onSelectCard(entry.card, button);
        return;
      }
    }
  };

  return <section className="overview graph-overview" ref={overviewRef} aria-label="Agent 与业务关系画布">
    <div className="graph-toolbar" data-graph-tool>
      <div className="graph-tool-buttons" role="group" aria-label="视图与布局">
        <div className="graph-camera-zoom" role="group" aria-label="画布缩放">
          <button type="button" aria-label="缩小画布" disabled={renderView.scale <= MIN_GRAPH_ZOOM} onClick={() => zoom(1 / 1.15)}>−</button>
          <button type="button" aria-label="恢复 100% 缩放" title="当前缩放，点击恢复 100%" onClick={resetZoom}>
            <span className="graph-zoom-value">{Math.round(renderView.scale * 100)}%</span>
          </button>
          <button type="button" aria-label="放大画布" disabled={renderView.scale >= MAX_GRAPH_ZOOM} onClick={() => zoom(1.15)}>＋</button>
        </div>
        <button type="button" title="完整显示所有关系；节点细节请在右侧速览中阅读" onClick={fit}>全图定位</button>
        <button className="graph-reset-layout" title="恢复节点的默认位置，不改变业务记录" type="button" onClick={resetLayout}>复位布局</button>
      </div>
      <span className="graph-hint">连线表示汇报和负责关系。</span>
    </div>
    <div className="graph-readable-layout">
    <div
      ref={stageRef}
      className={`graph-stage ${isPanning ? 'is-panning' : ''}`}
      role="application"
      aria-label="可平移和缩放的Agent关系图"
      onPointerDown={beginPan}
      onPointerMove={movePan}
      onPointerUp={endPan}
      onPointerCancel={cancelPointer}
      onScroll={(event) => {
        // Native focus can scroll an overflow-hidden stage when the keyboard reaches an offscreen card.
        const { scrollLeft, scrollTop } = event.currentTarget;
        setViewport((current) => ({ ...current, scrollLeft, scrollTop }));
      }}
    >
      <div className={`graph-world ${isPanning || draggingNodeId ? 'is-moving' : ''} ${relation ? 'has-relation-focus' : ''}`} data-large-graph={largeGraph ? true : undefined} data-node-dragging={draggingNodeId ? true : undefined} style={{ transform: `translate(${renderView.offset.x}px, ${renderView.offset.y}px) scale(${renderView.scale})`, '--graph-scale': renderView.scale, width: layout.width, height: layout.height }} onClick={openGraphCard}>
        <svg className="graph-edges" width={layout.width} height={layout.height} aria-hidden="true">
          <defs><marker id="graph-edge-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto" markerUnits="userSpaceOnUse"><path className="graph-edge-arrow" d="M0 0 L7 3.5 L0 7 z" /></marker></defs>
          {edges.map((edge) => <GraphEdge key={edge.id} edge={edge} state={readEdgeState(edge)} relation={relation ? (relation.edgeIds.has(edge.id) ? "linked" : "muted") : null}
            animated={Boolean(visible && edge.motionCycle && !reducedMotion && graphMotionIntersects(edge.motionBounds, motionViewport))} />)}
        </svg>

        <article className={`graph-node graph-root-node ${hoverTarget?.nodeId === 'root' ? 'is-inspected' : ''} ${nodeRelationClass('root')}`} data-graph-node data-graph-node-id="root" data-graph-node-type="root" data-graph-motion-outside={nodeMotionOutside(rootPosition, rootSize)} tabIndex={0} {...hoverProps({ type: 'root', id: 'root', nodeId: 'root' })} style={nodeStyle(rootPosition, rootSize)}>
          <span className="graph-root-orb" aria-hidden="true">⌘</span>
          <div><small>组织总览</small>{editingRootName ? <form className="graph-root-name-form" onSubmit={(event) => {
            event.preventDefault();
            const name = rootNameDraft.trim();
            if (!name) { setRootNameError('名称不能为空'); return; }
            const trimmed = name.slice(0, MAX_GRAPH_ROOT_NAME_LENGTH);
            writeGraphRootName(browserStorage(), trimmed);
            setRootName(trimmed);
            setRootNameDraft(trimmed);
            setRootNameError('');
            setEditingRootName(false);
          }}>
            <input autoFocus aria-label="工作台名称" maxLength={MAX_GRAPH_ROOT_NAME_LENGTH} value={rootNameDraft} onChange={(event) => { setRootNameDraft(event.target.value); setRootNameError(''); }} onKeyDown={(event) => { if (event.key === 'Escape') { setEditingRootName(false); setRootNameDraft(rootName); setRootNameError(''); } }} />
            <span className="graph-root-name-actions"><button type="submit">保存</button><button type="button" onClick={() => { setEditingRootName(false); setRootNameDraft(rootName); setRootNameError(''); }}>取消</button></span>
            {rootNameError && <small role="alert">{rootNameError}</small>}
          </form> : <button type="button" className="graph-root-name" aria-label={`编辑工作台名称：${rootName}`} title={rootName} onClick={() => { setRootNameDraft(rootName); setEditingRootName(true); }}>{rootName}</button>}
          <span>{agentCount} 个配置 Agent · {cardCount} 张业务卡</span><small>{activeCount} 项任务执行中</small></div>
        </article>

        {positionedGroups.map(({ group, nodeId: groupNodeId, branchNodeIds, branchCardCount, nodeSize, directReports, accent, batches }) => {
          const position = renderView.positions[groupNodeId];
          const name = group.agent?.name ?? '未分配卡片';
          const isCoordinator = directReports > 0;
          const renderCard = ({ card, handoff }, batchOrigin) => {
            const nodeId = cardNodeId(card);
            const cardPosition = renderView.positions[nodeId];
            const cardSize = GRAPH_NODE_SIZES.card;
            const metric = overviewMetric(card);
            const projectName = !group.agent ? (card.projectName ? `${card.projectName} · 待分配` : '待分配')
              : card.projectName !== card.title ? card.projectName : null;
            const cardContext = starterCardIds?.has(card.id) ? ['预置卡片', projectName].filter(Boolean).join(' · ') : projectName;
            const status = handoff?.execution?.status ?? null;
            return <GraphBusinessNode key={nodeId} nodeId={nodeId} cardId={card.id} graphId={graphId}
              title={card.title} projectName={cardContext} summary={displayCardDescription(card).trim()}
              metricValue={metric?.value} metricUnit={metric?.unit} metricName={metric?.name}
              hasHandoff={Boolean(handoff)} taskStatus={handoff ? executionStatus(status, handoff) : null} status={status}
              x={cardPosition.x} y={cardPosition.y} originX={batchOrigin?.x} originY={batchOrigin?.y}
              motionOutside={nodeMotionOutside(cardPosition, cardSize)} accent={accent} unassigned={!group.agent}
              selected={selectedId === card.id} inspected={hoverTarget?.nodeId === nodeId} dragging={draggingNodeId === nodeId}
              relationClass={nodeRelationClass(nodeId)} busy={busy} hoverProps={hoverProps} dragHandle={dragHandle} />;
          };
          return <React.Fragment key={groupNodeId}>
            {group.agent && <article className={`graph-node graph-agent-node ${isCoordinator ? 'is-coordinator' : group.agent.managerId ? 'is-branch' : 'is-top-level'} ${hoverTarget?.nodeId === groupNodeId ? 'is-inspected' : ''} ${nodeRelationClass(groupNodeId)} ${draggingNodeId === groupNodeId ? 'is-dragging' : ''}`} data-graph-node data-graph-node-id={groupNodeId} data-graph-node-type="agent" data-graph-motion-outside={nodeMotionOutside(position, nodeSize)} {...hoverProps({ type: 'agent', id: group.agent.id, nodeId: groupNodeId })} style={{ ...nodeStyle(position, nodeSize), '--node-accent': accent }}>
              <NodeGlow size={nodeSize} isCoordinator={isCoordinator} />
              <button type="button" className="graph-agent-select" title="查看 Agent 概况" disabled={busy}
                aria-label={`查看 ${name} 概况`} aria-haspopup="dialog" aria-expanded={hoverTarget?.nodeId === groupNodeId}
                aria-keyshortcuts="ArrowRight"
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowRight' || hoverTarget?.id !== group.agent.id) return;
                  if (focusGraphPopoverAction(popoverRef.current)) event.preventDefault();
                }} onClick={() => {
                  keepHover();
                  const target = { type: 'agent', id: group.agent.id, nodeId: groupNodeId };
                  pinnedTargetRef.current = target;
                  setHoverTarget(target);
                  requestAnimationFrame(() => {
                    if (pinnedTargetRef.current === target) popoverRef.current?.focus({ preventScroll: true });
                  });
                }}>
                <span className="graph-agent-mark" aria-hidden="true">{isCoordinator ? '◉' : group.agent.managerId ? '↳' : '⌘'}</span>
                <span className="graph-agent-copy"><strong>{name}</strong><small>{group.agent.roleLabel || group.agent.description || '暂未填写职责说明'}</small></span>
                <span className="graph-agent-count">{isCoordinator ? `${directReports} 个直属 Agent · 分支${branchCardCount} 张业务卡` : `${group.cards.length} 张业务卡`}</span>
              </button>
              <button type="button" className="graph-relation-toggle" disabled={busy} aria-pressed={relation?.node === groupNodeId}
                aria-label={`高亮 ${name} 的关系`} title="高亮直属上级与负责的业务卡片（Esc 清除）"
                onClick={() => { clearHover(); setRelationAgentId((current) => current === group.agent.id ? null : group.agent.id); }}>关系</button>
              {dragHandle(groupNodeId, branchNodeIds, `${name}及其业务卡片`)}
            </article>}
            {batches
              ? batches.map(({ start, batch, style, origin }) => <div key={start} className="graph-card-batch" style={style}>
                {batch.map((entry) => renderCard(entry, origin))}
              </div>)
              : group.cards.map((entry) => renderCard(entry))}
          </React.Fragment>;
        })}
      </div>
    </div>
    <aside className="graph-readable-index" aria-label="关系与卡片速览">
      <h2>关系速览</h2>
      <p>按名称在画布上定位成员或业务卡片。打开卡片可查看任务进度。</p>
      {groups.map((group) => {
        const agent = group.agent;
        const name = agent?.name ?? '未分配卡片';
        const parent = agent?.managerId ? agents.find((item) => item.id === agent.managerId)?.name ?? '组织根节点' : '组织根节点';
        return <section className="graph-readable-group" key={agent?.id ?? 'unassigned'}>
          <div className="graph-readable-heading">
            <strong>{name}</strong>
            {agent && <small>上级：{parent}</small>}
          </div>
          {agent && <div className="graph-readable-actions">
            <button type="button" disabled={busy} aria-label={`放大并定位：${name}`} onClick={() => locateNode(agentNodeId(agent))}>放大并定位</button>
            <button type="button" disabled={busy} aria-pressed={relationAgentId === agent.id}
              aria-label={`高亮关系：${name}`} onClick={() => setRelationAgentId((current) => current === agent.id ? null : agent.id)}>高亮关系</button>
            <button type="button" disabled={busy} aria-label={`概况与操作：${name}`} onClick={() => inspectAgent(agent)}>概况与操作</button>
          </div>}
          <ul>{group.cards.map(({ card }) => <li key={card.id}>
            <button type="button" disabled={busy} onClick={(event) => locateNode(cardNodeId(card), event.detail === 0)}>定位卡片：{card.title}</button>
          </li>)}</ul>
        </section>;
      })}
    </aside>
    </div>
    {hoverTarget && <GraphPopover
      displayGoals={displayGoals}
      ref={popoverRef}
      target={hoverTarget}
      groups={groups}
      agents={agents}
      handoffs={handoffs}
      busy={busy}
      executionStatus={executionStatus}
      formatDate={formatDate}
      rootName={rootName}
      onSelectCard={(card) => {
        dismissGraphPopover(window, hoverTimerRef, () => setHoverTarget(null));
        const origin = stageRef.current?.querySelector(`[data-graph-node-id="${CSS.escape(cardNodeId(card))}"] > .graph-card-select`);
        onSelectCard(card, origin);
      }}
      onEditAgent={onEditAgent && ((agent) => {
        const origin = [...(stageRef.current?.querySelectorAll('[data-graph-node-id]') ?? [])]
          .find((node) => node.dataset.graphNodeId === hoverTarget?.nodeId)?.querySelector('.graph-agent-select');
        if (origin) {
          keepHover();
          const previousPin = pinnedTargetRef.current;
          pinnedTargetRef.current = hoverTarget;
          if (onEditAgent(agent, origin) === false) pinnedTargetRef.current = previousPin;
        }
      })}
      onOpenAgentCards={onOpenAgentCards && ((agent) => {
        const target = hoverTarget;
        const pinned = pinnedTargetRef.current;
        const node = [...(stageRef.current?.querySelectorAll('[data-graph-node-id]') ?? [])]
          .find((item) => item.dataset.graphNodeId === target?.nodeId);
        const origin = node?.querySelector('.graph-agent-select');
        const opened = onOpenAgentCards(agent, origin, () => {
          if (origin?.isConnected) { keepHover(); pinnedTargetRef.current = pinned; setHoverTarget(target); }
        });
        if (opened !== false) clearHover();
      })}
      onPointerEnter={keepHover}
      onPointerLeave={scheduleHide}
      onFocus={keepHover}
      onBlur={(event) => {
        if (!event.relatedTarget || event.currentTarget.contains(event.relatedTarget)) return;
        pinnedTargetRef.current = null;
        scheduleHide();
      }}
      style={{ left: popoverPosition.left, top: popoverPosition.top }}
    />}
  </section>;
}

export const GraphPopover = React.forwardRef(function GraphPopover({ target, groups, agents, handoffs, displayGoals, busy, executionStatus, formatDate, onSelectCard, onOpenAgentCards, onEditAgent, rootName = DEFAULT_GRAPH_ROOT_NAME, style, onPointerEnter, onPointerLeave, onFocus, onBlur }, ref) {
  const cardEntry = target.type === 'card'
    ? groups.flatMap((group) => group.cards).find(({ card }) => card.id === target.id)
    : null;
  const agent = target.type === 'agent' ? agents.find((item) => item.id === target.id) : null;
  const branchIds = target.type === 'root' ? new Set(agents.map((item) => item.id))
    : target.id ? agentBranchIds(target.id, agents) : new Set();
  const branchGroups = target.type === 'root' ? groups
    : target.id ? groups.filter((group) => branchIds.has(group.agent?.id))
      : groups.filter((group) => !group.agent);
  const branchCards = branchGroups.flatMap((group) => group.cards.map(({ card }) => card));
  const cardIds = new Set(cardEntry ? [cardEntry.card.id] : branchCards.map((card) => card.id));
  const records = [...handoffs].filter((item) => cardIds.has(item.cardId))
    .sort((a, b) => popoverTaskTime(b) - popoverTaskTime(a));
  const title = cardEntry?.card.title ?? agent?.name ?? (target.type === 'root' ? rootName : '未分配卡片');
  const manager = agents.find((item) => item.id === agent?.managerId);
  const activeCount = records.filter((item) => ['starting', 'running'].includes(item.execution?.status)).length;
  const heading = cardEntry ? '业务卡片' : agent ? 'Agent 概览' : '组织概况';
  const description = cardEntry ? displayCardDescription(cardEntry.card).trim() : agent ? displayAgentDescription(agent)?.trim() : '';
  const project = cardEntry?.card.projectName?.trim();
  const cardOwner = cardEntry && (agents.find((item) => item.id === cardEntry.card.responsibleAgentId)?.name ?? '未分配 Agent');

  const showAgentCards = Boolean(agent && onOpenAgentCards
    && groups.some(group => group.agent?.id === agent.id && group.cards.length > 0));
  return <aside ref={ref} className={`graph-popover graph-quick-inspect placement-${style?.placement ?? 'right'}`} style={{ left: style?.left, top: style?.top }} role="dialog" tabIndex={-1} aria-label={`${title}详情`} onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave} onFocus={onFocus} onBlur={onBlur}>
    <div className="graph-popover-head"><div><small>{heading}</small><h3>{title}</h3></div>{activeCount > 0 && <span>{activeCount} 项执行中</span>}</div>
    {cardEntry ? <>
      <p className="graph-popover-meta">{project && project !== title && <>项目：{project} · </>}负责人：{cardOwner}</p>
      {description && <p className="graph-popover-description">{description}</p>}
      <button className="button button-primary graph-popover-action" type="button" disabled={busy} onClick={() => onSelectCard(cardEntry.card)}>查看详情</button>
      {cardEntry.card.metrics.length > 0 && <div className="graph-popover-section"><b>指标记录</b>
        {cardEntry.card.metrics.map((metric) => <div className="graph-popover-metric" key={metric.id}><strong>{metric.name}：{metric.value == null ? '暂无数据' : `${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`}</strong><small>{metric.period || '未标期间'} · {metric.sourceLabel || (metric.source === 'agent' ? 'Agent 回写' : '手动记录')}</small></div>)}
      </div>}
    </> : <>
      {agent && <p className="graph-popover-meta">{agent.roleLabel && <>{agent.roleLabel} · </>}上级：{manager?.name ?? '组织根节点'} · {agent.status === 'enabled' ? '已启用配置' : '未启用配置'}</p>}
      {description && <p className="graph-popover-description">{description}</p>}
      <p className="graph-popover-meta graph-popover-scope">{target.type === 'root' && `${agents.length} 个已配置 Agent · `}{branchCards.length} 张{agent && branchIds.size > 1 ? '分支' : ''}业务卡</p>
      {agent && (onEditAgent || showAgentCards) && <div className="graph-popover-actions">
        {showAgentCards && <button type="button" className="button graph-popover-action graph-open-agent-cards" disabled={busy}
            title="打开卡片列表；键盘可从 Agent 节点按右方向键到此" onClick={() => onOpenAgentCards(agent)}>查看负责卡片</button>}
        {onEditAgent && <button type="button" className="button graph-popover-action graph-edit-agent" disabled={busy}
          aria-label={`编辑 ${title}`} onClick={() => onEditAgent(agent)}>编辑 Agent</button>}
      </div>}
    </>}
    <PopoverTasks records={records} cards={cardEntry ? null : branchCards} displayGoals={displayGoals} executionStatus={executionStatus} formatDate={formatDate} />
  </aside>;
});

function PopoverTasks({ records, cards, displayGoals, executionStatus, formatDate }) {
  if (!records.length) return null;
  return <div className="graph-popover-section"><b>最近交办 · 共 {records.length} 条</b>
    <ul className="graph-popover-tasks">{records.slice(0, 4).map((item) => {
      const goal = taskGoalPreview(taskGoalText(item, displayGoals).trim());
      const cardTitle = cards?.find(card => card.id === item.cardId)?.title;
      return <li className="graph-popover-task" key={item.id}>
        <strong title={goal || undefined}>{goal || '未记录任务目标'}</strong>
        {cardTitle && <small className="graph-popover-task-source" title={cardTitle}>{cardTitle}</small>}
        <small>{executionStatus(item.execution?.status, item)} · {formatDate(overviewTaskTime(item))}</small>
      </li>;
    })}</ul>
  </div>;
}

function popoverTaskTime(item) {
  const value = overviewTaskTime(item);
  const timestamp = Date.parse(value ?? '');
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function createCardBatches(cards, positions) {
  const batches = [];
  const { width, height } = GRAPH_NODE_SIZES.card;
  for (let start = 0; start < cards.length; start += CARDS_PER_BATCH) {
    const batch = cards.slice(start, start + CARDS_PER_BATCH);
    const points = batch.map(({ card }) => positions[cardNodeId(card)]);
    const xs = points.map(({ x }) => x);
    const ys = points.map(({ y }) => y);
    // Paint containment needs room for focus rings and shadows around the cards.
    const left = Math.min(...xs) - width / 2 - CARD_BATCH_PAINT_MARGIN;
    const top = Math.min(...ys) - height / 2 - CARD_BATCH_PAINT_MARGIN;
    const batchWidth = Math.max(...xs) + width / 2 + CARD_BATCH_PAINT_MARGIN - left;
    const batchHeight = Math.max(...ys) + height / 2 + CARD_BATCH_PAINT_MARGIN - top;
    const origin = { x: left, y: top };
    batches.push({ start, batch, origin, style: { left, top, width: batchWidth, height: batchHeight } });
  }
  return batches;
}

function nodeStyle(position, size, origin) {
  return { left: position.x - size.width / 2 - (origin?.x ?? 0), top: position.y - size.height / 2 - (origin?.y ?? 0), width: size.width, height: size.height };
}

function setOrbitPlaybackRate(event, target, hovering) {
  if (target.type !== 'agent' && target.type !== 'card') return;
  event.currentTarget.querySelector('.graph-node-glow rect')?.getAnimations().forEach((animation) => {
    const duration = Number(animation.effect?.getTiming?.().duration) || 10000;
    animation.updatePlaybackRate(hovering ? duration / 3200 : 1);
  });
}

const GraphBusinessNode = React.memo(function GraphBusinessNode({ nodeId, cardId, graphId, title, projectName, summary,
  metricValue, metricUnit, metricName, hasHandoff, taskStatus, status, x, y, originX, originY, motionOutside, accent,
  unassigned, selected, inspected, dragging, relationClass, busy, hoverProps, dragHandle }) {
  const size = GRAPH_NODE_SIZES.card;
  const state = status === 'starting' || status === 'running' ? 'active' : status === 'failed' || status === 'interrupted' ? 'warning' : 'idle';
  const contextId = `${graphId}-${encodeURIComponent(nodeId)}`;
  const context = [projectName && `${contextId}-project`, metricValue != null && `${contextId}-metric`,
    hasHandoff && `${contextId}-status`].filter(Boolean).join(' ');
  return <article className={`graph-node graph-business-node is-${state} ${unassigned ? 'is-unassigned-card' : ''} ${selected ? 'is-selected' : ''} ${relationClass} ${inspected ? 'is-inspected' : ''} ${dragging ? 'is-dragging' : ''}`} data-graph-node data-graph-node-id={nodeId} data-graph-node-type="card" data-graph-motion-outside={motionOutside} tabIndex={-1}
    {...hoverProps({ type: 'card', id: cardId, nodeId })} style={{ ...nodeStyle({ x, y }, size, { x: originX, y: originY }), '--node-accent': accent, '--node-state': state }}>
    <NodeGlow size={size} state={state} />
    <button type="button" className="graph-card-select" disabled={busy} aria-pressed={selected}
      aria-label={title} aria-describedby={context || undefined}>
      <GraphCardContent title={title} projectName={projectName} summary={summary}
        metricValue={metricValue} metricUnit={metricUnit} metricName={metricName}
        hasHandoff={hasHandoff} taskStatus={taskStatus} state={state} contextId={contextId} />
    </button>
    {dragHandle(nodeId, [nodeId], title)}
  </article>;
});

const GraphCardContent = React.memo(function GraphCardContent({ title, projectName, summary, metricValue, metricUnit, metricName, hasHandoff, taskStatus, state, contextId }) {
  return <>
    <span className="graph-business-title">{title}</span>
    {projectName && <span id={`${contextId}-project`} className="graph-project-name">{projectName}</span>}
    <span className="graph-card-summary">{summary || '打开卡片查看详情'}</span>
    {metricValue != null && <span id={`${contextId}-metric`} className="graph-card-metric-summary"><span className="graph-business-metric">{metricValue}{metricUnit ? ` ${metricUnit}` : ''}</span><span className="graph-metric-label">{metricName}</span></span>}
    {hasHandoff && <span id={`${contextId}-status`} className={`graph-task-status is-${state}`}><i aria-hidden="true" />{taskStatus}</span>}
  </>;
});

const GraphEdge = React.memo(function GraphEdge({ edge, state, animated, relation }) {
  const edgeColor = `light-dark(color-mix(in srgb, ${edge.color}, #263844 24%), ${edge.color})`;
  return <g className={`graph-edge-group is-${state}${edge.kind ? ` is-${edge.kind}` : ''}${relation ? ` is-relation-${relation}` : ''}`}>
    <path d={edge.path} style={{ '--graph-edge-color': edgeColor }} markerEnd={edge.kind ? undefined : 'url(#graph-edge-arrow)'} className="graph-edge-base" />
    {animated && [false, true].map((reverse) => {
      const begin = edge.motionBegin - (reverse ? edge.motionCycle / 2 : 0);
      const start = reverse ? -edge.motionLength : GRAPH_EDGE_FLOW_DASH_LENGTH;
      const end = reverse ? GRAPH_EDGE_FLOW_DASH_LENGTH : -edge.motionLength;
      const values = `${start};${end};${end}`;
      const timing = { dur: `${edge.motionCycle}s`, begin: `${begin}s`, repeatCount: 'indefinite', keyTimes: `0;${edge.motionKeyTime};1` };
      return <path key={reverse ? 'inbound' : 'outbound'} d={edge.motionPath} pathLength={edge.motionLength}
        style={{ '--graph-edge-color': edgeColor }} strokeDasharray={`${GRAPH_EDGE_FLOW_DASH_LENGTH} ${edge.motionLength + GRAPH_EDGE_FLOW_DASH_LENGTH}`}
        strokeDashoffset={start} opacity="0" className={`graph-edge-flow ${reverse ? 'is-inbound' : 'is-outbound'}`}>
        <animate attributeName="stroke-dashoffset" {...timing} calcMode="linear" values={values} />
        <animate attributeName="opacity" {...timing} calcMode="discrete" values=".72;0;0" />
      </path>;
    })}
  </g>;
});

const NodeGlow = React.memo(function NodeGlow({ size, state = 'idle', isCoordinator = false }) {
  const inset = isCoordinator ? 1 : 2;
  return <svg className={`graph-node-glow is-${state}`} viewBox={`0 0 ${size.width} ${size.height}`} aria-hidden="true">
    <rect x={inset} y={inset} width={size.width - inset * 2} height={size.height - inset * 2} rx={isCoordinator ? 16 : 9} pathLength="100" />
  </svg>;
});

function browserStorage() {
  try { return window.localStorage; } catch { return null; }
}

function collectSubtreeNodeIds(group, groups) {
  const ids = [];
  const visit = (current) => {
    const id = agentNodeId(current.agent);
    if (ids.includes(id)) return;
    ids.push(id, ...current.cards.map(({ card }) => cardNodeId(card)));
    if (!current.agent) return;
    for (const child of groups) if (child.agent?.managerId === current.agent.id) visit(child);
  };
  visit(group);
  return ids;
}
