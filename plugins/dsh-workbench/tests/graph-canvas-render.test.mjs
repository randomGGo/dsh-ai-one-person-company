import React from 'react';
import fs from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { GraphCanvas, GraphPopover } from '../src/client/GraphCanvas.jsx';
import { groupCardsByAgent } from '../src/client/overview.mjs';
import { DEFAULT_AGENTS, DEFAULT_CARDS } from '../src/shared/default-organization.mjs';
import { GRAPH_EDGE_FLOW_DASH_LENGTH, GRAPH_NODE_SIZES, buildGraphEdges, createGraphLayout, createGraphView, moveGraphNodes, reconcileGraphView } from '../src/client/graph-view.mjs';
import { isUnstartedHandoffExecution } from '../src/shared/execution-permissions.mjs';

const renderCanvas = (groups, handoffs = [], executionStatus = (status) => status) => renderToStaticMarkup(React.createElement(GraphCanvas, {
  groups,
  handoffs,
  selectedId: null,
  busy: false,
  overviewRef: { current: null },
  onSelectCard() {},
  executionStatus,
  formatDate: () => '—',
}));

describe('GraphCanvas async workspace rendering', () => {
  it('shows one card description line without replacing its metric or task status', () => {
    const agent = { id: 'summary-agent', name: '摘要 Agent', managerId: null };
    const cards = [
      { id: 'described-card', title: '项目目标卡', projectName: '项目甲', description: '跟进本周目标进展并整理交付结果', responsibleAgentId: agent.id, metrics: [{ id: 'm1', name: '完成数', value: 3, unit: '项' }] },
      { id: 'empty-description-card', title: '说明待补卡', projectName: '项目乙', description: '   ', responsibleAgentId: agent.id, metrics: [] },
    ];
    const handoffs = [{ id: 'h1', cardId: 'described-card', execution: { status: 'running' } }];
    const markup = renderCanvas(groupCardsByAgent(cards, [agent], handoffs), handoffs, (status) => status);
    expect(markup).toContain('class="graph-card-summary">跟进本周目标进展并整理交付结果</span>');
    expect(markup).toContain('class="graph-card-summary">打开卡片查看详情</span>');
    expect(markup).toContain('class="graph-business-metric">3 项</span>');
    expect(markup).toContain('class="graph-task-status is-active"');
    const css = fs.readFileSync(new URL('../src/client/workbench.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.graph-card-summary\s*\{[^}]*grid-row:\s*3;[^}]*font-size:\s*13px;[^}]*white-space:\s*nowrap/s);
    expect(css).toMatch(/\.graph-task-status\s*\{[^}]*grid-row:\s*5;/s);
  });

  it('keeps Agent title, role, and count in a non-overlapping grid with a separate drag sibling', () => {
    const agent = { id: 'long-agent', name: '非常非常非常长的合成中文Agent名称', description: '一段很长的职责说明'.repeat(12), managerId: null };
    const markup = renderCanvas(groupCardsByAgent([], [agent], []));
    expect(markup).toContain('class="graph-agent-select"');
    expect(markup).toContain('class="graph-agent-count">0 张业务卡</span>');
    expect(markup).not.toContain('graph-agent-edit-hint');
    expect(markup).toMatch(/<button[^>]*class="graph-agent-select"[^>]*>.*?<\/button><button[^>]*class="graph-drag-handle"/);
    const css = fs.readFileSync(new URL('../src/client/workbench.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.graph-agent-select\s*\{[^}]*grid-template-columns:\s*46px minmax\(0, 1fr\);[^}]*grid-template-rows:/s);
    expect(css).toMatch(/\.graph-agent-count\s*\{[^}]*grid-column:\s*2;/s);
    expect(css).not.toMatch(/\.graph-agent-count\s*\{[^}]*position:\s*absolute/s);
    expect(css).toContain('text-overflow: ellipsis');
  });
  it('renders empty then hydrated and newly added groups with real fallback positions', () => {
    const emptyMarkup = renderCanvas([]);
    expect(emptyMarkup).toContain('AI一人公司');
    expect(emptyMarkup).toContain('aria-label="编辑工作台名称：AI一人公司"');

    const initialCards = DEFAULT_CARDS.map((card) => ({ ...card, metrics: [] }));
    const initialGroups = groupCardsByAgent(initialCards, DEFAULT_AGENTS, []);
    const initialMarkup = renderCanvas(initialGroups);
    expect(initialMarkup).toContain('CEO Agent');
    expect(initialMarkup).toContain('协作档案');
    expect(initialMarkup).toContain('AI一人公司');
    expect(initialMarkup).toContain('aria-label="查看 CEO Agent 概况"');
    expect(initialMarkup).toContain('class="graph-agent-select"');
    expect(initialMarkup).toContain('title="查看 Agent 概况"');
    expect(initialMarkup).not.toContain('graph-agent-edit"');
    expect(initialMarkup).toMatch(/<button[^>]*class="graph-agent-select"[^>]*>.*?<\/button><button[^>]*class="graph-drag-handle"/);
    expect(initialMarkup).toContain('data-graph-node-id="agent:dsh-workbench-default-org-v1-archive"');
    expect(initialMarkup).toContain('data-graph-node-id="card:dsh-workbench-default-card-v1-archive"');
    expect(initialMarkup).toContain('is-cards-trunk');
    expect(initialMarkup).toContain('is-card-branch');
    const trunkMarkup = initialMarkup.match(/<g class="graph-edge-group[^\"]*is-cards-trunk[^\"]*">.*?<\/g>/g) ?? [];
    expect(trunkMarkup.length).toBeGreaterThan(0);
    expect(trunkMarkup.every((edge) => !edge.includes('marker-end='))).toBe(true);
    expect(initialMarkup).not.toMatch(/left:NaN|top:NaN|left:undefined|top:undefined/);

    const extendedAgents = [...DEFAULT_AGENTS, { id: 'new-agent', name: '新 Agent', managerId: null }];
    const extendedCards = [...initialCards, { id: 'new-card', title: '新增业务卡', responsibleAgentId: 'new-agent', metrics: [] }];
    const extendedMarkup = renderCanvas(groupCardsByAgent(extendedCards, extendedAgents, []));
    expect(extendedMarkup).toContain('新 Agent');
    expect(extendedMarkup).toContain('新增业务卡');
    expect(extendedMarkup).not.toMatch(/left:NaN|top:NaN|left:undefined|top:undefined/);
  });

  it('gives the actual manager node hero geometry and reports its real branch size', () => {
    const groups = groupCardsByAgent(DEFAULT_CARDS.map((card) => ({ ...card, metrics: [] })), DEFAULT_AGENTS, []);
    const markup = renderCanvas(groups);
    expect(markup).toContain('class="graph-node graph-agent-node is-coordinator');
    expect(markup).toContain('width:380px;height:160px');
    expect(markup).toContain('class="graph-node-glow is-idle" viewBox="0 0 380 160"');
    expect(markup).toContain('<rect x="1" y="1" width="378" height="158" rx="16" pathLength="100"');
    const css = fs.readFileSync(new URL('../src/client/workbench.css', import.meta.url), 'utf8');
    expect(css).toContain('.graph-agent-node.is-coordinator .graph-node-glow { inset: -2px; width: calc(100% + 4px); height: calc(100% + 4px); }');
    expect(markup).toContain('2 个直属 Agent · 分支3 张业务卡');
    expect(markup).not.toContain('graph-signal-strip');
    expect(markup).not.toContain('graph-route-key');
  });

  it('renders an unassigned business card without a virtual Agent node', () => {
    const groups = groupCardsByAgent([{ id: 'unassigned-card', title: '待分配业务卡', metrics: [] }], [], []);
    const markup = renderCanvas(groups);
    expect(markup).toContain('data-graph-node-id="card:unassigned-card"');
    expect(markup).toContain('is-unassigned-card');
    expect(markup).toContain('class="graph-project-name">待分配</span>');
    expect(markup).not.toContain('data-graph-node-id="agent:unassigned"');
    expect(markup).not.toContain('agent:unassigned');
  });

  it('keeps real Agent names, relationships, and card actions readable outside the zoomed map', () => {
    const manager = { id: 'manager', name: '合成总负责人', managerId: null };
    const agent = { id: 'report', name: '合成执行 Agent', managerId: manager.id, roleLabel: '合成执行职责' };
    const card = { id: 'report-card', title: '合成负责卡片', responsibleAgentId: agent.id, metrics: [] };
    const markup = renderCanvas(groupCardsByAgent([card], [manager, agent], []));
    expect(markup).toContain('aria-label="关系与卡片速览"');
    expect(markup).toContain('合成执行 Agent');
    expect(markup).toContain('上级：合成总负责人');
    expect(markup).toContain('定位卡片：合成负责卡片');
    expect(markup).toContain('放大并定位');
    expect(markup).toContain('高亮关系');
    expect(markup).toContain('概况与操作');
    const css = fs.readFileSync(new URL('../src/client/graph-canvas.css', import.meta.url), 'utf8');
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) minmax(240px, 280px)');
    expect(css).toContain('min-height: 28px');
  });

  it('preserves dragged node offsets while adding new workspace nodes', () => {
    const initialCards = DEFAULT_CARDS.map((card) => ({ ...card, metrics: [] }));
    const initialGroups = groupCardsByAgent(initialCards, DEFAULT_AGENTS, []);
    const initialLayout = createGraphLayout(initialGroups, 980);
    const initialView = createGraphView(initialLayout, { width: 980, height: 640 });
    const moved = moveGraphNodes(initialView, ['card:dsh-workbench-default-card-v1-archive'], { x: 78, y: 34 });
    const extendedGroups = groupCardsByAgent(
      [...initialCards, { id: 'new-card', title: '新增业务卡', responsibleAgentId: 'new-agent', metrics: [] }],
      [...DEFAULT_AGENTS, { id: 'new-agent', name: '新 Agent', managerId: null }],
      [],
    );
    const extendedLayout = createGraphLayout(extendedGroups, 980);
    const reconciled = reconcileGraphView(moved, extendedLayout);
    const cardId = 'card:dsh-workbench-default-card-v1-archive';
    expect(reconciled.positions[cardId].x - extendedLayout.positions[cardId].x)
      .toBeCloseTo(moved.positions[cardId].x - initialLayout.positions[cardId].x);
    expect(reconciled.positions[cardId].y - extendedLayout.positions[cardId].y)
      .toBeCloseTo(moved.positions[cardId].y - initialLayout.positions[cardId].y);
    expect(reconciled.positions['agent:new-agent']).toEqual(extendedLayout.positions['agent:new-agent']);
    expect(reconciled.positions['card:new-card']).toEqual(extendedLayout.positions['card:new-card']);
  });

  it('shows card metrics and a task goal without exposing execution errors in its hover popover', () => {
    const card = { id: 'card-x', title: '实际业务卡', projectName: '实际项目', responsibleAgentId: 'agent-x', description: '真实说明', metrics: [{ id: 'm-x', name: '真实计数', value: 0, unit: '项', period: '2026-11', source: 'manual', sourceLabel: '人工记录' }] };
    const agent = { id: 'agent-x', name: '实际 Agent', roleLabel: '执行配置', status: 'enabled' };
    const handoffs = [{ id: 'h-x', cardId: 'card-x', goal: '核对真实数据', createdAt: '2026-11-04T10:00:00Z', execution: { status: 'failed', error: '实际错误摘要' } }];
    const groups = groupCardsByAgent([card], [agent], handoffs);
    const cardMarkup = renderCanvas(groups, handoffs);
    const markup = renderToStaticMarkup(React.createElement(GraphPopover, {
      target: { type: 'card', id: card.id, nodeId: 'card:card-x' }, groups, agents: [agent], handoffs,
      executionStatus: (status) => status, formatDate: () => '实际时间', onSelectCard() {}, style: { left: 0, top: 0, placement: 'left' },
    }));
    expect(markup).toContain('实际业务卡');
    expect(cardMarkup).toContain('class="graph-business-metric">0 项</span>');
    expect(cardMarkup).toContain('class="graph-task-status is-warning"');
    expect(markup.indexOf('查看详情')).toBeLessThan(markup.indexOf('指标记录'));
    expect(markup).toContain('真实计数：0 项');
    expect(markup).toContain('人工记录');
    expect(markup).toContain('failed · 实际时间');
    expect(markup).toContain('核对真实数据');
    expect(cardMarkup).not.toContain('核对真实数据');
    expect(markup).not.toContain('实际错误摘要');
    expect(markup).not.toContain('暂无数据');
  });

  it('formats an unstarted pending handoff consistently on its card and popover, without relabeling completed work', () => {
    const card = { id: 'handoff-card', title: '待权限卡片', projectName: '合成项目', responsibleAgentId: 'handoff-agent', description: '合成说明', metrics: [] };
    const agent = { id: 'handoff-agent', name: '合成 Agent', managerId: null };
    const formatStatus = (status, handoff) => isUnstartedHandoffExecution(handoff)
      ? '待权限隔离'
      : ({ pending: '待手动执行', completed: '已完成' })[status] ?? status;
    const pending = { id: 'pending-handoff', cardId: card.id, goal: '尚未启动的合成交办', createdAt: '2026-11-07T00:00:00Z', execution: { status: 'pending' } };
    const pendingGroups = groupCardsByAgent([card], [agent], [pending]);
    const pendingCard = renderCanvas(pendingGroups, [pending], formatStatus);
    const pendingPopover = renderToStaticMarkup(React.createElement(GraphPopover, {
      target: { type: 'card', id: card.id, nodeId: 'card:handoff-card' }, groups: pendingGroups, agents: [agent], handoffs: [pending],
      displayGoals: new Map([[pending.id, 'CEO 判断归属 · 合成原目标']]),
      executionStatus: formatStatus, formatDate: () => '合成时间', onSelectCard() {}, style: { left: 0, top: 0, placement: 'left' },
    }));
    expect(pendingCard).toContain('待权限隔离');
    expect(pendingPopover).toContain('待权限隔离');
    expect(pendingPopover).toContain('CEO 判断归属 · 合成原目标');
    expect(pendingPopover).not.toContain(pending.goal);
    expect(pendingCard).not.toContain('待手动执行');
    expect(pendingPopover).not.toContain('待手动执行');

    const completed = { ...pending, id: 'completed-handoff', goal: '已完成的合成交办', execution: { status: 'completed', sessionId: 'synthetic-session' } };
    const completedGroups = groupCardsByAgent([card], [agent], [completed]);
    const completedCard = renderCanvas(completedGroups, [completed], formatStatus);
    const completedPopover = renderToStaticMarkup(React.createElement(GraphPopover, {
      target: { type: 'card', id: card.id, nodeId: 'card:handoff-card' }, groups: completedGroups, agents: [agent], handoffs: [completed],
      executionStatus: formatStatus, formatDate: () => '合成时间', onSelectCard() {}, style: { left: 0, top: 0, placement: 'left' },
    }));
    expect(completedCard).toContain('已完成');
    expect(completedPopover).toContain('已完成');
    expect(completedCard).not.toContain('待权限隔离');
    expect(completedPopover).not.toContain('待权限隔离');
  });

  it('keeps empty metrics quiet and avoids repeating a project name that matches the card title', () => {
    const card = { id: 'card-empty', title: '同名卡片', projectName: '同名卡片', responsibleAgentId: 'agent-empty', metrics: [] };
    const agent = { id: 'agent-empty', name: '空指标 Agent', managerId: null };
    const markup = renderCanvas(groupCardsByAgent([card], [agent], []));
    expect(markup).not.toContain('graph-business-metric');
    expect(markup).not.toContain('graph-metric-label');
    expect(markup).not.toContain('graph-task-status');
    expect(markup.match(/class="graph-business-title">同名卡片/g)).toHaveLength(1);
    expect(markup).not.toContain('class="graph-project-name"');
  });

  it('limits a business-card popover to that card and shows its task goals, status and time', () => {
    const card = { id: 'recent-card', title: '合成业务卡片', metrics: [] };
    const handoffs = [
      { id: 'one', goal: '旧任务一', createdAt: '2026-11-20' },
      { id: 'five', goal: '核对交付版本\n长正文不进入速览', createdAt: '2026-11-24' },
      { id: 'three', goal: ' ', createdAt: '2026-11-22' },
      { id: 'four', goal: '检查构建日志', createdAt: '2026-11-23', execution: { status: 'failed' } },
      { id: 'two', goal: '整理验收记录', createdAt: '2026-11-21' },
    ].map(item => ({ cardId: card.id, execution: { status: 'completed' }, ...item }));
    handoffs.push({ id: 'other', cardId: 'other-card', goal: '其他卡片的任务', createdAt: '2026-11-25' });
    const markup = renderToStaticMarkup(React.createElement(GraphPopover, {
      target: { type: 'card', id: card.id }, groups: groupCardsByAgent([card], [], handoffs), agents: [], handoffs,
      executionStatus: status => ({ completed: '已完成', failed: '失败' })[status], formatDate: date => date, onSelectCard() {},
    }));
    expect(markup).toContain('最近交办 · 共 5 条');
    const rows = markup.match(/<li class="graph-popover-task">.*?<\/li>/g);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatch(/核对交付版本…<\/strong><small>已完成 · 2026-11-24/);
    expect(rows[1]).toMatch(/检查构建日志<\/strong><small>失败 · 2026-11-23/);
    expect(rows[2]).toContain('未记录任务目标');
    expect(rows[3]).toContain('整理验收记录');
    expect(markup).not.toMatch(/长正文不进入速览|其他卡片的任务|旧任务一/);
  });

  it('treats the Agent/organization popovers as quick context, without repeating canvas entities or empty task rows', () => {
    const ceo = { id: 'ceo', name: '管理成员', roleLabel: '协调', status: 'enabled' };
    const agent = { id: 'agent', name: '项目管理 Agent', managerId: ceo.id, roleLabel: '项目管理', status: 'enabled', description: '项目协调，不连接外部账号' };
    const agents = [ceo, agent];
    const cards = Array.from({ length: 12 }, (_, index) => ({
      id: 'c' + index, title: '合成分支业务卡唯一名称' + index, responsibleAgentId: agent.id, metrics: [],
    }));
    for (const size of [0, 1, 12]) {
      const subset = cards.slice(0, size);
      const groups = groupCardsByAgent(subset, agents, []);
      const markup = renderToStaticMarkup(React.createElement(GraphPopover, {
        target: { type: 'agent', id: agent.id }, groups, agents, handoffs: [],
        executionStatus: status => status, formatDate: date => date, onSelectCard() {},
      }));
      expect(markup).toContain(size + ' 张业务卡');
      expect(markup).toContain('项目协调，不连接外部账号');
      expect(markup).toContain('管理成员');
      expect(markup).not.toMatch(/最近交办|暂无交办记录|0 项执行中|合成分支业务卡唯一名称/);
      if (size) expect(renderCanvas(groups, [])).toContain(subset[0].title);
    }
    const handoffs = ['queued_paused', 'running', 'completed'].map((status, index) => ({
      id: 'task' + index, cardId: cards[0].id, goal: `核对合成交付 ${index + 1}\n任务正文不进入速览`,
      createdAt: `2026-11-0${index + 1}T12:00:00Z`, execution: { status },
    }));
    const otherCard = { id: 'unassigned-card', title: '合成未分配卡片', metrics: [] };
    handoffs.push({ id: 'other-task', cardId: otherCard.id, goal: '合成组织直属交办', createdAt: '2026-11-04T12:00:00Z', execution: { status: 'completed' } });
    const groups = groupCardsByAgent([...cards, otherCard], agents, handoffs);
    for (const target of [{ type: 'agent', id: ceo.id }, { type: 'root' }]) {
      const markup = renderToStaticMarkup(React.createElement(GraphPopover, {
        target, groups, agents, handoffs, executionStatus: status => status, formatDate: date => date, onSelectCard() {},
      }));
      expect(markup).toContain('1 项执行中');
      expect(markup).toContain(`最近交办 · 共 ${target.type === 'root' ? 4 : 3} 条`);
      expect(markup).toContain('核对合成交付 3…');
      expect(markup).toContain(cards[0].title);
      expect(markup).toContain('running');
      expect(markup).toContain('queued_paused');
      expect(markup).toContain('completed');
      if (target.type === 'root') expect(markup).toContain('合成组织直属交办');
      else expect(markup).not.toMatch(/合成组织直属交办|合成未分配卡片/);
      expect(markup).not.toMatch(/任务正文不进入速览|合成分支业务卡唯一名称1|graph-popover-card|0 项执行中/);
    }
  });

  it('omits active edge motion on the first render when reduced motion is preferred', () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { matchMedia: () => ({ matches: true }) },
    });
    try {
      const card = { id: 'card-active', title: '执行中的卡片', responsibleAgentId: 'agent-active', metrics: [] };
      const agent = { id: 'agent-active', name: '执行 Agent', managerId: null };
      const groups = groupCardsByAgent([card], [agent], [{
        id: 'handoff-active', cardId: card.id, goal: '正在执行', execution: { status: 'running' },
      }]);
      const markup = renderCanvas(groups);
      expect(markup).toContain('graph-edge-group is-active');
      expect(markup).not.toContain('graph-edge-flow');
      expect(markup).not.toContain('animateMotion');
    } finally {
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else delete globalThis.window;
    }
  });

  it('renders reciprocal motion near the viewport with a shared speed and cycle', () => {
    const cards = [
      { id: 'active-first', title: '活跃首卡', responsibleAgentId: 'agent-motion', metrics: [] },
      { id: 'idle-last', title: '末张卡', responsibleAgentId: 'agent-motion', metrics: [] },
    ];
    const agent = { id: 'agent-motion', name: '执行 Agent', managerId: null };
    const handoff = { id: 'handoff-active-first', cardId: 'active-first', goal: '正在执行', execution: { status: 'running' } };
    const groups = groupCardsByAgent(cards, [agent], [handoff]);
    const layout = createGraphLayout(groups, 960);
    const edges = buildGraphEdges(groups, layout.positions);
    const trunk = edges.find((edge) => edge.kind === 'cards-trunk');
    const branches = edges.filter((edge) => edge.kind === 'card-branch');
    const animatedEdges = edges.filter((edge) => edge.motionCycle);
    const markup = renderCanvas(groups, [handoff]);
    const trunkMarkup = markup.match(/<g class="graph-edge-group[^"]*is-cards-trunk[^"]*">.*?<\/g>/)?.[0] ?? '';
    const branchMarkup = markup.match(/<g class="graph-edge-group[^"]*is-card-branch[^"]*">.*?<\/g>/g) ?? [];
    const css = fs.readFileSync(new URL('../src/client/workbench.css', import.meta.url), 'utf8');

    expect(trunk.motionPath).toBeUndefined();
    expect(trunkMarkup).not.toContain('graph-edge-flow');
    expect(branches).toHaveLength(2);
    expect(new Set(animatedEdges.map((edge) => edge.motionCycle)).size).toBe(1);
    expect(animatedEdges.every((edge) => Math.abs((edge.motionLength + GRAPH_EDGE_FLOW_DASH_LENGTH) / edge.motionTravel - 72) < 0.01)).toBe(true);
    expect(animatedEdges.every((edge) => edge.motionTravel < edge.motionCycle && edge.motionKeyTime === edge.motionTravel / edge.motionCycle)).toBe(true);
    expect(animatedEdges.every((edge) => edge.motionBegin < 0)).toBe(true);
    expect(branchMarkup).toHaveLength(2);
    const [near, far] = branchMarkup;
    expect(near.match(/<animate attributeName="stroke-dashoffset"/g)).toHaveLength(2);
    expect(near.match(/<animate attributeName="opacity"/g)).toHaveLength(2);
    expect(near.match(/class="graph-edge-flow is-outbound"/g)).toHaveLength(1);
    expect(near.match(/class="graph-edge-flow is-inbound"/g)).toHaveLength(1);
    expect(near).toContain('values="30;');
    expect(near).toContain('values="-');
    expect(near).toContain('is-active');
    expect(far).toContain('is-idle');
    expect(far).toContain('graph-edge-base');
    expect(far).not.toContain('graph-edge-flow');
    expect(css).toContain('.graph-edge-flow { fill: none; stroke-width: calc(5px / var(--graph-scale, 1));');
    expect(css).not.toMatch(/graph-edge-glow|graph-dash-flow|graph-ambient-flow/);
  });
});
