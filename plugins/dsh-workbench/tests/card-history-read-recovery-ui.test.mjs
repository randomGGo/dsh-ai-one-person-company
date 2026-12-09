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
  const replacement = { ...summary, id:'fixture-task-replacement', goal:'刷新后的另一条交办', execution:{ status:'running' } };
  const data = { cards:[card,otherCard], agents:[], handoffs:[], overviewHandoffs:[summary], sharedWorkspace:true,
    todoOverviewCapability:true, taskDetailScopeCapability:true, taskHistoryBodyScopeCapability:true };
  const unreadableOnThisCard = { handoffId: task.id, goal: task.goal, cardId: card.id };
  const unreadableOnOtherCard = { handoffId: 'fixture-other-unreadable', goal: '卡片乙不可读交办', cardId: otherCard.id };
  const lostCard = { ...card, id:'archived-card', title:'同成员的已归档卡片', groupName:'旧业务',
    responsibleAgentId:task.agentId, archivedAt:'2026-11-26T02:00:00Z', updatedAt:'2026-11-26T03:00:00Z' };
  const sameTitle = { ...lostCard, id:'other-archive-02', responsibleAgentId:null };
  const oldTask = { ...task, id:'fixture-archived-task', requestId:'fixture-create-archived', cardId:lostCard.id, goal:'已归档卡片的原交办',
    snapshot:{...task.snapshot, card:lostCard}, execution:{status:'completed', result:{summary:'归档前的原成果'}} };
  const person = { id:task.agentId, name:'合成 Agent', status:'disabled', projectName:'原归档项目', positionId:'checker',
    archivedAt:'2026-11-26T01:10:00Z' };
  const sameName = { ...person, id:'other-agent', projectName:'另一归档项目', positionId:null, archivedAt:null };
  const catalog = { positions:[{id:'checker', name:'交付审核'}], skills:[], inactiveAgents:[sameName,person] };
  const sameNameTask = { ...task, id:'different-agent-task', agentId:sameName.id, goal:'其他同名成员的交办',
    snapshot:{...task.snapshot, agent:sameName} };
  const memberTasks = [task, oldTask, sameNameTask];
  const memberWorkspace = { ...data, companyRolesCapability:true, taskArchiveCapability:true,
    organizationCatalog:catalog,
    overviewHandoffs:memberTasks.map(({requestId,...entry}) => entry),
    unreadableHandoffs:[{handoffId:'member-broken-task', goal:'原成员暂不可读', cardId:card.id, agentId:person.id},
      {...unreadableOnOtherCard, agentId:sameName.id}] };
  const archiveWorkspace = { ...data, cardArchiveCapability:true, organizationCatalog:catalog,
    overviewHandoffs:[oldTask, task].map(({requestId,...entry}) => entry) };
  const readFixture = () => {
    if (window.archivedAgentFixture) return memberWorkspace;
    if (window.archivedCardFixture) return archiveWorkspace;
    if (window.unreadableMode === 'offline') throw Error('合成工作台读取失败');
    if (window.unreadableMode === 'broken') return { ...data, overviewHandoffs: [], unreadableHandoffs: [unreadableOnThisCard, unreadableOnOtherCard] };
    if (window.unreadableMode === 'fixed') return { ...data, unreadableHandoffs: [unreadableOnOtherCard] };
    if (window.replaceCardSummary) return { ...data, overviewHandoffs: [replacement, summary] };
    return data;
  };
  window.fixtureReadCalls = [];
  const history = async (cardId, ids) => {
    const mode = window.historyOutcome;
    window.fixtureReadCalls.push([cardId,ids,mode]);
    if (window.archivedAgentFixture) return { ...memberWorkspace, detailCardId:cardId, detailHandoffIds:ids,
      handoffs:memberTasks.filter(item => item.cardId === cardId && ids.includes(item.id))
        .map(item => mode === 'wrong-agent' ? {...item, agentId:sameName.id} : item) };
    if (mode === 'failure') throw Error('合成卡片详情读取故障');
    if (mode === 'held') await new Promise(resolve => { window.finishHeldHistory = resolve; });
    if (window.archivedCardFixture) return { ...archiveWorkspace, detailCardId:cardId, detailHandoffIds:ids,
      handoffs: mode === 'wrong-card' ? [] : [oldTask] };
    if (mode === 'archived') data.cards = [otherCard];
    return { ...data, detailCardId:cardId, detailHandoffIds:ids, handoffs:mode === 'wrong-card' ? [] : [task] };
  };
  const adapter = {
    getWorkspace: async () => ({ ...readFixture(), handoffs: window.archivedAgentFixture ? memberTasks : window.unreadableMode === 'broken' ? [] : [task] }),
    getWorkspaceOverview: async () => readFixture(),
    getWorkspaceDetail: async (cardId) => history(cardId, [task.id]),
    getWorkspaceTaskHistory: history,
    getHandoff: async () => {
      const original = window.archivedCardFixture ? oldTask : task;
      return { ...original, cardId:otherCard.id, snapshot:{ ...original.snapshot, card:otherCard } };
    },
    listArchivedCards: async () => [lostCard,sameTitle],
    listArchivedTasks: async () => [],
    changeTaskArchive: async () => { throw Error('unexpected-task-archive-write'); },
    setCardArchived: async () => { throw Error('unexpected-card-archive-write'); },
    previewAgentReactivation: async agentId => {
      if (agentId !== person.id) throw Error('unexpected-reactivation-preview');
      return { cards:[], reports:[], blockers:[], previewDigest:'a'.repeat(64), reactivationAllowed:true };
    },
    reactivateAgent: async () => { throw Error('unexpected-reactivation'); },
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

async function withCardList(run, unreadableMode = null, archivedAgentFixture = false, archivedCardFixture = false) {
  const browser = await chromium.launch({ channel:'msedge', headless:true,
    args:['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport:{ width:900,height:700 }, serviceWorkers:'block' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(2500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content:styles });
    await page.evaluate(flags => Object.assign(window, flags), { unreadableMode, archivedAgentFixture, archivedCardFixture });
    await page.addScriptTag({ content:bundle });
    await page.getByRole('navigation', { name:'工作台主导航' }).getByRole('button', { name:'关系画布', exact:true }).press('Enter');
    const list = page.getByRole('button',{ name:'卡片列表', exact:true });
    await list.press('Enter');
    const cardSearch = page.getByRole('searchbox',{ name:'查找卡片', exact:true });
    await cardSearch.fill('合成业务卡');
    await run({ page, list, cardSearch });
  } finally { try { await context.close(); } finally { await browser.close(); } }
}

async function withHistory(run, unreadableMode = null) {
  return withCardList(async ({ page, list, cardSearch }) => {
    await page.getByRole('button',{ name:'合成业务卡甲', exact:true }).press('Enter');
    const history = page.getByRole('region',{ name:'此卡片的运行历史', exact:true });
    const open = history.getByRole('button',{ name:/^合成卡片交办/u });
    const search = history.getByRole('searchbox',{ name:'查找本卡交办', exact:true });
    await run({ page, list, cardSearch, history, search, open });
  }, unreadableMode);
}

it('opens original tasks from a disabled member and returns to the same history filter and row', () => withCardList(async ({ page }) => {
  await page.getByRole('navigation',{name:'工作台主导航'}).getByRole('button',{name:'归档',exact:true}).press('Enter');
  const archiveSearch = page.getByRole('searchbox',{name:'查找已归档或已停用成员'});
  await archiveSearch.fill('合成 Agent');
  await page.getByText('匹配 2 位归档或停用成员',{exact:true}).waitFor();
  const archived = page.locator('.agent-archived-roster .agent-retirement-preview').first();
  await archived.getByRole('heading',{name:'合成 Agent · 已归档',exact:true}).waitFor();
  expect(await archived.locator('time').getAttribute('datetime')).toBe('2026-11-26T01:10:00Z');
  const legacy = page.getByRole('region',{name:/另一归档项目/});
  await legacy.getByRole('heading',{name:'合成 Agent · 当前停用',exact:true}).waitFor();
  expect(await legacy.locator('time').count()).toBe(0);
  await page.getByText('fixture-agent',{exact:true}).waitFor();
  await page.getByText('other-agent',{exact:true}).waitFor();
  await archiveSearch.fill('原归档项目');
  await page.getByText('匹配 1 位归档或停用成员',{exact:true}).waitFor();
  await archiveSearch.fill('交付审核');
  await page.getByText('匹配 1 位归档或停用成员',{exact:true}).waitFor();
  await archiveSearch.fill('找不到的岗位');
  await page.getByRole('group',{name:'已归档或已停用成员恢复'}).getByRole('status').filter({hasText:'没有匹配的归档或停用成员。'}).waitFor();
  await archiveSearch.fill('FIXTURE-AGENT');
  const member = page.getByRole('region',{name:'合成 Agent 重新启用 · 原归档项目 · fixture-agent',exact:true});
  await member.getByText('查看历史交办',{exact:true}).press('Enter');
  const history = member.getByRole('region',{name:'该成员的历史交办'});
  await history.getByText('该成员有 1 条交办暂不可读。',{exact:true}).waitFor();
  expect(await history.getByRole('button',{name:/其他同名成员的交办/}).count()).toBe(0);
  const search = history.getByRole('searchbox',{name:'查找该成员交办'});
  await search.fill('任务编号：member-broken-task');
  await history.getByText('原成员暂不可读 · 编号 member-broken-task',{exact:true}).waitFor();
  await search.fill('合成卡片交办');
  await page.evaluate(() => { window.historyOutcome = 'wrong-agent'; });
  const first = history.getByRole('button',{name:/^合成卡片交办/});
  await first.press('Enter');
  await history.getByText('任务不属于该归档成员。',{exact:true}).waitFor();
  await page.evaluate(() => { window.historyOutcome = null; });
  await history.getByRole('button',{name:'重试读取任务',exact:true}).press('Enter');
  const back = page.getByRole('button',{name:'返回已归档成员',exact:true});
  await back.press('Enter');
  expect(await archiveSearch.inputValue()).toBe('FIXTURE-AGENT');
  expect(await search.inputValue()).toBe('合成卡片交办');
  await expect.poll(() => first.evaluate(el => document.activeElement === el)).toBe(true);
  await search.fill('已归档卡片的原交办');
  const second = history.getByRole('button',{name:/^已归档卡片的原交办/});
  await second.press('Enter');
  await page.getByText(/执行结果：归档前的原成果/).waitFor();
  await back.press('Enter');
  expect(await search.inputValue()).toBe('已归档卡片的原交办');
  await expect.poll(() => second.evaluate(el => document.activeElement === el)).toBe(true);
  await member.getByRole('button',{name:'预览重新启用',exact:true}).press('Enter');
  const confirmation = member.getByRole('button',{name:'确认仅重新启用',exact:true});
  await confirmation.waitFor();
  await archiveSearch.fill('other-agent');
  await confirmation.waitFor({state:'hidden'});
  await archiveSearch.fill('fixture-agent');
  await confirmation.waitFor();
}, null, true), 15000);

it('keeps an archived card’s read and retry on the original task and preserves history on return', () => withCardList(async ({ page, cardSearch }) => {
  await page.setViewportSize({ width:720, height:690 });
  const panel = page.locator('.overview-card-archives');
  const archive = panel.getByText('已归档卡片',{exact:true});
  await archive.press('Enter');
  const archiveSearch = panel.getByRole('searchbox',{name:'查找已归档卡片'});
  await archiveSearch.fill('旧业务');
  await panel.getByText('匹配 2 张归档卡片',{exact:true}).waitFor();
  await panel.getByRole('region',{name:/卡片编号末尾 ved-card/}).waitFor();
  await panel.getByRole('region',{name:/卡片编号末尾 chive-02/}).waitFor();
  await archiveSearch.fill('合成 Agent');
  await panel.getByText('匹配 1 张归档卡片',{exact:true}).waitFor();
  await archiveSearch.fill('不存在的卡片');
  await panel.getByText('没有匹配的归档卡片。',{exact:true}).waitFor();
  await archiveSearch.fill('卡片编号：archived-card');
  const card = panel.getByRole('region',{name:/卡片编号末尾 ved-card/});
  expect(await card.locator('time').getAttribute('datetime')).toBe('2026-11-26T02:00:00Z');
  await card.getByRole('button',{name:'查看历史任务',exact:true}).press('Enter');
  const history = panel.getByRole('region',{name:'此卡片的运行历史',exact:true});
  const search = history.getByRole('searchbox',{name:'查找本卡交办',exact:true});
  await search.fill('任务编号：fixture-archived-task');
  const taskRow = history.getByRole('listitem').filter({hasText:'已归档卡片的原交办'});
  const taskButton = taskRow.getByRole('button',{name:/^已归档卡片的原交办/u});
  const notice = page.getByRole('region',{name:'任务详情读取',exact:true});

  await page.evaluate(() => { window.historyOutcome = 'held'; });
  await taskButton.press('Enter');
  await taskRow.getByRole('button',{name:'停止等待读取',exact:true}).waitFor();
  await archive.press('Enter');
  await notice.getByRole('button',{name:'停止等待读取',exact:true}).press('Enter');
  await expect.poll(() => archive.evaluate(element => document.activeElement === element)).toBe(true);
  await page.evaluate(() => window.finishHeldHistory());

  await archive.press('Enter');
  await search.fill('任务编号：fixture-archived-task');
  await page.evaluate(() => { window.historyOutcome = 'failure'; });
  await taskButton.press('Enter');
  await taskRow.getByText('暂时无法读取这条交办。可以在此重试，当前筛选会保留。',{exact:true}).waitFor();
  expect(await notice.count()).toBe(1);
  await page.evaluate(() => { window.historyOutcome = 'wrong-card'; });
  const retry = taskRow.getByRole('button',{name:'重试读取任务',exact:true});
  await retry.press('Enter');
  await taskRow.getByText('任务所属卡片与当前来源不一致。',{exact:true}).waitFor();
  await page.evaluate(() => { window.historyOutcome = null; });
  await retry.press('Enter');
  const detail = page.getByRole('region',{name:'已归档卡片的历史交办详情',exact:true});
  await detail.getByText('归档前的原成果',{exact:false}).waitFor();
  await detail.getByRole('button',{name:'返回已归档卡片',exact:true}).press('Enter');
  expect(await archiveSearch.inputValue()).toBe('卡片编号：archived-card');
  expect(await search.inputValue()).toBe('任务编号：fixture-archived-task');
  expect(await cardSearch.inputValue()).toBe('合成业务卡');
  await expect.poll(() => taskButton.evaluate(element => document.activeElement === element)).toBe(true);
  expect(await page.evaluate(() => window.fixtureReadCalls)).toEqual(['held','failure','wrong-card',null]
    .map(mode => ['archived-card',['fixture-archived-task'],mode]));
}, null, false, true), 15000);

it('keeps read recovery bound to the original task when an overview card starts showing another handoff', () => withCardList(async ({ page }) => {
  const nav = page.getByRole('navigation', { name:'工作台主导航' });
  const refresh = page.getByRole('button', { name:'刷新工作台', exact:true });
  for (const [view, searchLabel] of [['卡片列表', '查找卡片'], ['项目总览', '查找项目']]) {
    if (view === '卡片列表') {
      await nav.getByRole('button', { name:'关系画布', exact:true }).press('Enter');
      await page.getByRole('button', { name:'卡片列表', exact:true }).press('Enter');
    } else {
      await nav.getByRole('button', { name:view, exact:true }).press('Enter');
    }
    await page.evaluate(() => { window.replaceCardSummary = false; window.historyOutcome = 'failure'; });
    await refresh.press('Enter');
    const search = page.getByRole('searchbox', { name:searchLabel, exact:true });
    await search.fill('合成业务卡甲');
    const card = page.locator('.workspace-business-card').filter({ has: page.getByRole('button', { name:'合成业务卡甲', exact:true }) });
    const original = card.getByRole('button', { name:/^查看交办：合成卡片交办/u });
    const feedback = page.getByRole('region', { name:'任务详情读取', exact:true });
    await original.press('Enter');
    await feedback.getByRole('button', { name:'重试读取任务', exact:true }).waitFor();
    expect(await card.getByRole('region', { name:'任务详情读取', exact:true }).count()).toBe(1);
    await page.evaluate(() => { window.replaceCardSummary = true; });
    await refresh.press('Enter');
    await card.getByRole('button', { name:/^查看交办：刷新后的另一条交办/u }).waitFor();
    await feedback.getByText(/无法打开任务详情.*合成卡片交办/u).waitFor();
    expect(await card.getByRole('region', { name:'任务详情读取', exact:true }).count()).toBe(0);

    await page.evaluate(() => { window.historyOutcome = 'held'; });
    await feedback.getByRole('button', { name:'重试读取任务', exact:true }).press('Enter');
    await page.waitForFunction(() => typeof window.finishHeldHistory === 'function');
    await feedback.getByRole('button', { name:'停止等待读取', exact:true }).press('Enter');
    await search.and(page.locator(':focus')).waitFor();
    expect(await search.inputValue()).toBe('合成业务卡甲');
    expect(await page.evaluate(() => window.fixtureReadCalls.at(-1))).toEqual(['card-a', ['fixture-task-a'], 'held']);
    await page.evaluate(() => { window.finishHeldHistory(); window.finishHeldHistory = undefined; });
    await feedback.waitFor({ state:'hidden' });
  }
}), 20_000);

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
