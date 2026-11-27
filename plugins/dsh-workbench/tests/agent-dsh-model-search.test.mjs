import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

let browser;
let processRecord;
const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client');

async function harness(savedSelection = null, { longNames = false, firstRead = 'ok', extraModels = 0 } = {}) {
  if (!browser) {
    const startedAt = new Date().toISOString();
    browser = await chromium.launch({ channel: 'msedge', headless: true,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
    const command = `$p=Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*--remote-debugging-pipe*' } | Select-Object ProcessId,ParentProcessId,CreationDate; $p | ConvertTo-Json -Compress`;
    processRecord = { startedAt, parentPid: process.pid, command: 'headless Edge, Playwright remote-debugging-pipe; Agent model search isolated UI',
      process: JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8', windowsHide: true }).trim()) };
    console.info(`EDGE_PROCESS_RECORD ${JSON.stringify(processRecord)}`);
  }
  const result = await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { AgentDshModel } from './AgentDshModel.jsx';
    const catalog = { available: true, default: { provider:'a', model:'deepseek-flash' }, groups: [
      { id:'a', name:'供应方甲', models:[{id:'deepseek-flash',name:'DeepSeek Flash'},{id:'other',name:'其他模型'}] },
      { id:'b', name:'供应方乙', models:[{id:'deepseek-flash',name:'DeepSeek Flash'}] }
    ] };
    if (${longNames}) catalog.groups[0].models = ['标准版', '兼容版'].map((suffix, index) => ({
      id: 'long-' + index, name: 'EnterpriseContextEvaluationAndReview'.repeat(2) + suffix,
    }));
    for (let index = 0; index < ${extraModels}; index++) {
      catalog.groups[0].models.push({ id: 'extra-' + index, name: '补充模型 ' + index });
    }
    window.selections = { synthetic: ${JSON.stringify(savedSelection)}, alternate: { provider: 'b', model: 'deepseek-flash' } };
    window.readMode = ${JSON.stringify(firstRead)};
    window.catalogReads = 0;
    window.saves = [];
    const pending = new Map();
    window.releaseModelRead = (index) => { pending.get(index)?.(); pending.delete(index); };
    const adapter = {
      listDshAgentModels: async () => {
        const index = ++window.catalogReads;
        if (window.readMode === 'reject') throw new Error('dsh-model-catalog-unavailable');
        if (window.readMode === 'unavailable') return { available: false, default: null, groups: [], error: 'DSH 模型目录暂不可用。' };
        if (window.readMode === 'empty') return { available: true, default: null, groups: [] };
        if (window.readMode === 'without-b') return { ...catalog, groups: catalog.groups.slice(0, 1) };
        if (window.readMode === 'hang') await new Promise(resolve => pending.set(index, resolve));
        return catalog;
      },
      getDshAgentModel: async (agentId) => ({ selection: window.selections[agentId] }),
      setDshAgentModel: async (input) => {
        window.saves.push(input);
        if (JSON.stringify(input.expectedSelection) !== JSON.stringify(window.selections[input.agentId])) {
          throw new Error('agent-model-selection-conflict');
        }
        window.selections[input.agentId] = input.selection;
        return { selection: input.selection };
      },
    };
    const root = createRoot(document.getElementById('root'));
    window.openModelSettings = (agentId) => root.render(React.createElement(AgentDshModel, { key: agentId,
      adapter, agentId, agentName: agentId === 'synthetic' ? '合成 Agent' : '另一个合成 Agent', busy: false }));
    window.openModelSettings('synthetic');
  `, resolveDir: clientDir, loader: 'jsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"test"' } });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.route('**/*', route => route.abort());
  await page.route('http://model-search.test/', (route) => route.fulfill({ body: '<!doctype html><html lang="zh"><meta charset="utf-8"><body style="margin:0"><main class="workbench" style="min-height:100vh"><div class="wb-ui-surface agent-management"><div id="root"></div></div></main></body></html>', contentType: 'text/html' }));
  await page.goto('http://model-search.test/');
  await page.addStyleTag({ content: await fs.readFile(path.join(clientDir, 'workbench.css'), 'utf8') });
  await page.addStyleTag({ content: await fs.readFile(path.join(clientDir, 'interface.css'), 'utf8') });
  page.setDefaultTimeout(2500);
  if (firstRead !== 'ok') await page.clock.install();
  await page.addScriptTag({ content: result.outputFiles[0].text });
  if (firstRead === 'ok') await page.getByRole('button', { name: /^此 Agent 使用：/ }).waitFor();
  return page;
}

afterAll(async () => {
  await browser?.close();
  const pids = [processRecord?.process].flat().filter(Boolean).map((item) => item.ProcessId);
  if (pids.length) {
    const remaining = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id; exit 0`], { encoding: 'utf8', windowsHide: true }).trim();
    expect(remaining).toBe('');
    console.info(`EDGE_CLEANUP verifiedExited=${pids.join(',')}`);
  }
});

