import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';

import { ProjectOverview } from '../src/client/WorkspacePages.jsx';

const PROJECT_CARD_ID = 'dsh-workbench-default-card-v1-workbench';
const OTHER_CARD_ID = 'synthetic-same-name-card';

function render(cards) {
  const adapter = {
    listOperatingProjects: async () => [],
    listGitHubUpgradeReleases: async () => [],
    addOperatingProjectCapability: async () => {},
  };
  return renderToStaticMarkup(React.createElement(ProjectOverview, {
    adapter,
    cards,
    starterCardIds: new Set(),
    agents: [],
    handoffs: [],
    displayGoals: new Map(),
    projectProgress: [],
    busy: false,
    onSelectCard() {},
    onViewHandoff() {},
    onSaveProjectProgress: async () => true,
    executionStatus: status => status,
    statusForTask: task => task.execution?.status ?? 'unknown',
    formatDate: () => '',
    query: '',
    onQueryChange() {},
  }));
}

function panelCardId(markup) {
  const panel = markup.indexOf('aria-label="GitHub 发布"');
  assert.notEqual(panel, -1, 'the GitHub release panel should be visible');
  const sections = [...markup.matchAll(/<section class="overview-project" data-operating-card="([^"]+)"/g)];
  return sections.filter(item => item.index < panel).at(-1)?.[1] ?? null;
}

test('GitHub release panel stays on the fixed card with same-name cards, before and after rename', () => {
  const noise = { id: OTHER_CARD_ID, title: '同名噪声卡', projectName: 'AI一人公司', responsibleAgentId: null, metrics: [] };
  const fixed = { id: PROJECT_CARD_ID, title: '工作台项目卡', projectName: 'AI一人公司', responsibleAgentId: null, metrics: [] };
  const sameNameMarkup = render([noise, fixed]);
  assert.equal((sameNameMarkup.match(/aria-label="GitHub 发布"/g) ?? []).length, 1);
  assert.equal(panelCardId(sameNameMarkup), PROJECT_CARD_ID);

  const renamedMarkup = render([noise, { ...fixed, title: '经营工作台', projectName: 'AI经营工作台' }]);
  assert.equal((renamedMarkup.match(/aria-label="GitHub 发布"/g) ?? []).length, 1);
  assert.equal(panelCardId(renamedMarkup), PROJECT_CARD_ID);
});
