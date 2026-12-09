import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

async function withPage(run) {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ProjectSourceAttention, sourceAttentionSummary } from './OperationsHome.jsx';
        import { ProjectDouyin } from './ProjectDouyin.jsx';
        const root = createRoot(document.getElementById('root'));
        const adapter = { setOperationsAttentionVisibility: async input => input };
        window.opened = [];
        window.renderDouyin = () => {
          const card = { id: 'card-1', title: '抖音原项目', responsibleAgentId: 'owner-1' };
          const snapshot = { id: 'saved-project-works', accountIdentity: 'synthetic-account', observedAt: '2026-12-09T00:00:00.000Z',
            works: [{ workId: 'public-work', title: '已保存的公开作品', releaseDate: '2026-12-08', metrics: { playCount: '0' } }] };
          let binding = { accountIdentity: snapshot.accountIdentity, cardId: card.id, lastStatus: 'disconnected' };
          const douyin = {
            async getProjectDouyin() { return { binding, disabled: false, observedSnapshot: snapshot, history: [snapshot] }; },
            async getDouyinObservationState() { return { binding, accounts: [binding] }; },
            async listDouyinObservationSnapshots() { return []; },
            async listDouyinObservationDrafts() { return []; },
            async listDouyinTrialRecords() { return []; },
            async probeDouyinAccount(input) {
              if (input.cardId !== card.id) throw new Error('project mismatch');
              binding = { ...binding, lastStatus: 'account_ready' };
              return { status: 'ok', accountIdentity: binding.accountIdentity };
            },
          };
          root.render(<ProjectDouyin adapter={douyin} card={card} />);
        };
        window.renderIssue = item => root.render(<ProjectSourceAttention adapter={adapter} items={[sourceAttentionSummary(item)]}
          onChanged={() => {}} onOpen={issue => window.opened.push({ id: issue.id, cardId: issue.cardId, source: issue.source, severity: issue.severity })} />);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await run(page);
  } finally {
    await browser.close();
  }
}

it('keeps red and yellow actions on the same issue and preserves green repair history', async () => {
  await withPage(async page => {
    page.setDefaultTimeout(1500);
    const red = { id: 'source:synthetic-issue', cardId: 'card-1', source: 'github', severity: 'red', reason: 'github-project-traffic-access-denied',
      startedAt: '2026-12-09T00:00:00.000Z' };
    await page.evaluate(item => window.renderIssue(item), red);
    const alert = page.locator('[data-issue-id="source:synthetic-issue"]');
    await alert.getByText('需要你处理 · GitHub 连接待核对', { exact: true }).waitFor();
    const details = alert.getByText('查看影响和处理方法', { exact: true });
    await details.press('Enter');
    await alert.getByText('核对 GitHub CLI 登录账号对该仓库的流量读取权限，再刷新数据。', { exact: true }).waitFor();
    const locate = alert.getByRole('button', { name: '定位GitHub处理入口', exact: true });
    await locate.press('Enter');
    await page.waitForFunction(() => window.opened.length === 1);
    expect(await page.evaluate(() => window.opened)).toEqual([
      { id: red.id, cardId: red.cardId, source: red.source, severity: 'red' },
    ]);
    expect(await locate.evaluate(node => document.activeElement === node)).toBe(true);

    const yellow = { ...red, severity: 'yellow', reason: 'github-project-traffic-rate-limited' };
    await page.evaluate(item => window.renderIssue(item), yellow);
    await alert.getByText('等待重试 · GitHub 连接待核对', { exact: true }).waitFor();
    await alert.getByRole('button', { name: '定位GitHub处理入口', exact: true }).press('Enter');
    await page.waitForFunction(() => window.opened.length === 2);
    expect(await page.evaluate(() => window.opened[1])).toEqual({
      id: red.id, cardId: red.cardId, source: red.source, severity: 'yellow',
    });

    const green = { ...yellow, severity: 'green',
      resolvedAt: '2026-12-09T01:00:00.000Z', visibility: 'show',
      evidence: { id: 'synthetic-traffic-snapshot', kind: 'github-traffic', capturedAt: '2026-12-09T01:00:00.000Z' } };
    await page.evaluate(item => window.renderIssue(item), green);
    const history = page.getByText('查看连接修复记录', { exact: true });
    await history.press('Enter');
    const entry = page.getByRole('listitem').filter({ hasText: 'GitHub 连接已恢复' });
    await entry.getByText('synthetic-traffic-snapshot', { exact: true }).waitFor();
    await entry.getByText('已重新读取流量数据。', { exact: true }).waitFor();
    expect(await page.getByRole('button', { name: '定位GitHub处理入口', exact: true }).count()).toBe(0);
    expect(await page.locator('[data-attention="green"]').getByRole('button', { name: '收起', exact: true }).count()).toBe(1);
    expect(await page.evaluate(() => window.opened)).toHaveLength(2);

    await page.evaluate(item => window.renderIssue(item), { ...green, evidence: null });
    await page.getByRole('listitem').getByText('历史修复待核对', { exact: false }).waitFor();
    expect(await page.getByText('已重新读取流量数据。', { exact: true }).count()).toBe(0);
  });
}, 30_000);

it('reconnects a restored Douyin account on its original project without closing its settings', async () => {
  await withPage(async page => {
    page.setDefaultTimeout(1500);
    await page.evaluate(() => window.renderDouyin());
    const project = page.getByRole('region', { name: '抖音项目观察' });
    await project.getByText('连接中断 · 请核对登录账号', { exact: true }).waitFor();
    await project.getByText('已保存的公开作品', { exact: true }).waitFor();
    expect(await project.getByRole('button', { name: '读取最近作品' }).count()).toBe(0);
    await project.getByText('重新连接', { exact: true }).press('Enter');
    await project.getByRole('button', { name: '核对当前账号' }).click();
    await project.getByRole('button', { name: '读取最近作品' }).waitFor();
    expect(await project.getByRole('button', { name: '核对当前账号' }).isVisible()).toBe(true);
    await project.getByText('已保存的公开作品', { exact: true }).waitFor();
  });
}, 30_000);
