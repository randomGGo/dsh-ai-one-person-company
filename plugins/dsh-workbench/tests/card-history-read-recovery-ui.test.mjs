import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { beforeAll, expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const styles = ['workbench.css', 'interface.css', 'card-run-history.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { Workbench } from './Workbench.jsx';
  const card = { id:'card-a', title:'合成业务卡甲', projectName:'合成项目', metrics:[] };
  const otherCard = { ...card, id:'card-b', title:'合成业务卡乙' };
  const task = { id:'fixture-task-a', requestId:'fixture-create-a', cardId:card.id, agentId:'fixture-agent', goal:'合成卡片交办',
    createdAt:'2026-11-25T02:00:00Z', snapshot:{ card:{ ...card, description:'历史合成交办的冻结资料' }, agent:{ id:'fixture-agent', name:'合成 Agent' } }, execution:{ status:'completed' } };
  const { requestId, ...summary } = task;
  const data = { cards:[card,otherCard], agents:[], handoffs:[], overviewHandoffs:[summary],
    todoOverviewCapability:true, taskDetailScopeCapability:true, taskHistoryBodyScopeCapability:true };
  const unreadableOnThisCard = { handoffId: task.id, goal: task.goal, cardId: card.id };
  const unreadableOnOtherCard = { handoffId: 'fixture-other-unreadable', goal: '卡片乙不可读交办', cardId: otherCard.id };
  const readFixture = () => {
    if (window.unreadableMode === 'offline') throw Error('合成工作台读取失败');
    if (window.unreadableMode === 'broken') return { ...data, overviewHandoffs: [], unreadableHandoffs: [unreadableOnThisCard, unreadableOnOtherCard] };
    if (window.unreadableMode === 'fixed') return { ...data, unreadableHandoffs: [unreadableOnOtherCard] };
    return data;
  };
  window.fixtureReadCalls = [];
  const history = async (cardId, ids) => {
    const mode = window.historyOutcome;
    window.fixtureReadCalls.push([cardId,ids,mode]);
    if (mode === 'failure') throw Error('合成卡片详情读取故障');
    if (mode === 'held') await new Promise(resolve => { window.finishHeldHistory = resolve; });
    if (mode === 'archived') data.cards = [otherCard];
    return { ...data, detailCardId:cardId, detailHandoffIds:ids, handoffs:mode === 'wrong-card' ? [] : [task] };
  };
  const adapter = {
    getWorkspace: async () => ({ ...readFixture(), handoffs: window.unreadableMode === 'broken' ? [] : [task] }),
    getWorkspaceOverview: async () => readFixture(),
    getWorkspaceDetail: async (cardId) => history(cardId, [task.id]),
    getWorkspaceTaskHistory: history,
    getHandoff: async () => ({ ...task, cardId:otherCard.id, snapshot:{ ...task.snapshot, card:otherCard } }),
  };
  createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
`;
let bundle;
beforeAll(async () => {
  bundle = (await build({ stdin:{ contents:fixture, resolveDir:fileURLToPath(client), loader:'jsx' },
    bundle:true, write:false, format:'iife', platform:'browser', loader:{ '.css':'empty' },
    define:{ 'process.env.NODE_ENV':'"test"', '__WORKBENCH_BUILT_AT__':'undefined' },
  })).outputFiles[0].text;
});

async function withHistory(run, unreadableMode = null) {
  const browser = await chromium.launch({ channel:'msedge', headless:true,
    args:['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport:{ width:900,height:700 }, serviceWorkers:'block' });
    page.setDefaultTimeout(2500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content:styles });
    await page.evaluate(value => { window.unreadableMode = value; }, unreadableMode);
    await page.addScriptTag({ content:bundle });
    const list = page.getByRole('group',{ name:'总览视图' }).getByRole('button',{ name:'卡片列表', exact:true });
    await list.press('Enter');
    const cardSearch = page.getByRole('searchbox',{ name:'查找卡片', exact:true });
    await cardSearch.fill('合成业务卡');
    await page.getByRole('button',{ name:'合成业务卡甲', exact:true }).press('Enter');
    const history = page.getByRole('region',{ name:'此卡片的运行历史', exact:true });
    const open = history.getByRole('button',{ name:/^合成卡片交办/u });
    const search = history.getByRole('searchbox',{ name:'查找本卡交办', exact:true });
    await run({ page, list, cardSearch, history, search, open });
  } finally { await browser.close(); }
}

it('distinguishes unreadable tasks from an empty card, matches its exact number and retries in place', () => withHistory(async ({ page, history, search, open }) => {
  await history.getByRole('status').filter({ hasText: '本卡有 1 条交办暂不可读。' }).waitFor();
  expect(await history.getByText('没有已读回的交办记录。', { exact:true }).count()).toBe(0);
  await search.fill('任务编号：fixture-other-unreadable');
  await history.getByText(/匹配 0 条/u).waitFor();
  expect(await history.getByText('卡片乙不可读交办', { exact:false }).count()).toBe(0);
  await search.fill('任务编号：fixture-task-a');
  await history.getByText('此任务属于本卡，详情暂不可读。', { exact:true }).waitFor();
  expect(await open.count()).toBe(0);
  const retry = history.getByRole('button', { name:'重新读取交办', exact:true });
  await page.evaluate(() => { window.unreadableMode='offline'; });
  await retry.press('Enter');
  await history.getByRole('alert').filter({ hasText: '重新读取失败，请重试。' }).waitFor();
  expect(await search.inputValue()).toBe('任务编号：fixture-task-a');
  await page.evaluate(() => { window.unreadableMode='fixed'; });
  await retry.press('Enter');
  await open.waitFor();
  await search.and(page.locator(':focus')).waitFor();
  expect(await history.getByText(/本卡有.*暂不可读/u).count()).toBe(0);
  expect(await search.inputValue()).toBe('任务编号：fixture-task-a');
  expect(await page.evaluate(() => window.fixtureReadCalls.length)).toBe(0);
}, 'broken'), 20_000);

it('keeps the scoped task read at its row and restores the history search when the row is filtered out', () => withHistory(async ({ page, history, search, open }) => {
  await page.evaluate(() => { window.historyOutcome='failure'; });
  await open.press('Enter');
  const taskRow = history.getByRole('listitem').filter({ has:page.getByRole('button',{ name:/^合成卡片交办/u }) });
  const rowFeedback = taskRow.getByRole('region',{ name:'任务详情读取', exact:true });
  await rowFeedback.getByText('暂时无法读取这条交办。可以在此重试，当前筛选会保留。',{ exact:true }).waitFor();
  expect(await rowFeedback.getByText('合成卡片详情读取故障',{ exact:true }).count()).toBe(0);
  await expect.poll(() => page.getByRole('region',{ name:'任务详情读取', exact:true }).count()).toBe(1);
  const retry = rowFeedback.getByRole('button',{ name:'重试读取任务', exact:true });
  await retry.and(page.locator(':focus')).waitFor();
  await page.evaluate(() => { window.historyOutcome='held'; });
  await retry.press('Enter');
  await page.waitForFunction(() => typeof window.finishHeldHistory === 'function');
  await search.fill('无匹配的合成交办');
  await history.getByRole('button',{ name:'停止等待读取', exact:true }).press('Enter');
  await search.and(page.locator(':focus')).waitFor();
  await page.evaluate(() => window.finishHeldHistory());
  expect(await history.isVisible()).toBe(true);
  expect(await search.inputValue()).toBe('无匹配的合成交办');
}), 20_000);

it('rejects a same-number fallback response for another card and can return to the initiating row', () => withHistory(async ({ page, history, open }) => {
  await page.evaluate(() => { window.historyOutcome='wrong-card'; });
  await open.press('Enter');
  const feedback = history.getByRole('region',{ name:'任务详情读取', exact:true });
  await feedback.getByText('任务所属卡片与当前历史记录不一致。',{ exact:true }).waitFor();
  await feedback.getByRole('button',{ name:'关闭读取提示', exact:true }).press('Enter');
  await open.and(page.locator(':focus')).waitFor();
  expect(await history.isVisible()).toBe(true);
}), 20_000);

it('returns to the card list when the card disappears in the authoritative task read', () => withHistory(async ({ page, list, cardSearch, open }) => {
  await page.evaluate(() => { window.historyOutcome='archived'; });
  await open.press('Enter');
  const archive = page.getByRole('region',{ name:'已删除卡片的历史交办详情', exact:true });
  await archive.getByRole('heading',{ name:'合成卡片交办', exact:true }).waitFor();
  const frozenDescription = archive.getByText('历史合成交办的冻结资料', { exact: false });
  expect(await frozenDescription.isVisible()).toBe(false);
  await archive.getByText('交办时的卡片资料', { exact: true }).press('Enter');
  await frozenDescription.waitFor();
  await archive.getByRole('button',{ name:'返回卡片列表', exact:true }).press('Enter');
  await list.and(page.locator(':focus')).waitFor();
  expect(await cardSearch.inputValue()).toBe('合成业务卡');
  await page.getByRole('button',{ name:'合成业务卡乙', exact:true }).waitFor();
  expect(await page.getByRole('button',{ name:'合成业务卡甲', exact:true }).count()).toBe(0);
}), 20_000);
