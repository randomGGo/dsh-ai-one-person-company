import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { beforeAll, expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const styles = ['workbench.css', 'interface.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { Workbench } from './Workbench.jsx';
  import { createFixtureAdapter } from '../preview/fixture.mjs';
  const adapter = createFixtureAdapter();
  const project = '合成项目';
  const card = (id, title, responsibleAgentId = null, projectName = project) => ({
    id, title, responsibleAgentId, projectName, groupName: null, description: '', metrics: [], updatedAt: '2026-11-25T01:00:00Z'
  });
  const agent = (id, name, projectName, status = 'enabled') => ({id, name, projectName, status});
  const cards = window.firstUseFixture ? [] : [card('empty', '未分配卡'), card('lost', '成员缺失卡', 'missing'),
    card('disabled', '成员停用卡', 'inactive'), card('mismatch', '成员跨项目卡', 'other'),
    card('healthy', '负责人可用卡', 'ready'), card('new-owner', '无候选成员卡', null, '独立项目')];
  const agents = [agent('ready', '本项目成员', project), agent('other', '其他项目成员', '其他项目')];
  if (window.questionRecoveryFixture) agents.push(agent('global-question', '合成问答成员', null));
  const inactive = agent('inactive', '原项目成员', project, 'disabled');
  const base = adapter.getWorkspace();
  const writes = window.writes = { cards: [], agents: [], handoffs: [], starts: 0 };
  const receipts = new Map();
  const handoffs = [];
  const targets = [];
  const nativeTextAuthorizations = [];
  const archived = [];
  if (window.staleCardFixture) {
    cards.push(card('replacement', '备用合成卡', 'ready'));
    window.archiveSelectedCard = () => cards.splice(cards.findIndex(item => item.id === 'healthy'), 1);
  }
  adapter.getWorkspace = async () => structuredClone({...await base, cards, agents, handoffs, unassignedTargets: targets, nativeTextAuthorizations, teamProposalAgents: [inactive],
    ...(window.guidedOwnerFixture ? { unassignedTargetHandoffCapability: true } : {}),
    cardArchiveCapability: Boolean(window.cardArchiveFixture)});
  if (window.guidedOwnerFixture) {
    adapter.persistentPreview = true;
    adapter.getGenericArchiveState = async () => ({ status: 'unavailable' });
    adapter.saveUnassignedTarget = async input => {
      const saved = { ...input, id: 'first-target', status: 'pending_attribution', cardId: null, createdAt: '2026-11-25T01:00:00Z' };
      targets.push(saved);
      return structuredClone(saved);
    };
    adapter.updateUnassignedTargetCard = async ({ targetId, cardId, expectedCardId }) => {
      const target = targets.find(item => item.id === targetId);
      if (target.cardId !== expectedCardId) throw Error('合成关联已变化');
      target.cardId = cardId;
      return structuredClone(target);
    };
    adapter.createUnassignedTargetHandoff = async ({ targetId }) => {
      const target = targets.find(item => item.id === targetId);
      const card = cards.find(item => item.id === target.cardId);
      const saved = await adapter.createHandoff({ cardId: card.id, agentId: card.responsibleAgentId, goal: target.goal });
      target.handoffId = saved.id;
      return saved;
    };
  }
  if (window.cardArchiveFixture) {
    adapter.sharedBridge = true;
    writes.archives = [];
    window.archiveReads = [];
    window.blockArchive = true;
    const original = cards.find(item => item.id === 'healthy');
    handoffs.push({id: 'archive-history', cardId: original.id, agentId: 'ready', requestId: 'archive-history-request',
      goal: '已完成的合成交付', createdAt: '2026-11-25T01:00:00Z', status: 'pending_execution_adapter',
      snapshot: { card: structuredClone(original), agent: agents[0] }, execution: { status: 'completed', result: { summary: '合成历史结果' }}});
    adapter.getHandoff = async id => structuredClone(handoffs.find(task => task.id === id));
    adapter.listArchivedCards = async () => structuredClone(archived);
    const moveCard = input => {
      const before = input.archived ? cards : archived;
      const after = input.archived ? archived : cards;
      const index = before.findIndex(item => item.id === input.cardId && item.updatedAt === input.expectedUpdatedAt);
      if (index < 0) throw Error('card-archive-conflict');
      const [card] = before.splice(index, 1);
      const saved = { ...card, archivedAt: input.archived ? '2026-11-27T06:00:00Z' : null, updatedAt: '2026-11-27T06:00:00Z',
        ...(input.restoreOwnerId !== undefined ? { responsibleAgentId: input.restoreOwnerId } : {}) };
      after.push(saved);
      return structuredClone(saved);
    };
    window.changeCardArchiveInOtherWindow = archive => {
      const current = (archive ? cards : archived).find(item => item.id === original.id);
      return moveCard({ cardId: original.id, archived: archive, expectedUpdatedAt: current.updatedAt });
    };
    window.archiveUnavailableOwner = () => moveCard({ cardId: 'disabled', archived: true, expectedUpdatedAt: '2026-11-25T01:00:00Z' });
    adapter.setCardArchived = async input => {
      writes.archives.push(input);
      if (window.blockArchive) return { status: 'blocked', cardId: input.cardId, reasons: ['pending-target', 'pending-delivery-acceptance'] };
      if (window.archiveInterruption === 'before') throw new Error('合成连接断开');
      const saved = moveCard(input);
      if (window.archiveInterruption === 'after') throw new Error('合成回执丢失');
      return saved;
    };
  }
  if (window.targetRecoveryFixture) {
    adapter.persistentPreview = true;
    window.targetAttempts = [];
    adapter.saveUnassignedTarget = input => {
      window.targetAttempts.push(input);
      return new Promise(resolve => {
        window.receiveTargetSave = () => {
          const saved = targets.find(target => target.requestId === input.requestId) ?? {
            ...input, id: 'first-target', createdAt: '2026-11-25T01:00:00Z', status: 'pending_attribution', cardId: null,
          };
          if (!targets.includes(saved)) targets.push(saved);
          resolve(structuredClone(saved));
        };
      });
    };
    window.addUnmatchedTarget = () => targets.push({ ...window.targetAttempts[0], requestId: 'unrelated-request', id: 'unrelated-target', status: 'pending_attribution', cardId: null });
  }
  adapter.getCard = async id => {
    if (!window.cardArchiveFixture) return structuredClone(cards.find(item => item.id === id));
    window.archiveReads.push(id);
    if (window.failArchiveRead) throw new Error('合成读取失败');
    const saved = [...cards, ...archived].find(item => item.id === id);
    return saved && structuredClone({ ...saved, archivedAt: saved.archivedAt ?? null });
  };
  adapter.saveCard = async input => {
    writes.cards.push(input);
    const saved = cards.find(item => item.id === input.id) ?? card(input.id, input.title);
    Object.assign(saved, { responsibleAgentId: input.responsibleAgentId, projectName: input.projectName, groupName: input.groupName, description: input.description });
    if (!cards.includes(saved)) cards.push(saved);
    return structuredClone(saved);
  };
  adapter.createAgent = async input => {
    writes.agents.push(input);
    if (window.failFirstAgentSave && writes.agents.length === 1) throw Error('合成成员写入前断开');
    const saved = agent('created', input.name, input.projectName);
    agents.push(saved);
    receipts.set(input.requestId, saved);
    if (window.loseAgentReceipt) throw Error('合成成员回执丢失');
    return saved;
  };
  adapter.getAgentCreateReceipt = async ({requestId}) => receipts.get(requestId) ?? null;
  adapter.createHandoff = async input => {
    writes.handoffs.push(input);
    if (window.staleCardFixture) {
      if (window.loseFirstHandoffBeforeWrite && writes.handoffs.length === 1) throw Error('合成断开');
      if (input.cardId === 'healthy' && !cards.some(item => item.id === input.cardId)) throw Error('card-archived');
    } else if (!window.firstUseFixture) throw Error('交办测试到达保存入口');
    const saved = { ...input, id: 'first-handoff', createdAt: '2026-11-25T01:00:00Z', status: 'pending_execution_adapter',
      snapshot: { card: cards.find(card => card.id === input.cardId), agent: agents.find(agent => agent.id === input.agentId) },
      execution: { status: 'pending' } };
    handoffs.push(saved);
    return structuredClone(saved);
  };
  adapter.executeHandoff = async () => { writes.starts++; throw Error('不应执行合成交办'); };
  if (window.questionRecoveryFixture) {
    adapter.getNativeTextAuthorization = async () => null;
    adapter.getNativeTextAuthorizationPreview = async () => { throw Error('不应预览问答授权'); };
    adapter.issueNativeTextAuthorization = async () => { throw Error('不应签发问答授权'); };
    let saved;
    adapter.createHandoff = input => {
      writes.handoffs.push(input);
      return new Promise(resolve => {
        window.receiveQuestionSave = () => {
          if (!saved) {
            saved = { ...input, id: 'saved-question', createdAt: '2026-11-25T01:00:00Z', status: 'pending_execution_adapter',
              snapshot: { purpose: 'query', card: cards.find(card => card.id === input.cardId) ?? null,
                agent: agents.find(agent => agent.id === input.agentId), ...(input.queryScope ? { queryScope: input.queryScope } : {}),
                queryThread: { threadId: 'question-thread', turnNumber: 1 }, queryHistory: [] }, execution: { status: 'pending' } };
            handoffs.push(saved);
          }
          resolve(structuredClone(saved));
        };
      });
    };
    adapter.getHandoffCreateReceipt = async ({ requestId }) => {
      if (saved?.requestId !== requestId) return null;
      const receipt = structuredClone(saved);
      if (window.wrongQuestionScope) delete receipt.snapshot.queryScope;
      if (window.wrongFollowupTurn) receipt.snapshot.queryThread.turnNumber += 1;
      return receipt;
    };
    if (window.questionRecoveryFixture === 'followup') {
      const original = { id: 'answered-question', cardId: null, agentId: 'global-question', requestId: 'answered-request',
        goal: '上一轮合成问题', createdAt: '2026-11-25T01:00:00Z', status: 'pending_execution_adapter',
        snapshot: { purpose: 'query', card: null, agent: agents.find(item => item.id === 'global-question'),
          queryScope: { version: 1, kind: 'question-only' }, queryThread: { threadId: 'question-thread', turnNumber: 1 }, queryHistory: [] },
        execution: { status: 'completed', result: { summary: '上一轮合成回答', metrics: [] } } };
      handoffs.push(original);
      nativeTextAuthorizations.push({ status: 'active', handoffId: original.id });
      writes.followups = [];
      adapter.createQueryFollowup = input => {
        writes.followups.push(input);
        if (window.advanceFollowupThread) return Promise.reject(Error('query-thread-parent-changed'));
        return new Promise(resolve => {
          window.receiveFollowup = () => {
            if (!saved) {
              saved = { ...original, id: 'saved-followup', goal: input.goal, requestId: input.requestId, execution: { status: 'pending' },
                snapshot: { ...original.snapshot, queryThread: { threadId: input.threadId, turnNumber: 2 } } };
              handoffs.push(saved);
            }
            resolve(structuredClone(saved));
          };
        });
      };
    }
  }
  createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview={!window.questionRecoveryFixture} />);
`;

let bundle;
beforeAll(async () => {
  bundle = (await build({ stdin: { contents: fixture, resolveDir: fileURLToPath(client), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
});

async function withWorkbench(test, { firstUse = false, targetRecovery = false, questionRecovery = false, cardArchive = false, staleCard = false, guidedOwner = false } = {}) {
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  let context;
  try {
    context = await browser.newContext({ viewport: { width: 1000, height: 640 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => route.request().url() === 'https://workbench.test/'
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>' })
      : route.abort());
    await page.goto('https://workbench.test/');
    await page.addStyleTag({ content: styles });
    await page.evaluate(({ firstUse, targetRecovery, questionRecovery, cardArchive, staleCard, guidedOwner }) => {
      window.firstUseFixture = firstUse;
      window.targetRecoveryFixture = targetRecovery;
      window.questionRecoveryFixture = questionRecovery;
      window.cardArchiveFixture = cardArchive;
      window.staleCardFixture = staleCard;
      window.guidedOwnerFixture = guidedOwner;
    }, { firstUse, targetRecovery, questionRecovery, cardArchive, staleCard, guidedOwner });
    await page.addScriptTag({ content: bundle });
    await test(page);
    expect(errors).toEqual([]);
  } finally {
    try { await context?.close(); }
    finally { await browser.close(); }
  }
}

const checkFocus = field => expect.poll(() => field.evaluate(element => document.activeElement === element)).toBe(true);

it.each([false, true])('keeps an archived-card handoff draft editable after save or retry (%s)', retry => withWorkbench(async page => {
  await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
  await page.getByRole('button', { name: '新建交办', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  const goal = composer.getByLabel('交办目标');
  const card = composer.getByLabel('关联业务卡片');
  const title = '原卡片归档后保留的合成交办';
  await goal.fill(title);
  await card.selectOption('healthy');
  if (retry) {
    await page.evaluate(() => { window.loseFirstHandoffBeforeWrite = true; });
    await composer.getByRole('button', { name: '保存交办', exact: true }).press('Enter');
    await composer.getByRole('button', { name: '重试原保存', exact: true }).waitFor();
  }
  await page.evaluate(() => window.archiveSelectedCard());
  await composer.getByRole('button', { name: retry ? '重试原保存' : '保存交办', exact: true }).press('Enter');
  await composer.getByRole('alert').filter({ hasText: '原业务卡片已归档' }).waitFor();
  expect(await goal.inputValue()).toBe(title);
  expect(await card.getAttribute('aria-invalid')).toBe('true');
  expect(await composer.getByRole('button', { name: '重试原保存' }).count()).toBe(0);
  expect(await composer.getByRole('button', { name: '保存交办', exact: true }).isDisabled()).toBe(true);
  await card.selectOption('replacement');
  await composer.getByRole('button', { name: '保存交办', exact: true }).press('Enter');
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  const writes = await page.evaluate(() => window.writes);
  expect(writes.handoffs).toHaveLength(retry ? 3 : 2);
  expect(writes.handoffs.at(-1)).toMatchObject({ cardId: 'replacement', goal: title });
  expect(writes.handoffs.at(-1).requestId).not.toBe(writes.handoffs[0].requestId);
  if (retry) expect(writes.handoffs[1].requestId).toBe(writes.handoffs[0].requestId);
  expect(writes.starts).toBe(0);
}, { staleCard: true }));

it('archives a card, keeps its historical task readable, and restores new assignment', () => withWorkbench(async page => {
  await page.setViewportSize({ width: 720, height: 690 });
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  const activeCard = page.getByRole('button', { name: '负责人可用卡', exact: true });
  await activeCard.press('Enter');
  const archive = page.getByRole('button', { name: '归档卡片', exact: true });
  await archive.press('Enter');
  const dialog = page.getByRole('dialog', { name: '归档业务卡片？' });
  await checkFocus(dialog.getByRole('button', { name: '取消', exact: true }));
  await dialog.getByRole('button', { name: '取消', exact: true }).press('Enter');
  await checkFocus(archive);
  expect(await page.evaluate(() => writes.archives)).toEqual([]);
  await archive.press('Enter');
  const confirm = dialog.getByRole('button', { name: '确认归档卡片', exact: true });
  await confirm.press('Enter');
  await dialog.getByRole('alert').filter({ hasText: '待归属目标、待验收的工作流交付' }).waitFor();
  expect(await page.evaluate(() => writes.archives.length)).toBe(1);
  await page.evaluate(() => { window.blockArchive = false; });
  await confirm.press('Enter');
  await activeCard.waitFor({ state: 'hidden' });
  const summary = page.getByText('已归档卡片', { exact: true });
  await checkFocus(summary);
  await summary.press('Enter');
  const panel = page.locator('.overview-card-archives');
  await panel.getByRole('button', { name: '查看历史任务', exact: true }).press('Enter');
  const history = panel.getByRole('region', { name: '此卡片的运行历史' });
  const task = history.getByRole('button', { name: /^已完成的合成交付/ });
  await task.press('Enter');
  const detail = page.getByRole('region', { name: '已归档卡片的历史交办详情' });
  await detail.getByText('合成历史结果', { exact: false }).waitFor();
  await detail.getByRole('button', { name: '返回已归档卡片', exact: true }).press('Enter');
  await checkFocus(task);
  await panel.getByRole('button', { name: '恢复卡片：负责人可用卡', exact: true }).press('Enter');
  await activeCard.waitFor();
  await panel.getByText('暂无已归档的卡片。', { exact: true }).waitFor();
  await activeCard.press('Enter');
  await page.getByRole('button', { name: '交办此卡片', exact: true }).waitFor();
  expect(await page.evaluate(() => [writes.archives, writes.handoffs.length, writes.starts])).toEqual([[
    { cardId: 'healthy', archived: true, expectedUpdatedAt: '2026-11-25T01:00:00Z' },
    { cardId: 'healthy', archived: true, expectedUpdatedAt: '2026-11-25T01:00:00Z' },
    { cardId: 'healthy', archived: false, expectedUpdatedAt: '2026-11-27T06:00:00Z' },
  ], 0, 0]);
}, { cardArchive: true }), 15_000);

it('refreshes active and open archived card lists after changes in another window', () => withWorkbench(async page => {
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  const currentCard = page.getByRole('button', { name: '负责人可用卡', exact: true });
  const panel = page.locator('.overview-card-archives');
  const restore = panel.getByRole('button', { name: '恢复卡片：负责人可用卡', exact: true });
  const refresh = page.getByRole('button', { name: '刷新工作台', exact: true });
  await panel.getByText('已归档卡片', { exact: true }).press('Enter');
  await panel.getByText('暂无已归档的卡片。', { exact: true }).waitFor();
  await currentCard.waitFor();

  await page.evaluate(() => window.changeCardArchiveInOtherWindow(true));
  await refresh.press('Enter');
  await currentCard.waitFor({ state: 'hidden' });
  await restore.waitFor();

  await page.evaluate(() => window.changeCardArchiveInOtherWindow(false));
  await refresh.press('Enter');
  await currentCard.waitFor();
  await panel.getByText('暂无已归档的卡片。', { exact: true }).waitFor();
  expect(await restore.count()).toBe(0);
  expect(await page.evaluate(() => writes.archives)).toEqual([]);
}, { cardArchive: true }), 15_000);

it.each(['ready', 'unassigned'])('restores a card whose owner is disabled using the explicit choice %s', choice => withWorkbench(async page => {
  await page.evaluate(() => {
    window.archiveUnavailableOwner();
    window.blockArchive = false;
    window.archiveInterruption = 'after';
  });
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  await page.getByRole('button', { name: '刷新工作台', exact: true }).press('Enter');
  const panel = page.locator('.overview-card-archives');
  await panel.getByText('已归档卡片', { exact: true }).press('Enter');
  const restore = panel.getByRole('button', { name: '恢复卡片：成员停用卡', exact: true });
  const owner = panel.getByLabel('恢复后负责人');
  await owner.waitFor();
  expect(await owner.getByRole('option').allTextContents()).toEqual(['原负责人不可用，请选择', '暂不指定', '本项目成员']);
  expect(await restore.isDisabled()).toBe(true);
  await owner.selectOption(choice);
  await restore.press('Enter');
  const check = panel.getByRole('button', { name: '核对卡片状态：成员停用卡', exact: true });
  await check.waitFor();
  expect(await owner.isDisabled()).toBe(true);
  await check.press('Enter');
  const active = page.getByRole('button', { name: '成员停用卡', exact: true });
  await active.waitFor();
  await panel.getByText('暂无已归档的卡片。', { exact: true }).waitFor();
  expect(await page.evaluate(() => writes.archives)).toEqual([{
    cardId: 'disabled', archived: false, expectedUpdatedAt: '2026-11-27T06:00:00Z',
    restoreOwnerId: choice === 'unassigned' ? null : choice,
  }]);
  const restored = await page.evaluate(() => window.archiveReads);
  expect(restored).toContain('disabled');
}, { cardArchive: true }), 15_000);

it.each(['before', 'after', 'changed'])('reads a card after an uncertain archive outcome: %s', mode => withWorkbench(async page => {
  await page.evaluate(interruption => { window.blockArchive = false; window.archiveInterruption = interruption; }, mode === 'after' ? 'after' : 'before');
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  const active = page.getByRole('button', { name: '负责人可用卡', exact: true });
  await active.press('Enter');
  const archive = page.getByRole('button', { name: '归档卡片', exact: true });
  await archive.press('Enter');
  const dialog = page.getByRole('dialog', { name: '归档业务卡片？' });
  const confirm = dialog.getByRole('button', { name: '确认归档卡片', exact: true });
  await confirm.press('Enter');
  const check = dialog.getByRole('button', { name: '核对卡片状态', exact: true });
  await check.waitFor();
  expect(await confirm.count()).toBe(0);
  await dialog.getByRole('button', { name: '关闭', exact: true }).press('Enter');
  await archive.press('Enter');
  await check.waitFor();
  await page.evaluate(() => { window.failArchiveRead = true; });
  await check.press('Enter');
  await dialog.getByRole('alert').filter({ hasText: '暂未确认卡片状态' }).waitFor();
  await check.waitFor();
  expect(await confirm.count()).toBe(0);
  expect(await page.evaluate(() => [writes.archives.length, window.archiveReads.slice(-1)])).toEqual([1, ['healthy']]);
  await page.evaluate(() => { window.failArchiveRead = false; window.archiveInterruption = null; });
  if (mode === 'changed') {
    await page.evaluate(() => { window.changeCardArchiveInOtherWindow(true); window.changeCardArchiveInOtherWindow(false); });
    await check.press('Enter');
    await dialog.getByRole('alert').filter({ hasText: '卡片状态已变化' }).waitFor();
    expect(await confirm.count()).toBe(0);
    expect(await page.evaluate(() => writes.archives.length)).toBe(1);
    return;
  }
  await check.press('Enter');
  if (mode === 'before') {
    await dialog.getByRole('alert').filter({ hasText: '卡片仍在用' }).waitFor();
    await expect.poll(() => page.evaluate(() => writes.archives.length)).toBe(1);
    await confirm.press('Enter');
  }
  await dialog.waitFor({ state: 'hidden' });
  await active.waitFor({ state: 'hidden' });
  const panel = page.locator('.overview-card-archives');
  await panel.getByText('已归档卡片', { exact: true }).press('Enter');
  await panel.getByRole('button', { name: '恢复卡片：负责人可用卡', exact: true }).waitFor();
  expect(await page.evaluate(() => writes.archives.length)).toBe(mode === 'after' ? 1 : 2);
}, { cardArchive: true }), 15_000);

it.each(['before', 'after'])('reads a card after an uncertain restore outcome: %s', mode => withWorkbench(async page => {
  await page.evaluate(interruption => {
    window.changeCardArchiveInOtherWindow(true);
    window.blockArchive = false;
    window.archiveInterruption = interruption;
  }, mode);
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  await page.getByRole('button', { name: '刷新工作台', exact: true }).press('Enter');
  const active = page.getByRole('button', { name: '负责人可用卡', exact: true });
  const panel = page.locator('.overview-card-archives');
  await panel.getByText('已归档卡片', { exact: true }).press('Enter');
  const restore = panel.getByRole('button', { name: '恢复卡片：负责人可用卡', exact: true });
  await restore.press('Enter');
  const check = panel.getByRole('button', { name: '核对卡片状态：负责人可用卡', exact: true });
  await check.waitFor();
  expect(await restore.count()).toBe(0);
  await page.evaluate(() => { window.failArchiveRead = true; });
  await check.press('Enter');
  await panel.getByRole('alert').filter({ hasText: '暂未确认卡片状态' }).waitFor();
  expect(await restore.count()).toBe(0);
  expect(await page.evaluate(() => [writes.archives.length, window.archiveReads.slice(-1)])).toEqual([1, ['healthy']]);
  await page.evaluate(() => { window.failArchiveRead = false; window.archiveInterruption = null; });
  await check.press('Enter');
  if (mode === 'before') {
    await panel.getByRole('alert').filter({ hasText: '卡片仍在归档列表' }).waitFor();
    expect(await page.evaluate(() => writes.archives.length)).toBe(1);
    await restore.press('Enter');
  }
  await active.waitFor();
  await panel.getByText('暂无已归档的卡片。', { exact: true }).waitFor();
  await checkFocus(panel.getByText('已归档卡片', { exact: true }));
  expect(await page.evaluate(() => [writes.archives.length, writes.starts])).toEqual([mode === 'after' ? 1 : 2, 0]);
}, { cardArchive: true }), 15_000);

it.each(['check', 'retry', 'advanced'])('recovers a timed-out same-thread followup: %s', mode => withWorkbench(async page => {
  await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
  await page.getByRole('button', { name: /^全部任务/ }).click();
  await page.getByRole('button', { name: '查看结果：上一轮合成问题' }).click();
  const panel = page.getByRole('region', { name: '同一问答线程' });
  const question = panel.getByRole('textbox', { name: '继续追问' });
  await panel.getByText('本轮回答 · 上一轮合成回答', { exact: true }).waitFor();
  expect(await panel.getByText('问答记录与上下文', { exact: true }).evaluate(summary => summary.parentElement.open)).toBe(false);
  expect(await page.locator('details.current-task-record').evaluate(details => details.open)).toBe(false);
  const draft = '在原线程里怎么复核第二类金额？';
  await question.fill(draft);
  await page.clock.install();
  await panel.getByRole('button', { name: '保存追问', exact: true }).press('Enter');
  await expect.poll(() => page.evaluate(() => writes.followups.length)).toBe(1);
  await page.clock.runFor(15_001);
  await panel.getByRole('alert').filter({ hasText: '尚未确认追问是否保存' }).waitFor();
  expect(await question.inputValue()).toBe(draft);
  expect(await question.getAttribute('readonly')).not.toBeNull();
  expect(await page.evaluate(() => writes.followups[0])).toMatchObject({
    expectedParentHandoffId: 'answered-question', threadId: 'question-thread', goal: draft,
  });
  const check = panel.getByRole('button', { name: '核对保存结果' });
  await checkFocus(check);
  if (mode !== 'check') {
    await check.press('Enter');
    await panel.getByRole('alert').filter({ hasText: '目前未查到原追问' }).waitFor();
    if (mode === 'advanced') await page.evaluate(() => { window.advanceFollowupThread = true; });
    await panel.getByRole('button', { name: '重试原保存' }).press('Enter');
    await expect.poll(() => page.evaluate(() => writes.followups.length)).toBe(2);
    expect(await page.evaluate(() => writes.followups[1])).toEqual(await page.evaluate(() => writes.followups[0]));
    if (mode === 'advanced') {
      await panel.getByRole('alert').filter({ hasText: '线程已有更新。本次追问未保存' }).waitFor();
      expect(await question.inputValue()).toBe(draft);
      expect(await panel.getByRole('button', { name: '重试原保存' }).count()).toBe(0);
      expect(await page.evaluate(() => writes.starts)).toBe(0);
      return;
    }
    await page.evaluate(() => window.receiveFollowup());
  } else {
    await page.evaluate(() => { window.wrongFollowupTurn = true; window.receiveFollowup(); });
    await check.press('Enter');
    await panel.getByRole('alert').filter({ hasText: '暂时无法核对原追问' }).waitFor();
    await page.evaluate(() => { window.wrongFollowupTurn = false; });
    await check.press('Enter');
  }
  await page.getByRole('heading', { name: draft, exact: true }).waitFor();
  await page.getByRole('heading', { name: '同一问答线程 · 第 2 轮' }).waitFor();
  expect(await page.getByRole('region', { name: '同一问答线程' }).getByRole('textbox', { name: '继续追问' }).count()).toBe(0);
  await page.getByRole('region', { name: '当前任务进展', exact: true }).getByText('待启动', { exact: true }).waitFor();
  expect(await page.evaluate(() => [writes.followups.length, writes.starts])).toEqual([mode === 'retry' ? 2 : 1, 0]);
}, { questionRecovery: 'followup' }), 15000);

it.each(['standalone', 'card'])('recovers a timed-out %s question without starting it', kind => withWorkbench(async page => {
  const standalone = kind === 'standalone';
  await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
  await page.getByRole('button', { name: '新建交办', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  const original = '核对这三笔合成订单归类是否正确？';
  const question = composer.getByLabel('交办目标');
  await question.fill(original);
  if (!standalone) await composer.getByLabel('关联业务卡片').selectOption('healthy');
  await composer.getByText('向 Agent 提问', { exact: true }).press('Enter');
  if (standalone) await composer.getByLabel('回答问题的 Agent').selectOption('global-question');
  await page.clock.install();
  await composer.getByRole('button', { name: '保存问题', exact: true }).press('Enter');
  await expect.poll(() => page.evaluate(() => writes.handoffs.length)).toBe(1);
  await page.clock.runFor(15_001);
  await composer.getByRole('alert').filter({ hasText: '尚未确认问题是否保存' }).waitFor();
  const check = composer.getByRole('button', { name: '核对保存结果' });
  await checkFocus(check);
  expect(await question.inputValue()).toBe(original);
  expect(await question.getAttribute('readonly')).not.toBeNull();
  if (standalone) {
    await page.evaluate(() => { window.wrongQuestionScope = true; window.receiveQuestionSave(); });
    await check.press('Enter');
    await composer.getByRole('alert').filter({ hasText: '暂时无法核对原问题' }).waitFor();
    expect(await page.evaluate(() => writes.handoffs.length)).toBe(1);
    await page.evaluate(() => { window.wrongQuestionScope = false; });
    await check.press('Enter');
  } else {
    await check.press('Enter');
    await composer.getByRole('alert').filter({ hasText: '目前未查到原问题' }).waitFor();
    await composer.getByRole('button', { name: '重试原保存' }).press('Enter');
    await expect.poll(() => page.evaluate(() => writes.handoffs.length)).toBe(2);
    expect(await page.evaluate(() => writes.handoffs[1])).toEqual(await page.evaluate(() => writes.handoffs[0]));
    await page.evaluate(() => window.receiveQuestionSave());
  }
  await page.getByRole('heading', { name: original, exact: true }).waitFor();
  await page.getByRole('region', { name: '当前任务进展', exact: true }).getByText('待启动', { exact: true }).waitFor();
  expect(await page.evaluate(() => [writes.handoffs[0].cardId, writes.handoffs[0].query, writes.starts])).toEqual([standalone ? null : 'healthy', true, 0]);
}, { questionRecovery: true }), 15000);

it.each([false, true])('recovers the first unassigned target with retry needed %s', retryNeeded => withWorkbench(async page => {
  await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
  await page.getByRole('button', { name: '新建交办', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  const goal = composer.getByLabel('交办目标');
  const original = '汇总三笔合成订单，等负责人确认';
  await goal.fill(original);
  await composer.getByLabel('意图提示（可修改）').selectOption('做调研');
  await page.clock.install();
  await composer.getByRole('button', { name: '保存目标', exact: true }).press('Enter');
  await expect.poll(() => page.evaluate(() => window.targetAttempts.length)).toBe(1);
  await page.clock.runFor(15_001);
  await composer.getByRole('alert').filter({ hasText: '尚未确认目标是否保存' }).waitFor();
  const check = composer.getByRole('button', { name: '核对保存结果' });
  await checkFocus(check);
  expect(await goal.inputValue()).toBe(original);
  expect(await goal.getAttribute('readonly')).not.toBeNull();
  if (retryNeeded) {
    await page.evaluate(() => window.addUnmatchedTarget());
    await check.press('Enter');
    await composer.getByRole('alert').filter({ hasText: '目前未查到原目标' }).waitFor();
    expect(await page.evaluate(() => window.targetAttempts.length)).toBe(1);
    await composer.getByRole('button', { name: '重试原保存' }).press('Enter');
    await expect.poll(() => page.evaluate(() => window.targetAttempts.length)).toBe(2);
    expect(await page.evaluate(() => window.targetAttempts[1])).toEqual(await page.evaluate(() => window.targetAttempts[0]));
    await page.evaluate(() => window.receiveTargetSave());
  } else {
    await page.evaluate(() => window.receiveTargetSave());
    await check.press('Enter');
  }
  const row = page.locator('#unassigned-target-first-target');
  const saved = row.getByRole('button', { name: /继续安排/u });
  await checkFocus(saved);
  expect(await goal.inputValue()).toBe('');
  await saved.press('Enter');
  const arrangement = page.getByRole('region', { name: '安排当前任务', exact: true });
  await arrangement.getByText('新建业务卡片后，就能为这项任务安排分工。', { exact: true }).waitFor();
  await arrangement.getByText(/做调研 · Owner选择/).waitFor();
  expect(await page.evaluate(() => [writes.cards.length, writes.handoffs.length, writes.starts])).toEqual([0, 0, 0]);
}, { firstUse: true, targetRecovery: true }), 15000);

it('moves from a fixed card to selection and chooses the only search result without saving', () => withWorkbench(async page => {
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  await page.getByRole('button', { name: '负责人可用卡', exact: true }).press('Enter');
  await page.getByRole('button', { name: '交办此卡片', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  const goal = composer.getByLabel('交办目标');
  await goal.fill('保留更换卡片前填写的合成目标');
  await composer.getByRole('button', { name: '更换卡片', exact: true }).press('Enter');
  const search = composer.getByRole('searchbox', { name: '筛选卡片选项' });
  await checkFocus(search);
  const card = composer.getByLabel('关联业务卡片');
  await search.fill('无候选成员卡');
  expect(await card.inputValue()).toBe('');
  await composer.getByRole('button', { name: /^选择 无候选成员卡/ }).press('Enter');
  await checkFocus(card);
  expect(await card.inputValue()).toBe('new-owner');
  expect(await goal.inputValue()).toBe('保留更换卡片前填写的合成目标');
  expect(await composer.getByRole('button', { name: '保存交办', exact: true }).isDisabled()).toBe(true);
  await composer.getByRole('button', { name: '设置卡片负责人' }).waitFor();
  expect(await page.evaluate(() => [writes.cards.length, writes.handoffs.length, writes.starts])).toEqual([0, 0, 0]);
}));

it('keeps the first handoff draft when a change of project invalidates the card owner', () => withWorkbench(async page => {
  await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
  await page.getByRole('button', { name: '新建交办', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  const goal = composer.getByLabel('交办目标');
  await goal.fill('保留首条合成交办的原目标');
  const cardSelect = composer.getByLabel('关联业务卡片');
  expect(await cardSelect.count()).toBe(0);
  await composer.getByRole('button', { name: '新建业务卡片', exact: true }).press('Enter');
  const editor = page.getByRole('region', { name: '卡片编辑' });
  await editor.getByLabel('卡片标题').fill('首用合成卡片');
  const project = editor.getByLabel('归属项目');
  const owner = editor.getByLabel('负责 Agent');
  await project.fill(' 合成项目 ');
  await owner.selectOption('ready');
  const save = editor.getByRole('button', { name: '保存卡片并继续交办' });
  expect(await save.isEnabled()).toBe(true);
  await project.fill('其他项目');
  expect(await owner.inputValue()).toBe('ready');
  expect(await owner.getAttribute('aria-invalid')).toBe('true');
  await editor.getByRole('status').filter({ hasText: '原选负责人在当前项目不可用' }).waitFor();
  expect(await save.isDisabled()).toBe(true);
  expect(await page.evaluate(() => writes.cards)).toEqual([]);
  await owner.selectOption('other');
  expect(await owner.getAttribute('aria-invalid')).toBeNull();
  await save.press('Enter');
  await checkFocus(goal);
  expect(await goal.inputValue()).toBe('保留首条合成交办的原目标');
  await composer.getByText('卡片默认负责人：其他项目成员', { exact: true }).waitFor();
  expect(await cardSelect.inputValue()).toBe(await page.evaluate(() => writes.cards[0].id));
  expect(await composer.getByRole('button', { name: '保存交办', exact: true }).isEnabled()).toBe(true);
  expect(await page.evaluate(() => [writes.cards.length, writes.cards[0].projectName, writes.cards[0].responsibleAgentId,
    writes.handoffs.length, writes.starts])).toEqual([1, '其他项目', 'other', 0, 0]);
  await composer.getByRole('button', { name: '保存交办', exact: true }).press('Enter');
  await page.getByRole('heading', { name: '保留首条合成交办的原目标', exact: true }).waitFor();
  await page.getByRole('region', { name: '当前任务进展', exact: true }).getByText('待启动', { exact: true }).waitFor();
  expect(await page.evaluate(() => [writes.handoffs.length, writes.handoffs[0].cardId === writes.cards[0].id,
    writes.handoffs[0].agentId, writes.starts])).toEqual([1, true, 'other', 0]);
}, { firstUse: true }));

it.each(['normal', 'receipt', 'retry', 'discarded'])('keeps the new card owner in the first handoff: %s', mode => withWorkbench(async page => {
  await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
  await page.getByRole('button', { name: '新建交办', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  const goal = composer.getByLabel('交办目标');
  const originalGoal = '汇总合成订单的分类金额';
  await goal.fill(originalGoal);
  await composer.getByRole('button', { name: '新建业务卡片', exact: true }).press('Enter');
  const editor = page.getByRole('region', { name: '卡片编辑' });
  await editor.getByLabel('卡片标题').fill('首条订单工作卡');
  await editor.getByLabel('归属项目').fill('首用订单项目');
  const owner = editor.getByLabel('负责 Agent');
  expect(await owner.locator('option').allTextContents()).toEqual(['暂不指定']);
  const shortcut = editor.getByRole('button', { name: '在此新增负责人' });
  expect(await shortcut.count()).toBe(1);
  const name = editor.getByLabel('名称', { exact: true });
  await shortcut.press('Enter');
  await checkFocus(name);
  await shortcut.press('Enter');
  await checkFocus(name);
  expect(await page.evaluate(() => [writes.agents.length, writes.cards.length, writes.handoffs.length])).toEqual([0, 0, 0]);
  await name.fill('示例订单负责人');
  await editor.getByLabel('职责说明', { exact: true }).fill('核对示例订单并按分类汇总');
  if (mode !== 'normal') await page.evaluate(mode => {
    window.loseAgentReceipt = mode !== 'retry';
    window.failFirstAgentSave = mode === 'retry';
  }, mode);
  await editor.getByRole('button', { name: '保存并设为负责 Agent', exact: true }).press('Enter');
  if (mode !== 'normal') {
    const recovery = page.getByRole('button', { name: mode === 'retry' ? '核对并重试原保存' : '只刷新保存结果', exact: true });
    await recovery.waitFor();
    expect(await name.getAttribute('readonly')).not.toBeNull();
    expect(await editor.getByRole('button', { name: '保存并设为负责 Agent', exact: true }).isDisabled()).toBe(true);
    if (mode === 'discarded') {
      await editor.getByRole('button', { name: '取消编辑', exact: true }).press('Enter');
      await editor.getByRole('button', { name: '放弃未保存修改', exact: true }).press('Enter');
      await composer.getByRole('button', { name: '新建业务卡片', exact: true }).press('Enter');
      await editor.getByLabel('卡片标题').fill('另一张订单工作卡');
      await recovery.press('Enter');
      await owner.locator('option[value="created"]').waitFor({ state: 'attached' });
      expect(await owner.inputValue()).toBe('');
      expect(await editor.getByLabel('卡片标题').inputValue()).toBe('另一张订单工作卡');
      expect(await goal.inputValue()).toBe(originalGoal);
      expect(await page.evaluate(() => [writes.agents.length, writes.cards.length, writes.handoffs.length, writes.starts])).toEqual([1, 0, 0, 0]);
      return;
    }
    await recovery.press('Enter');
  }
  await checkFocus(owner);
  expect(await owner.inputValue()).toBe('created');
  expect(await editor.getByLabel('卡片标题').inputValue()).toBe('首条订单工作卡');
  const agentAttempts = await page.evaluate(() => writes.agents);
  expect(agentAttempts).toHaveLength(mode === 'retry' ? 2 : 1);
  expect(agentAttempts[0].projectName).toBeNull();
  if (mode === 'retry') expect(agentAttempts[1]).toEqual(agentAttempts[0]);
  expect(await page.evaluate(() => writes.cards.length)).toBe(0);
  expect(await shortcut.count()).toBe(0);
  await editor.getByRole('button', { name: '保存卡片并继续交办' }).press('Enter');
  await checkFocus(goal);
  expect(await goal.inputValue()).toBe(originalGoal);
  await composer.getByText('卡片默认负责人：示例订单负责人', { exact: true }).waitFor();
  await composer.getByRole('button', { name: '保存交办', exact: true }).press('Enter');
  await page.getByRole('heading', { name: originalGoal, exact: true }).waitFor();
  await page.getByRole('region', { name: '当前任务进展', exact: true }).getByText('待启动', { exact: true }).waitFor();
  expect(await page.evaluate(() => [writes.cards.length, writes.handoffs.length,
    writes.cards[0].projectName, writes.handoffs[0].cardId === writes.cards[0].id, writes.handoffs[0].agentId, writes.starts]))
    .toEqual([1, 1, '首用订单项目', true, 'created', 0]);
}, { firstUse: true }), 12_000);

it.each([false, true])('adds the missing owner from the assignment desk with lost receipt %s', lostReceipt => withWorkbench(async page => {
  const goal = '为合成新品整理上架说明';
  await page.getByRole('textbox', { name: '交办目标', exact: true }).fill(goal);
  await page.getByRole('button', { name: '保存并安排', exact: true }).press('Enter');
  await page.getByRole('button', { name: '打开原交办', exact: true }).press('Enter');
  const guided = page.getByRole('region', { name: '安排当前任务' });
  await guided.getByRole('button', { name: '新建业务卡片', exact: true }).press('Enter');
  const editor = page.getByRole('region', { name: '卡片编辑' });
  const title = editor.getByLabel('卡片标题');
  const owner = editor.locator('[data-card-editor-owner]');
  await title.fill('合成新品工作卡');
  await editor.getByLabel('归属项目').fill('上架说明项目');
  expect(await owner.locator('option').allTextContents()).toEqual(['暂不指定']);
  const addOwner = editor.getByRole('button', { name: '新增负责人', exact: true });
  await addOwner.press('Enter');
  const name = editor.getByLabel('名称', { exact: true });
  await checkFocus(name);
  await editor.getByText('新增的 Agent 可用于所有项目。', { exact: true }).waitFor();
  await editor.locator('.guided-card-settings > summary').press('Enter');
  expect(await name.isVisible()).toBe(false);
  await addOwner.press('Enter');
  await checkFocus(name);
  await name.fill('合成上架负责人');
  await page.evaluate(fail => { window.loseAgentReceipt = fail; }, lostReceipt);
  const saveAgent = editor.getByRole('button', { name: '保存并设为负责 Agent', exact: true });
  await saveAgent.press('Enter');
  if (lostReceipt) {
    const check = page.getByRole('button', { name: '只刷新保存结果', exact: true });
    await check.waitFor();
    expect(await saveAgent.isDisabled()).toBe(true);
    await check.press('Enter');
  }
  await checkFocus(owner);
  expect(await owner.inputValue()).toBe('created');
  expect(await title.inputValue()).toBe('合成新品工作卡');
  expect(await page.evaluate(() => [writes.agents.map(agent => agent.projectName), writes.cards.length, writes.handoffs.length, writes.starts]))
    .toEqual([[null], 0, 0, 0]);
  await editor.getByRole('button', { name: '保存并用于当前交办', exact: true }).press('Enter');
  const createHandoff = guided.getByRole('button', { name: '创建交办', exact: true });
  await checkFocus(createHandoff);
  await createHandoff.press('Enter');
  await guided.getByRole('button', { name: '打开任务', exact: true }).waitFor();
  expect(await page.evaluate(() => [writes.cards[0].responsibleAgentId, writes.handoffs[0].agentId, writes.handoffs[0].goal, writes.starts]))
    .toEqual(['created', 'created', goal, 0]);
}, { firstUse: true, guidedOwner: true }), 12_000);

it('finds every unavailable owner in the card list and goes straight to reassignment from the card', () => withWorkbench(async page => {
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  await page.getByLabel('卡片范围').selectOption('unassigned');
  const cards = page.locator('.overview-card-list .workspace-card-main');
  await expect.poll(() => cards.count()).toBe(5);
  const card = title => cards.filter({ hasText: title });
  expect(await card('未分配卡').textContent()).toContain('待分配 Agent');
  expect(await card('成员缺失卡').textContent()).toContain('原负责人不可用');
  expect(await card('成员停用卡').textContent()).toContain('原项目成员（已停用）');
  expect(await card('成员跨项目卡').textContent()).toContain('其他项目成员（不属于本项目）');
  expect(await card('负责人可用卡').count()).toBe(0);
  await card('成员停用卡').press('Enter');
  const detail = page.getByRole('complementary', { name: '业务卡片详情' });
  await detail.getByText('原项目成员（已停用）', { exact: true }).waitFor();
  await detail.getByRole('button', { name: '选择负责人并交办' }).press('Enter');
  const owner = detail.getByLabel('负责 Agent');
  await checkFocus(owner);
  expect(await owner.inputValue()).toBe('');
  expect(await owner.locator('option').allTextContents()).toEqual(['选择已启用的负责人', '本项目成员']);
  await owner.selectOption('ready');
  await detail.getByRole('button', { name: '保存负责人并返回交办' }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  await checkFocus(composer.getByLabel('交办目标'));
  await composer.getByText('卡片默认负责人：本项目成员', { exact: true }).waitFor();
  expect(await page.evaluate(() => [writes.cards[0].id, writes.cards[0].responsibleAgentId, writes.handoffs.length, writes.starts])).toEqual(['disabled', 'ready', 0, 0]);
}));

it.each([false, true])('creates an eligible member from the empty assignment form with lost receipt %s', lostReceipt => withWorkbench(async page => {
  await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
  await page.getByRole('button', { name: '新建交办', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  const goal = composer.getByLabel('交办目标');
  await composer.getByLabel('关联业务卡片').selectOption('new-owner');
  await goal.fill('保留这条独立项目的合成交办目标');
  const assign = composer.getByRole('button', { name: '设置卡片负责人' });
  await assign.press('Enter');
  const editor = page.getByRole('region', { name: '卡片编辑' });
  const name = editor.getByLabel('名称', { exact: true });
  await checkFocus(name);
  await name.fill('暂不保存的合成成员');
  await editor.getByRole('button', { name: '取消编辑' }).press('Enter');
  await editor.getByRole('button', { name: '放弃未保存修改' }).press('Enter');
  await checkFocus(assign);
  expect(await goal.inputValue()).toBe('保留这条独立项目的合成交办目标');
  await assign.press('Enter');
  await name.fill('新建合成成员');
  await page.evaluate(flag => { window.loseAgentReceipt = flag; }, lostReceipt);
  await editor.getByRole('button', { name: '新增 Agent 并选为负责人' }).press('Enter');
  if (lostReceipt) {
    const refresh = editor.getByRole('button', { name: '只刷新保存结果' });
    await refresh.waitFor();
    expect(await editor.getByRole('button', { name: '新增 Agent 并选为负责人' }).isDisabled()).toBe(true);
    await refresh.press('Enter');
  }
  const owner = editor.getByLabel('负责 Agent');
  await checkFocus(owner);
  expect(await owner.inputValue()).toBe('created');
  expect(await page.evaluate(() => [writes.agents.map(agent => agent.projectName), writes.cards.length, writes.handoffs.length])).toEqual([['独立项目'], 0, 0]);
  await editor.getByRole('button', { name: '保存负责人并返回交办' }).press('Enter');
  await checkFocus(goal);
  expect(await goal.inputValue()).toBe('保留这条独立项目的合成交办目标');
  expect(await page.evaluate(() => [writes.cards[0].responsibleAgentId, writes.handoffs.length, writes.starts])).toEqual(['created', 0, 0]);
  expect(await composer.getByRole('button', { name: '保存交办', exact: true }).isEnabled()).toBe(true);
}));

it('still allows a temporary same-project assignment without saving a new card owner', () => withWorkbench(async page => {
  await page.getByRole('button', { name: '卡片列表', exact: true }).press('Enter');
  await page.getByRole('button', { name: '成员停用卡', exact: true }).press('Enter');
  await page.getByRole('button', { name: '选择负责人并交办' }).press('Enter');
  await page.getByRole('button', { name: '取消编辑', exact: true }).press('Enter');
  const composer = page.getByRole('region', { name: '新建交办' });
  await composer.getByLabel('交办目标').fill('只安排一次的合成任务');
  await composer.getByText('本次临时改派（可选）', { exact: true }).press('Enter');
  const executor = composer.getByLabel('临时执行者');
  expect(await executor.locator('option').allTextContents()).toEqual(['使用卡片默认负责人', '本项目成员']);
  await executor.selectOption('ready');
  await composer.getByLabel('临时职责 / 原因').fill('仅负责一次整理');
  await composer.getByRole('button', { name: '保存交办', exact: true }).press('Enter');
  await expect.poll(() => page.evaluate(() => writes.handoffs.length)).toBe(1);
  expect(await page.evaluate(() => writes.handoffs[0])).toMatchObject({cardId: 'disabled', agentId: 'ready', temporaryReason: '仅负责一次整理'});
  expect(await page.evaluate(() => [writes.cards.length, writes.starts])).toEqual([0, 0]);
}));
