import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('attributes declared files only to the bound receipt and previews only requested, verified text', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { TaskDeliverablesPanel, WorkflowDeliveryDetail } from './TaskDeliverablesPanel.jsx';
        const root = createRoot(document.getElementById('root'));
        window.reads = [];
        const digest = 'a'.repeat(64);
        window.writes = 0;
        window.longFile = 'out/' + 'long-project-directory/'.repeat(10) + 'bundle.txt';
        window.showMixedRevisions = () => {
          const result = { summary: '合成交付' };
          const review = { decision: 'accept' };
          const step = { id: 'mixed', title: '核对必交文件', attempt: 1, status: 'accepted', result, requiredFiles: [window.longFile, 'notes.txt', 'unread.txt'],
            attempts: [{ attempt: 1, result, review, resultDigest: digest }] };
          root.render(<WorkflowDeliveryDetail key="mixed" step={step} review={review} agents={[]} statusText={String}
            onAccept={() => window.writes++}
            onPreviewFile={async file => {
              window.reads.push(file);
              const revision = window.reads.length === 1 ? 1 : 2;
              return { status: 'verified', version: { revision }, file: { status: 'verified', digest, preview: '受限合成文本' } };
            }} />);
        };
        window.show = (mode) => {
          const step = { id: 'step', title: '整理步骤', attempt: 2, status: 'submitted', childHandoffId: 'child-2',
            result: { summary: '已登记' }, requiredFiles: ['report.html', 'bundle.zip', 'no-text.txt'],
            attempts: [{ attempt: mode === 'bound' ? 2 : 1, childHandoffId: 'child-2', resultDigest: digest }] };
          root.render(<WorkflowDeliveryDetail key={mode} step={step} agents={[]} statusText={String}
            onPreviewFile={mode === 'bound' ? async file => {
              window.reads.push(file);
              const version = { revision: 1, branch: 'release-fixture',
                baseCommit: '1'.repeat(40), currentCommit: (file === 'no-text.txt' ? '2' : '1').repeat(40) };
              if (file === 'no-text.txt') return { status: 'verified', version, file: { status: 'verified', digest } };
              return file.endsWith('.zip') ? { status: 'unavailable', reason: 'binary-file' } :
                { status: 'verified', version, file: { status: 'verified', digest, preview: '<img id="must-not-render">', previewTruncated: true } };
            } : undefined} />);
        };
        window.showTaskArtifacts = () => root.render(<TaskDeliverablesPanel handoff={{ id: 'fixture-task', execution: {} }}
          onInspectArtifacts={(_id, request) => {
            window.reads.push(request);
            return new Promise(resolve => { window.finishArtifactRead = resolve; });
          }} />);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3500);
    await page.setContent('<main class="workbench"><div id="root"></div></main>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.evaluate(() => window.show('unknown'));
    const provenance = page.getByText('文件登记与执行任务', { exact: true });
    await provenance.waitFor();
    expect(await page.getByText('未知或未绑定').isVisible()).toBe(false);
    await provenance.press('Enter');
    await page.getByText('未知或未绑定').waitFor();
    expect(await page.getByText('当前没有已绑定的只读预览入口。').count()).toBe(1);
    expect(await page.getByRole('button', { name: /预览此文件/ }).count()).toBe(0);
    await page.evaluate(() => window.show('bound'));
    await page.getByRole('button', { name: '预览此文件：report.html' }).waitFor();
    expect(await page.getByText('child-2', { exact: true }).isVisible()).toBe(false);
    await provenance.press('Enter');
    await page.getByText('child-2', { exact: true }).waitFor();
    expect(await page.getByText('第 2 轮', { exact: true }).count()).toBe(1);
    expect(await page.evaluate(() => window.reads)).toEqual([]);
    const showText = page.getByRole('button', { name: '预览此文件：report.html' });
    await showText.press('Enter');
    const content = page.getByLabel('文件内容：report.html');
    await content.waitFor();
    await page.getByRole('status').filter({ hasText: '已读取文件。' }).waitFor();
    expect(await content.textContent()).toBe('<img id="must-not-render">');
    expect(await page.locator('#must-not-render').count()).toBe(0);
    expect(await showText.evaluate(node => node === document.activeElement)).toBe(true);
    await content.focus();
    expect(await content.evaluate(node => node === document.activeElement)).toBe(true);
    await page.getByText('这里只显示文件开头，指纹对应完整文件。').waitFor();
    const version = page.getByText('文件版本与校验信息', { exact: true });
    const sameCommit = page.getByText('基线与登记提交相同', { exact: false });
    expect(await sameCommit.isVisible()).toBe(false);
    await content.press('Tab');
    expect(await version.evaluate(node => node === document.activeElement)).toBe(true);
    await version.press('Enter');
    await sameCommit.waitFor();
    expect(await version.locator('..').locator('code').allTextContents()).toEqual(['1'.repeat(40), 'a'.repeat(64)]);
    await page.getByRole('button', { name: '预览此文件：bundle.zip' }).press('Space');
    await page.getByText('二进制文件，未读取').waitFor();
    expect(await page.getByLabel('文件内容：bundle.zip').count()).toBe(0);
    await page.getByRole('button', { name: '预览此文件：no-text.txt' }).press('Enter');
    await page.getByText('没有可展示的受限文本预览。').waitFor();
    const differentVersion = version.nth(1);
    expect(await differentVersion.locator('..').getByText('登记提交', { exact: false }).isVisible()).toBe(false);
    await differentVersion.press('Enter');
    expect(await differentVersion.locator('..').locator('code').allTextContents()).toEqual(['1'.repeat(40), '2'.repeat(40), 'a'.repeat(64)]);
    expect(await page.evaluate(() => window.reads)).toEqual(['report.html', 'bundle.zip', 'no-text.txt']);

    await page.setViewportSize({ width: 720, height: 520 });
    await page.evaluate(() => { window.reads = []; window.showMixedRevisions(); });
    const longFile = await page.evaluate(() => window.longFile);
    const files = page.getByRole('region', { name: '必交文件', exact: true });
    const firstFile = files.getByRole('button', { name: `预览此文件：${longFile}`, exact: true });
    const secondFile = files.getByRole('button', { name: '预览此文件：notes.txt', exact: true });
    const thirdFile = files.getByRole('button', { name: '预览此文件：unread.txt', exact: true });
    const locateFile = page.getByRole('button', { name: '先核对必交文件', exact: true });
    await secondFile.waitFor();
    const compactRow = await secondFile.evaluate(button => {
      const row = button.parentElement;
      const path = row.querySelector('code').getBoundingClientRect();
      const control = button.getBoundingClientRect();
      return control.left > path.left && path.top >= control.top - 6 && path.bottom <= control.bottom + 6;
    });
    expect(compactRow).toBe(true);
    expect(await files.evaluate(region => region.scrollWidth <= region.clientWidth)).toBe(true);
    await locateFile.press('Enter');
    await files.getByRole('heading', { name: '必交文件（3）' }).and(page.locator(':focus')).waitFor();
    await firstFile.press('Enter');
    await files.getByText(/已预览 1 \/ 3.*还有 2 个待预览/).waitFor();
    const nextAfterFirst = files.getByRole('button', { name: '核对下一份文件：notes.txt', exact: true });
    expect(await nextAfterFirst.evaluate(node => node.closest('li').contains(document.activeElement))).toBe(true);
    await firstFile.press('Tab');
    await nextAfterFirst.and(page.locator(':focus')).waitFor();
    await nextAfterFirst.press('Enter');
    await secondFile.and(page.locator(':focus')).waitFor();
    await secondFile.press('Enter');
    const older = firstFile.locator('..').getByText('来自旧工作区版本，请重新预览', { exact: true });
    await older.waitFor();
    expect(await secondFile.locator('..').getByText('来自旧工作区版本，请重新预览').count()).toBe(0);
    expect(await firstFile.getAttribute('aria-describedby')).toBe(await older.getAttribute('id'));
    expect(await files.getByRole('button', { name: '继续终验' }).count()).toBe(0);
    await files.getByText(/已预览 2 \/ 3.*还有 1 个待预览.*1 个需重新预览/).waitFor();
    const nextAfterSecond = files.getByRole('button', { name: '核对下一份文件：unread.txt', exact: true });
    await nextAfterSecond.press('Enter');
    await thirdFile.and(page.locator(':focus')).waitFor();
    await thirdFile.press('Enter');
    await files.getByText(/已预览 3 \/ 3.*1 个需重新预览/).waitFor();
    expect(await files.getByRole('button', { name: '继续终验' }).count()).toBe(0);
    await files.getByRole('button', { name: `核对下一份文件：${longFile}`, exact: true }).press('Enter');
    await firstFile.and(page.locator(':focus')).waitFor();
    await firstFile.press('Enter');
    const continueReview = firstFile.locator('xpath=ancestor::li[1]')
      .getByRole('button', { name: '继续终验', exact: true });
    await continueReview.waitFor();
    await firstFile.press('Tab');
    await continueReview.and(page.locator(':focus')).waitFor();
    await continueReview.press('Enter');
    await page.getByText('确认接受本轮交付', { exact: true }).and(page.locator(':focus')).waitFor();
    await older.waitFor({ state: 'detached' });
    expect(await files.getByRole('button', { name: /^核对下一份文件/ }).count()).toBe(0);
    expect(await page.evaluate(() => ({ reads: window.reads, writes: window.writes })))
      .toEqual({ reads: [longFile, 'notes.txt', 'unread.txt', longFile], writes: 0 });

    await page.evaluate(() => { window.reads = []; window.showTaskArtifacts(); });
    await page.getByText('成果、审阅与履历', { exact: true }).press('Enter');
    const inspectList = page.getByRole('button', { name: '查看变更文件', exact: true });
    await inspectList.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在读取变更列表' }).waitFor();
    expect(await inspectList.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    expect(await page.evaluate(() => window.reads)).toEqual([{ listOnly: true }]);
    await page.evaluate(() => window.finishArtifactRead({ status:'verified',
      binding:{ branch:'fixture', baseCommit:'1'.repeat(40), currentCommit:'2'.repeat(40) },
      artifacts:[{ path:'report.html', status:'candidate' }] }));
    const inspectFile = page.getByRole('button', { name: '核验 report.html', exact: true });
    await inspectFile.waitFor();
    expect(await page.getByRole('button', { name: '刷新变更列表', exact: true }).evaluate(node => node === document.activeElement)).toBe(true);

    await inspectFile.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在核验文件' }).waitFor();
    expect(await inspectFile.evaluate(node => node === document.activeElement)).toBe(true);
    await page.evaluate(() => window.finishArtifactRead({ status:'unavailable', reason:'inspection-failed' }));
    await page.getByRole('status').filter({ hasText:'工作区证据未核验' }).waitFor();
    expect(await inspectFile.evaluate(node => node === document.activeElement)).toBe(true);
    await inspectFile.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在核验文件' }).waitFor();
    await page.evaluate(() => window.finishArtifactRead({ status:'changed', reason:'file-changed-during-read' }));
    await inspectList.and(page.locator(':focus')).waitFor();
    expect(await inspectFile.count()).toBe(0);
    const filePath = page.getByRole('textbox', { name: '变更文件的仓库相对路径', exact: true });
    expect(await filePath.isVisible()).toBe(false);
    const pathToggle = page.getByText('按路径核验文件', { exact: true });
    await pathToggle.press('Enter');
    await filePath.fill('src/report.txt');
    await filePath.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在核验文件' }).waitFor();
    expect(await filePath.evaluate(node => node === document.activeElement && node.readOnly)).toBe(true);
    await page.evaluate(() => window.finishArtifactRead({ status:'unavailable', reason:'inspection-failed' }));
    await page.getByRole('status').filter({ hasText:'工作区证据未核验' }).waitFor();
    expect(await filePath.evaluate(node => node === document.activeElement && !node.readOnly)).toBe(true);
    expect(await page.evaluate(() => window.reads)).toEqual([{ listOnly:true }, 'report.html', 'report.html', 'src/report.txt']);
    await pathToggle.press('Enter');
    expect(await filePath.isVisible()).toBe(false);
    await pathToggle.press('Enter');
    expect(await filePath.inputValue()).toBe('src/report.txt');
    await inspectList.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在读取变更列表' }).waitFor();
    await page.evaluate(() => window.finishArtifactRead({ status:'unavailable', reason:'inspection-failed' }));
    await page.getByRole('button', { name: '重试读取变更列表', exact: true }).and(page.locator(':focus')).waitFor();
  } finally {
    await browser.close();
  }
}, 15000);