describe('Agent DSH model search', () => {
  it('lets IME finish composing and tabs out of a long picker without changing the selection', async () => {
    const page = await harness({ provider: 'b', model: 'deepseek-flash' }, { extraModels: 40 });
    try {
      const trigger = page.getByRole('button', { name: /^此 Agent 使用：/ });
      const search = page.getByRole('searchbox', { name: '搜索大模型' });
      const options = page.getByRole('option');
      const refresh = page.getByRole('button', { name: '刷新 DSH 模型列表', exact: true });
      await trigger.press('Enter');
      await search.fill('其他');
      for (const key of ['ArrowDown', 'Enter', 'Escape']) {
        const prevented = await search.evaluate((input, key) => !input.dispatchEvent(new KeyboardEvent('keydown', {
          key, isComposing: true, bubbles: true, cancelable: true,
        })), key);
        expect(prevented).toBe(false);
        expect(await search.evaluate(input => document.activeElement === input)).toBe(true);
      }
      expect(await search.inputValue()).toBe('其他');
      await page.keyboard.press('Tab');
      expect(await page.getByRole('option', { name: '其他模型', exact: true })
        .evaluate(row => document.activeElement === row)).toBe(true);
      await page.keyboard.press('Shift+Tab');
      await search.fill('');
      expect(await options.count()).toBe(44);
      expect(await options.evaluateAll(rows => rows.filter(row => row.tabIndex === 0).length)).toBe(1);
      const selected = page.getByRole('option', { selected: true });
      await page.keyboard.press('Tab');
      expect(await selected.evaluate(row => document.activeElement === row)).toBe(true);
      await page.keyboard.press('ArrowUp');
      expect(await options.nth(42).evaluate(row => document.activeElement === row)).toBe(true);
      await page.keyboard.press('Shift+Tab');
      expect(await search.evaluate(input => document.activeElement === input)).toBe(true);
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      expect(await refresh.evaluate(button => document.activeElement === button)).toBe(true);
      expect(await search.isVisible()).toBe(false);
      expect(await trigger.textContent()).toContain('供应方乙 · DeepSeek Flash');
      expect(await page.evaluate(() => window.saves)).toEqual([]);
    } finally { await page.close(); }
  }, 15000);

  it('filters names and ids without switching the draft, distinguishes providers and saves only explicit choices', async () => {
    const page = await harness();
    try {
      const search = page.getByRole('searchbox', { name: '搜索大模型' });
      const trigger = page.getByRole('button', { name: /^此 Agent 使用：/ });
      await trigger.click();
      await search.fill(' DEEPseek  fLaSh ');
      await expect.poll(() => page.getByRole('option').count()).toBe(3);
      expect(await trigger.textContent()).toContain('跟随 DSH 默认');
      await page.getByRole('group', { name: '供应方乙', exact: true }).getByRole('option').click();
      await expect.poll(() => search.isVisible()).toBe(false);
      expect(await trigger.textContent()).toContain('供应方乙 · DeepSeek Flash');
      await trigger.click();
      await search.fill('other');
      expect(await trigger.textContent()).toContain('供应方乙 · DeepSeek Flash');
      expect(await page.evaluate(() => window.saves.length)).toBe(0);
      await search.press('Escape');
      await page.getByRole('button', { name: '刷新 DSH 模型列表' }).click();
      expect(await trigger.textContent()).toContain('供应方乙 · DeepSeek Flash');
      await trigger.click();
      await search.fill('no-such-model');
      await expect.poll(() => page.getByRole('option').count()).toBe(1);
      expect(await page.getByRole('status').allTextContents()).toContain('没有匹配的模型，请换个名称或清空搜索。');
      await search.press('Enter');
      expect(await trigger.textContent()).toContain('供应方乙 · DeepSeek Flash');
      await search.press('Escape');
      await page.getByRole('button', { name: '保存模型偏好' }).click();
      await expect.poll(() => page.evaluate(() => window.saves.length)).toBe(1);
      expect(await page.evaluate(() => window.saves[0])).toEqual({ agentId: 'synthetic', expectedSelection: null, selection: { provider: 'b', model: 'deepseek-flash' } });
      await trigger.click();
      await search.fill('deepseek-fl');
      await expect.poll(() => page.getByRole('option').count()).toBe(3);
      if (process.env.DSH_MODEL_SEARCH_SCREENSHOT) await page.screenshot({ path: process.env.DSH_MODEL_SEARCH_SCREENSHOT });
      await search.fill('');
      await expect.poll(() => page.getByRole('option').count()).toBe(4);
    } finally { await page.close(); }
  }, 20000);

  it('keeps long model names and the search field readable with enlarged desktop text', async () => {
    const page = await harness(null, { longNames: true });
    try {
      await page.setViewportSize({ width: 900, height: 540 });
      await page.addStyleTag({ content: `
        .workbench .agent-model-popup, .workbench .agent-model-popup input.agent-model-search,
        .workbench .agent-model-trigger { font-size: 26px !important; line-height: 1.4 !important; }
      ` });
      const trigger = page.getByRole('button', { name: /^此 Agent 使用：/ });
      await trigger.focus();
      await trigger.press('Enter');
      const search = page.getByRole('searchbox', { name: '搜索大模型' });
      expect(await search.evaluate(input => input === document.activeElement)).toBe(true);
      await search.fill('long-');
      const options = page.getByRole('option');
      await expect.poll(() => options.count()).toBe(3);
      const measurements = await search.evaluate(input => {
        const style = getComputedStyle(input);
        const height = input.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
        const popup = input.closest('.agent-model-popup').getBoundingClientRect();
        return { height, lineHeight: parseFloat(style.lineHeight), popupTop: popup.top, popupBottom: popup.bottom };
      });
      const wrapping = (label) => label.locator('span').first().evaluate(span => {
        const text = document.createRange();
        text.selectNodeContents(span);
        const bounds = span.getBoundingClientRect();
        return [...text.getClientRects()].every(rect => rect.right <= bounds.right + 1 && rect.left >= bounds.left - 1);
      });
      if (process.env.DSH_MODEL_SEARCH_ZOOM_SCREENSHOT) await page.screenshot({ path: process.env.DSH_MODEL_SEARCH_ZOOM_SCREENSHOT });
      expect({ inputFits: measurements.height + 1 >= measurements.lineHeight, standardFits: await wrapping(options.nth(1)),
        compatibleFits: await wrapping(options.nth(2)) }).toEqual({ inputFits: true, standardFits: true, compatibleFits: true });
      expect(measurements.popupTop).toBeGreaterThanOrEqual(0);
      expect(measurements.popupBottom).toBeLessThanOrEqual(540);
      const dialog = page.getByRole('dialog', { name: '选择 DSH 大模型' });
      expect(await dialog.getByRole('status').textContent()).toContain('找到 2 个');
      expect(await dialog.getByRole('listbox').getByRole('status').count()).toBe(0);
      for (let index = 0; index < 3; index++) {
        await page.keyboard.press('ArrowDown');
        expect(await options.nth(index).evaluate(option => document.activeElement === option)).toBe(true);
      }
      const focusedNameVisible = await options.nth(2).evaluate(option => {
        const label = option.firstElementChild.getBoundingClientRect();
        const header = option.parentElement.querySelector('.agent-model-provider').getBoundingClientRect();
        const list = option.closest('[role=listbox]').getBoundingClientRect();
        return label.top >= Math.max(header.bottom, list.top) && label.bottom <= list.bottom + 1;
      });
      expect(focusedNameVisible).toBe(true);
      if (process.env.DSH_MODEL_SEARCH_ZOOM_FOCUS_SCREENSHOT) await page.screenshot({ path: process.env.DSH_MODEL_SEARCH_ZOOM_FOCUS_SCREENSHOT });
      await page.keyboard.press('Enter');
      expect(await trigger.evaluate(button => button === document.activeElement)).toBe(true);
      expect(await trigger.textContent()).toContain('兼容版');
      expect(await wrapping(trigger)).toBe(true);
      expect(await page.evaluate(() => window.saves)).toEqual([]);
    } finally { await page.close(); }
  }, 15000);

  it.each(['reject', 'hang'])('recovers an initial model read that is %s without applying a late response', async (firstRead) => {
    const page = await harness(null, { firstRead });
    try {
      const alert = page.getByRole('alert');
      if (firstRead === 'hang') {
        await page.getByText('正在读取 DSH 模型设置…', { exact: true }).waitFor();
        await page.clock.runFor(15_001);
        await alert.filter({ hasText: '读取 DSH 模型设置超过 15 秒' }).waitFor();
      } else {
        await alert.filter({ hasText: 'DSH 模型目录暂不可用' }).waitFor();
      }
      const retry = page.getByRole('button', { name: '重试读取模型设置', exact: true });
      await page.evaluate(() => {
        window.readMode = 'hang';
        window.selections.synthetic = { provider: 'a', model: 'other' };
      });
      await retry.press('Enter');
      await expect.poll(() => page.evaluate(() => window.catalogReads)).toBe(2);
      await page.keyboard.press('Enter');
      expect(await page.evaluate(() => window.catalogReads)).toBe(2);
      await page.evaluate(() => { window.releaseModelRead(2); window.readMode = 'ok'; });
      const trigger = page.getByRole('button', { name: '此 Agent 使用：供应方甲 · 其他模型', exact: true });
      await trigger.waitFor();
      expect(await trigger.evaluate(el => el === document.activeElement)).toBe(true);
      await page.evaluate(() => window.releaseModelRead(1));
      await page.clock.runFor(50);
      expect(await trigger.isVisible()).toBe(true);
      expect(await page.evaluate(() => window.saves)).toEqual([]);
    } finally { await page.close(); }
  }, 10000);

  it('ignores a response from a member whose settings were closed during the read', async () => {
    const page = await harness(null, { firstRead: 'hang' });
    try {
      await expect.poll(() => page.evaluate(() => window.catalogReads)).toBe(1);
      await page.evaluate(() => { window.readMode = 'ok'; window.openModelSettings('alternate'); });
      const other = page.getByRole('region', { name: '另一个合成 Agent 的 DSH 模型设置', exact: true });
      const trigger = other.getByRole('button', { name: '此 Agent 使用：供应方乙 · DeepSeek Flash', exact: true });
      await trigger.waitFor();
      await page.evaluate(() => window.releaseModelRead(1));
      await page.clock.runFor(15_001);
      expect(await trigger.isVisible()).toBe(true);
      expect(await other.getByRole('alert').count()).toBe(0);
      expect(await page.evaluate(() => window.saves)).toEqual([]);
    } finally { await page.close(); }
  }, 10000);

  it('keeps the draft while refresh or conflict reload fails and replaces it only after a successful reload', async () => {
    const page = await harness();
    try {
      await page.clock.install();
      const trigger = page.getByRole('button', { name: /^此 Agent 使用：/ });
      const save = page.getByRole('button', { name: '保存模型偏好', exact: true });
      const refresh = page.getByRole('button', { name: '刷新 DSH 模型列表', exact: true });
      await trigger.press('Enter');
      await page.getByRole('group', { name: '供应方乙', exact: true }).getByRole('option').click();
      await page.evaluate(() => { window.readMode = 'hang'; });
      await refresh.press('Enter');
      await expect.poll(() => page.evaluate(() => window.catalogReads)).toBe(2);
      expect(await save.isDisabled()).toBe(true);
      await page.clock.runFor(15_001);
      await page.getByRole('alert').filter({ hasText: '刷新 DSH 模型列表超过 15 秒' }).waitFor();
      expect(await trigger.textContent()).toContain('供应方乙');
      expect(await refresh.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await page.evaluate(() => window.saves)).toEqual([]);

      await page.evaluate(() => { window.selections.synthetic = { provider: 'a', model: 'other' }; window.readMode = 'ok'; });
      await save.press('Enter');
      const reload = page.getByRole('button', { name: '重新载入已保存选择', exact: true });
      await reload.waitFor();
      expect(await save.isDisabled()).toBe(true);
      await page.evaluate(() => { window.readMode = 'reject'; window.releaseModelRead(2); });
      await reload.press('Enter');
      await page.getByRole('alert').filter({ hasText: 'DSH 模型目录暂不可用' }).waitFor();
      expect(await trigger.textContent()).toContain('供应方乙');
      expect(await reload.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await save.isDisabled()).toBe(true);

      await page.evaluate(() => { window.readMode = 'ok'; });
      await reload.press('Enter');
      const recovered = page.getByRole('button', { name: '此 Agent 使用：供应方甲 · 其他模型', exact: true });
      await recovered.waitFor();
      expect(await recovered.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await save.isDisabled()).toBe(true);
      expect(await page.evaluate(() => window.saves)).toHaveLength(1);
    } finally { await page.close(); }
  }, 10000);

  it('keeps model names and the draft when the Host reports an unavailable catalog', async () => {
    const page = await harness({ provider: 'a', model: 'deepseek-flash' });
    try {
      const trigger = page.getByRole('button', { name: /^此 Agent 使用：/ });
      const save = page.getByRole('button', { name: '保存模型偏好', exact: true });
      const refresh = page.getByRole('button', { name: '刷新 DSH 模型列表', exact: true });
      await trigger.press('Enter');
      await page.getByRole('group', { name: '供应方乙', exact: true }).getByRole('option').click();
      await page.evaluate(() => { window.readMode = 'unavailable'; });
      await refresh.press('Enter');
      const alert = page.getByRole('alert').filter({ hasText: 'DSH 模型目录暂不可用' });
      await alert.waitFor();
      expect(await alert.textContent()).toContain('上次读取');
      expect(await trigger.textContent()).toContain('供应方乙 · DeepSeek Flash');
      expect(await page.getByText('DSH 模型列表已刷新。', { exact: true }).count()).toBe(0);
      expect(await page.getByText(/已保存的模型已不在/).count()).toBe(0);
      expect(await save.isDisabled()).toBe(true);
      await refresh.and(page.locator(':focus')).waitFor();

      await page.evaluate(() => { window.readMode = 'ok'; window.selections.synthetic = { provider: 'a', model: 'other' }; });
      await refresh.press('Enter');
      const reload = page.getByRole('button', { name: '重新载入已保存选择', exact: true });
      await reload.waitFor();
      await page.evaluate(() => { window.readMode = 'unavailable'; });
      await reload.press('Enter');
      await alert.waitFor();
      expect(await trigger.textContent()).toContain('供应方乙 · DeepSeek Flash');
      await reload.and(page.locator(':focus')).waitFor();

      await page.evaluate(() => { window.readMode = 'ok'; });
      await reload.press('Enter');
      await page.getByRole('button', { name: '此 Agent 使用：供应方甲 · 其他模型', exact: true }).and(page.locator(':focus')).waitFor();
      expect(await alert.count()).toBe(0);
      expect(await page.evaluate(() => window.saves)).toEqual([]);
    } finally { await page.close(); }
  }, 15000);

  it('keeps an unavailable saved selection visible while filtering and allows returning to DSH default', async () => {
    const page = await harness({ provider: 'removed', model: 'gone' });
    try {
      const trigger = page.getByRole('button', { name: /^此 Agent 使用：/ });
      await trigger.click();
      await page.getByRole('searchbox').fill('missing');
      expect(await trigger.textContent()).toContain('removed/gone（当前不可用）');
      await expect.poll(() => page.getByRole('option').count()).toBe(1);
      await page.getByRole('option', { name: '跟随 DSH 默认', exact: true }).click();
      await page.getByRole('button', { name: '保存模型偏好' }).click();
      await expect.poll(() => page.evaluate(() => window.saves.length)).toBe(1);
      expect(await page.evaluate(() => window.saves[0].selection)).toBe(null);
    } finally { await page.close(); }
  }, 10000);

  it('explains how to continue when the default is unset or the selected draft model disappears', async () => {
    const page = await harness();
    try {
      const trigger = page.getByRole('button', { name: /^此 Agent 使用：/ });
      const refresh = page.getByRole('button', { name: '刷新 DSH 模型列表', exact: true });
      const save = page.getByRole('button', { name: '保存模型偏好', exact: true });
      await page.evaluate(() => { window.readMode = 'empty'; });
      await refresh.press('Enter');
      const unavailable = page.getByText(/DSH 默认模型尚未设置.*DSH 模型设置/);
      await unavailable.waitFor();
      expect(await page.locator('.agent-model-connection-status').textContent()).toContain('连接验证：本工作台未记录');
      expect(await save.isDisabled()).toBe(true);
      await page.evaluate(() => { window.readMode = 'ok'; });
      await refresh.press('Enter');
      await unavailable.waitFor({ state: 'hidden' });
      await trigger.press('Enter');
      await page.getByRole('group', { name: '供应方乙', exact: true }).getByRole('option').click();
      await page.evaluate(() => { window.readMode = 'without-b'; });
      await refresh.press('Enter');
      await page.getByRole('alert').filter({ hasText: '草稿中的模型已不在 DSH 当前目录中' }).waitFor();
      expect(await trigger.textContent()).toContain('b/deepseek-flash（当前不可用）');
      expect(await save.isDisabled()).toBe(true);
      await page.getByRole('button', { name: '放弃模型更改', exact: true }).press('Enter');
      expect(await trigger.textContent()).toContain('跟随 DSH 默认');
      expect(await page.evaluate(() => window.saves)).toEqual([]);
    } finally { await page.close(); }
  }, 10000);
});
