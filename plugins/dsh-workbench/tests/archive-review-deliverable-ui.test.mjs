import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('opens only the verified version of a restored deliverable and requires a fresh review on the next task', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)),
      loader: 'jsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ArchiveRecoveryWorkspace } from './ArchiveRecoveryWorkspace.jsx';
        const path = '成果/合成月报.csv';
        const digest = 'a'.repeat(64);
        const task = id => ({
          id, goal: '合成任务 ' + id, sourceStatus: 'completed', sourceBindingId: 'source-binding',
          sourceManifestDigest: 'c'.repeat(64), evidenceDigest: 'b'.repeat(64), evidenceReady: true,
          sourceEvidence: {
            sourceState: { status: 'pending_review' },
            ...(id === 'A' ? { githubObservations: { repository: 'synthetic/review',
              observations: [{ id: 'selected-release-a', metric: 'releases', capturedAt: '2026-12-08T09:00:00.000Z' }] } } : {}),
            review: { status: 'pending_review', risk: 'ordinary' },
            deliverables: [{ path, digest, status: 'verified' }],
          },
          referenceChecks: [{ path, digest, verified: true }],
        });
        const adapter = {
          getArchiveRecoveryState: async () => ({}),
          listArchiveRecoveryEvidence: async () => ({ tasks: [task('A'), task('B')], agentInstructions: [], conflicts: [
            { type: 'project:card', id: 'project-A', conflictId: digest },
          ] }),
          readArchiveRecoveryConflict: async ({ bindingId, conflictId }) => {
            if (bindingId !== 'current-binding' || conflictId !== digest) throw Error('wrong-conflict-binding');
            return { preview: '档案传入标题', localPreview: '本机有效标题' };
          },
          readArchiveRecoveryEvidenceTask: async ({ taskId }) => task(taskId),
          reviewArchiveRecoveryTaskEvidence: async () => { throw Error('unexpected-review'); },
          previewArchiveEntry: async (relativePath, bindingId) => {
            if (relativePath !== path || bindingId !== 'current-binding') throw Error('wrong-file-binding');
            return { relativePath, type: 'text', text: window.changedFile ? '替换后的内容' : '月份,金额',
              truncated: false, contentSha256: window.changedFile ? 'f'.repeat(64) : digest };
          },
        };
        createRoot(document.getElementById('root')).render(<ArchiveRecoveryWorkspace adapter={adapter} bindingId="current-binding" />);
      `,
    },
    bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh-CN"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByText('工作台备份与恢复', { exact: true }).click();
    await page.getByRole('button', { name: '查看本机已保存的待核对证据' }).click();
    const taskRow = name => page.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) })
      .getByRole('button', { name: '按原任务编号回查' });
    await taskRow('合成任务 A').click();
    const detail = page.getByRole('region', { name: '原任务只读恢复详情' });
    await detail.getByRole('heading', { name: '原交办采用的 GitHub 观察' }).waitFor();
    await detail.getByText('synthetic/review', { exact: true }).waitFor();
    await detail.getByText('selected-release-a', { exact: true }).waitFor();
    expect(await detail.locator('time').getAttribute('datetime')).toBe('2026-12-08T09:00:00.000Z');
    await detail.getByRole('button', { name: '预览已核验成果 合成月报.csv' }).click();
    await detail.getByText('月份,金额', { exact: true }).waitFor();
    const explanation = detail.getByRole('textbox', { name: '本机处理理由' });
    const confirmed = detail.getByRole('checkbox', { name: /^我已核对上方档案来源内容/ });
    await explanation.fill('A 已逐项核对');
    await confirmed.check();
    await taskRow('合成任务 B').click();
    await detail.getByRole('heading', { name: '原任务只读详情：B' }).waitFor();
    expect(await detail.getByRole('heading', { name: '原交办采用的 GitHub 观察' }).count()).toBe(0);
    expect(await explanation.inputValue()).toBe('');
    expect(await confirmed.isChecked()).toBe(false);
    expect(await detail.getByText('月份,金额', { exact: true }).count()).toBe(0);
    await page.evaluate(() => { window.changedFile = true; });
    await detail.getByRole('button', { name: '预览已核验成果 合成月报.csv' }).click();
    await page.getByText('成果文件内容已变化，请重新核对档案。', { exact: true }).waitFor();
    expect(await detail.getByText('替换后的内容', { exact: true }).count()).toBe(0);
    await explanation.fill('文件已变化');
    await confirmed.check();
    expect(await detail.getByRole('button', { name: '本机复核通过' }).isEnabled()).toBe(false);
    await page.getByText('本机已保存的冲突版本（1）', { exact: true }).click();
    await page.getByRole('button', { name: '查看传入记录' }).click();
    const conflict = page.getByRole('region', { name: '恢复冲突详情' });
    await conflict.getByText('档案传入标题', { exact: true }).waitFor();
    await conflict.getByText('本机有效标题', { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
