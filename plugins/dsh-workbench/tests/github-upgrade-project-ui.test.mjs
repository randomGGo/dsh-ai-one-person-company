import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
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

test('shows transferred acceptance as read-only evidence beside the local decision', async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { GitHubUpgradeChecklist } from './GitHubUpgrade.jsx';
        const item = { id:'task-archive', title:'任务归档与还原', action:'归档并还原', expected:'原编号保留', basis:'发行说明' };
        window.reads = 0;
        const adapter = { getGitHubUpgradeChecklist: async () => {
          window.reads++;
          return { status:'pending', recoveredFromArchive:true, checklist:[item], tag:'v0.1.74', baselineTag:'v0.1.73', checksVersion:0,
            sourceReceipts:[{ status:'accepted', decidedAt:'2026-12-09T08:00:01Z', updatedAt:'2026-12-09T08:00:03Z', reason:null,checkHistoryIncomplete:true,
              checks:[{ ...item, result:'passed', recordedAt:'2026-12-09T08:00:03Z' }] }] };
        } };
        createRoot(document.getElementById('root')).render(<GitHubUpgradeChecklist adapter={adapter}
          handoff={{ id:'fixture', githubUpgradeStatus:'pending' }} onDecision={() => {}} formatDate={value => value} />);
      `,
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.setContent('<main id="root"></main>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByText('打开升级验收单', { exact: true }).press('Enter');
    await page.getByText('查看来源验收记录', { exact: true }).press('Enter');
    await page.getByText('已签收 · 2026-12-09T08:00:01Z', { exact: true }).waitFor();
    await page.getByText('旧版部分检查变更缺少时间。这里显示可核对的来源记录。', { exact: true }).waitFor();
    await page.getByText('任务归档与还原 · 已通过 · 2026-12-09T08:00:03Z', { exact: true }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: '任务归档与还原实机通过' }).isChecked(), false);
    assert.equal(await page.getByRole('button', { name: '签收验收单', exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => window.reads), 1);
  } finally {
    await browser.close();
  }
}, 12000);
