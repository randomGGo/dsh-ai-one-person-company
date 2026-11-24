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

async function harness(savedSelection = null, { longNames = false } = {}) {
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
    let selection = ${JSON.stringify(savedSelection)};
    window.saves = [];
    const adapter = { listDshAgentModels: async()=>catalog, getDshAgentModel: async()=>({selection}),
      setDshAgentModel: async(input)=>{ window.saves.push(input); selection=input.selection; return {selection}; } };
    createRoot(document.getElementById('root')).render(React.createElement(AgentDshModel, {adapter,agentId:'synthetic',agentName:'合成 Agent',busy:false}));
  `, resolveDir: clientDir, loader: 'jsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"test"' } });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.route('**/*', route => route.abort());
  await page.route('http://model-search.test/', (route) => route.fulfill({ body: '<!doctype html><html lang="zh"><meta charset="utf-8"><body style="margin:0"><main class="workbench" style="min-height:100vh"><div class="wb-ui-surface agent-management"><div id="root"></div></div></main></body></html>', contentType: 'text/html' }));
  await page.goto('http://model-search.test/');
  await page.addStyleTag({ content: await fs.readFile(path.join(clientDir, 'workbench.css'), 'utf8') });
  await page.addStyleTag({ content: await fs.readFile(path.join(clientDir, 'interface.css'), 'utf8') });
  await page.addScriptTag({ content: result.outputFiles[0].text });
  await page.getByRole('button', { name: /^此 Agent 使用：/ }).waitFor();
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
});
