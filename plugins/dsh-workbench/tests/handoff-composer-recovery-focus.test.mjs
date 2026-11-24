import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('keeps save recovery focus in context without stealing user-directed focus', async () => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { HandoffComposer } from './HandoffComposer.jsx';
      const cards = [{ id: 'fixture-card', title: '合成卡片', responsibleAgentId: 'fixture-agent' }];
      const agents = [{ id: 'fixture-agent', name: '合成负责人', status: 'enabled', projectName: null }];
      function Harness() {
        const [busy, setBusy] = useState(false);
        const [saveRecovery, setSaveRecovery] = useState(null);
        const startCheck = () => { setBusy(true); setSaveRecovery({ phase: 'checking', message: '合成核对中' }); window.finishCheck = () => { setBusy(false); setSaveRecovery({ phase: 'unconfirmed', message: '合成超时' }); }; };
        const startSave = () => { setBusy(true); window.finishSave = () => { setBusy(false); setSaveRecovery({ phase: 'unconfirmed', message: '合成超时' }); }; };
        return <><HandoffComposer cards={cards} agents={agents} selectedCardId="fixture-card" goal="合成目标" onGoalChange={() => {}} busy={busy} saveRecovery={saveRecovery} onSubmit={startSave} onCheckSave={startCheck} onRetrySave={startSave} onCancelDraft={() => {}} /><button type="button">外部操作</button></>;
      }
      createRoot(document.getElementById('root')).render(<Harness />);
    ` }, outfile: 'fixture.js', bundle: true, platform: 'browser', write: false,
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><body><div id="root"></div></body></html>');
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });

    const save = page.getByRole('button', { name: '保存交办', exact: true });
    await save.focus();
    await save.press('Enter');
    await page.evaluate(() => window.finishSave());
    const check = page.getByRole('button', { name: '核对保存结果' });
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('核对保存结果');

    await check.press('Enter');
    await page.getByRole('status').getByText('正在核对保存结果…').waitFor();
    await page.evaluate(() => window.finishCheck());
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('核对保存结果');

    await check.press('Enter');
    await page.getByRole('status').getByText('正在核对保存结果…').waitFor();
    await page.getByRole('button', { name: '外部操作' }).focus();
    await page.evaluate(() => window.finishCheck());
    await expect.poll(() => page.getByRole('button', { name: '外部操作' }).evaluate(el => el === document.activeElement)).toBe(true);

    await page.getByRole('button', { name: '取消交办草稿' }).click();
    await page.getByRole('button', { name: '保留草稿' }).press('Enter');
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('核对保存结果');
  } finally {
    await browser.close();
  }
}, 20_000);
