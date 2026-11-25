import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('lists changed paths, inspects one at a time, and invalidates evidence across a rebind', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { TaskDeliverablesPanel } from './TaskDeliverablesPanel.jsx';
        const root = createRoot(document.getElementById('root'));
        const handoff = { id: 'synthetic-task', goal: '合成任务', execution: { status: 'completed', sessionId: 'synthetic-session',
          result: { summary: '合成结果摘要。'.repeat(90) + '\\n合成结果原文末尾' } } };
        const paths = ['docs/合成 A.txt', 'docs/合成 B.txt'];
        let revision = 1;
        window.calls = [];
        const inspect = async (id, selection) => {
          window.calls.push([id, selection]);
          const binding = { id: 'synthetic-binding', revision, branch: 'fixture', baseCommit: '1'.repeat(40), currentCommit: '1'.repeat(40) };
          if (selection.listOnly) return { status: 'verified', binding, artifacts: paths.map(path => ({ path, status: 'candidate' })) };
          if (selection === paths[1]) return { status: 'changed', reason: 'workspace-binding-changed', artifacts: [] };
          if (!paths.includes(selection)) return { status: 'unavailable', reason: 'file-not-in-observed-changes' };
          return new Promise((resolve, reject) => {
            window.failFile = () => reject(new Error('synthetic read failure'));
            window.finishFile = () => resolve({ status: 'verified', binding, artifacts: [{
              path: selection, status: 'verified', digest: 'a'.repeat(64), preview: '合成正文', diffStatus: 'available', diff: '+合成改动',
            }] });
          });
        };
        const render = () => root.render(<TaskDeliverablesPanel handoff={handoff} workspaceRevision={revision} onInspectArtifacts={inspect} />);
        window.rebind = () => { revision++; render(); };
        render();
      `,
      resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"test"' },
  });
  const startedAt = new Date().toISOString();
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  let ownedPids = [];
  try {
    const record = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='msedge.exe'" | Where-Object CommandLine -Like '*--remote-debugging-pipe*' | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress`],
    { encoding: 'utf8', windowsHide: true }).trim();
    const processes = record ? [JSON.parse(record)].flat() : [];
    ownedPids = processes.map(child => child.ProcessId);
    console.info(JSON.stringify({ purpose: 'synthetic-task-deliverables-ui', startedAt, parentPid: process.pid, processes }));
    const page = await browser.newPage({ viewport: { width: 780, height: 520 } });
    page.setDefaultTimeout(4000);
    await page.setContent('<!doctype html><div id="root" class="workbench"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByText('成果、审阅与履历', { exact: true }).click();
    const section = page.getByRole('region', { name: '工作区成果文件与差异' });
    const summary = page.getByRole('region', { name: '任务成果摘要' });
    const disclosure = summary.locator('.delivery-result-preview > details > summary');
    const fullSummary = summary.locator('.delivery-result-preview > details > p');
    const preview = summary.locator('.delivery-result-preview > p');
    expect(await disclosure.count()).toBe(1);
    expect(await fullSummary.isVisible()).toBe(false);
    expect(await preview.innerText()).toMatch(/^合成结果摘要。.*…$/u);
    const listButton = section.getByRole('button', { name: '查看变更文件' });
    expect(await listButton.evaluate(button => button.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
    await disclosure.press('Enter');
    expect(await fullSummary.innerText()).toBe('合成结果摘要。'.repeat(90) + '\n合成结果原文末尾');
    expect(await preview.isVisible()).toBe(false);
    await disclosure.press('Enter');
    expect(await fullSummary.isVisible()).toBe(false);
    expect(await disclosure.evaluate(element => element === document.activeElement)).toBe(true);
    const scopeToggle = section.getByText('检查范围与工作区版本', { exact: true });
    expect(await section.getByText('synthetic-task', { exact: true }).isVisible()).toBe(false);
    const executionHistory = page.locator('details.task-execution-history');
    expect(await executionHistory.getAttribute('open')).toBeNull();
    expect(await executionHistory.getByText(/synthetic-session/).isVisible()).toBe(false);
    expect(await section.evaluate(node => Boolean(node.compareDocumentPosition(document.querySelector('.task-execution-history')) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    expect(await section.evaluate(node => Boolean(node.compareDocumentPosition(document.querySelector('[aria-label="现有审核与验收记录"]')) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    await executionHistory.getByText('运行记录与诊断', { exact: true }).press('Enter');
    await executionHistory.getByText(/synthetic-session/).waitFor();
    await executionHistory.getByText('运行记录与诊断', { exact: true }).press('Enter');
    const first = section.getByRole('button', { name: '核验 docs/合成 A.txt' });
    const second = section.getByRole('button', { name: '核验 docs/合成 B.txt' });
    const firstRow = section.getByRole('listitem').filter({ has: page.getByRole('button', { name: '核验 docs/合成 A.txt' }) });
    const secondRow = section.getByRole('listitem').filter({ has: page.getByRole('button', { name: '核验 docs/合成 B.txt' }) });
    expect(await page.evaluate(() => window.calls)).toEqual([]);
    await section.getByRole('button', { name: '查看变更文件' }).click();
    await first.waitFor();
    await second.waitFor();
    expect(await section.getByText(/分支 fixture/u).isVisible()).toBe(false);
    await scopeToggle.press('Enter');
    await section.getByText('synthetic-task', { exact: true }).waitFor();
    await section.getByText(/分支 fixture/u).waitFor();
    await scopeToggle.press('Enter');
    expect(await page.evaluate(() => window.calls)).toEqual([['synthetic-task', { listOnly: true }]]);
    expect(await section.getByText('已核验', { exact: true }).count()).toBe(0);
    expect(await section.getByText('本次核验的文件指纹', { exact: false }).count()).toBe(0);

    await first.press('Enter');
    await expect.poll(() => second.isDisabled()).toBe(true);
    expect(await firstRow.getByRole('status').count()).toBe(1);
    await firstRow.getByRole('status').getByText('正在核验文件…', { exact: true }).waitFor();
    expect(await secondRow.getByText('正在核验文件…', { exact: true }).count()).toBe(0);
    await page.evaluate(() => window.failFile());
    await firstRow.getByRole('status').getByText(/文件与差异检查失败/u).waitFor();
    expect(await first.evaluate(button => button === document.activeElement)).toBe(true);
    expect(await section.getByText(/文件与差异检查失败/u).count()).toBe(1);
    await first.press('Enter');
    await page.evaluate(() => window.finishFile());
    await firstRow.getByText(/本次核验的文件指纹/u).waitFor();
    expect(await section.getByText('合成正文', { exact: true }).count()).toBe(1);
    expect(await page.evaluate(() => window.calls.at(-1))).toEqual(['synthetic-task', 'docs/合成 A.txt']);

    const pathForm = section.locator('.task-artifact-path');
    await pathForm.getByText('按路径核验文件', { exact: true }).press('Enter');
    await pathForm.getByRole('textbox').fill('docs/其他合成文件.txt');
    await pathForm.getByRole('button', { name: '核验此文件' }).press('Enter');
    await pathForm.getByRole('status').getByText(/没有观测到此路径的改动/u).waitFor();
    expect(await firstRow.getByText(/没有观测到此路径的改动/u).count()).toBe(0);

    await second.press('Enter');
    const reopenList = section.getByRole('button', { name: '查看变更文件' });
    await section.locator('.task-artifact-list-feedback').getByText(/当前任务工作区绑定已变化/u).waitFor();
    expect(await reopenList.evaluate(button => button === document.activeElement)).toBe(true);
    expect(await first.count()).toBe(0);
    expect(await section.getByText('合成正文', { exact: true }).count()).toBe(0);

    await section.getByRole('button', { name: '查看变更文件' }).click();
    await first.click();
    await expect.poll(() => second.isDisabled()).toBe(true);
    await page.evaluate(() => window.rebind());
    await first.waitFor({ state: 'detached' });
    await page.evaluate(() => window.finishFile());
    expect(await section.getByText('合成正文', { exact: true }).count()).toBe(0);
  } finally {
    await browser.close();
    if (ownedPids.length) {
      const remaining = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `Get-Process -Id ${ownedPids.join(',')} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id; exit 0`],
      { encoding: 'utf8', windowsHide: true }).trim();
      expect(remaining).toBe('');
    }
  }
}, 30000);

it('keeps the previous workspace list for reference after a refresh times out or fails', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { TaskDeliverablesPanel } from './TaskDeliverablesPanel.jsx';
        const handoff = { id: 'synthetic-retry-task', goal: '合成重试任务', execution: { status: 'completed' } };
        window.calls = 0;
        const list = path => ({ status: 'verified', binding: { id: 'synthetic-binding', revision: 1, branch: 'fixture',
          baseCommit: '1'.repeat(40), currentCommit: '1'.repeat(40) }, artifacts: [{ path, status: 'candidate' }] });
        const inspect = async () => {
          window.calls++;
          if (window.calls === 1) return list('docs/上次清单.txt');
          if (window.calls === 2) return new Promise(resolve => { window.resolveLate = () => resolve(list('docs/迟到清单.txt')); });
          if (window.calls === 3) return list('docs/当前清单.txt');
          if (window.calls === 4) throw new Error('synthetic-read-failure');
          if (window.calls === 5) return { status: 'unavailable', reason: 'git-inspection-failed', artifacts: [] };
          return { status: 'changed', reason: 'workspace-binding-changed', artifacts: [] };
        };
        const root = createRoot(document.getElementById('root'));
        root.render(
          <TaskDeliverablesPanel handoff={handoff} onInspectArtifacts={inspect} />
        );
      `,
      resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  let ownedPids = [];
  try {
    const record = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='msedge.exe'" | Where-Object CommandLine -Like '*--remote-debugging-pipe*' | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress`],
    { encoding: 'utf8', windowsHide: true }).trim();
    const processes = record ? [JSON.parse(record)].flat() : [];
    ownedPids = processes.map(child => child.ProcessId);
    console.info(JSON.stringify({ purpose: 'synthetic-workspace-list-refresh', parentPid: process.pid, processes }));
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.clock.install();
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByText('成果、审阅与履历', { exact: true }).click();
    const section = page.getByRole('region', { name: '工作区成果文件与差异' });
    const inspectButton = section.getByRole('button', { name: '查看变更文件' });
    await inspectButton.click();
    const refresh = section.getByRole('button', { name: '刷新变更列表' });
    const previousFile = section.getByText('docs/上次清单.txt', { exact: true });
    const previousListLabel = section.getByText('上次读取的变更列表', { exact: false });
    const feedback = section.locator('.task-artifact-list-feedback');
    await previousFile.waitFor();
    await refresh.press('Enter');
    await feedback.getByText('正在读取变更列表…', { exact: true }).waitFor();
    expect(await previousFile.isVisible()).toBe(true);
    expect(await previousListLabel.isVisible()).toBe(true);

    await page.clock.fastForward(15_050);
    await feedback.getByText(/工作区读取超过 15 秒/u).waitFor();
    expect(await previousFile.isVisible()).toBe(true);
    expect(await previousListLabel.isVisible()).toBe(true);
    const retry = section.getByRole('button', { name: '重试读取变更列表', exact: true });
    expect(await retry.evaluate(button => button === document.activeElement)).toBe(true);
    await retry.press('Enter');
    const currentFile = section.getByText('docs/当前清单.txt', { exact: true });
    await currentFile.waitFor();
    await page.evaluate(() => window.resolveLate());
    expect(await section.getByText('docs/迟到清单.txt', { exact: true }).count()).toBe(0);
    expect(await previousFile.count()).toBe(0);
    expect(await previousListLabel.count()).toBe(0);

    await refresh.press('Enter');
    await feedback.getByText(/文件与差异检查失败/u).waitFor();
    expect(await currentFile.isVisible()).toBe(true);
    expect(await previousListLabel.isVisible()).toBe(true);
    expect(await retry.evaluate(button => button === document.activeElement)).toBe(true);
    await retry.press('Enter');
    await feedback.getByText(/Git 只读检查失败/u).waitFor();
    expect(await currentFile.isVisible()).toBe(true);
    expect(await previousListLabel.isVisible()).toBe(true);
    await retry.press('Enter');
    await feedback.getByText(/当前任务工作区绑定已变化/u).waitFor();
    expect(await currentFile.count()).toBe(0);
    expect(await page.evaluate(() => window.calls)).toBe(6);
  } finally {
    await browser.close();
    if (ownedPids.length) {
      const remaining = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `Get-Process -Id ${ownedPids.join(',')} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id; exit 0`],
      { encoding: 'utf8', windowsHide: true }).trim();
      expect(remaining).toBe('');
    }
  }
}, 30000);
