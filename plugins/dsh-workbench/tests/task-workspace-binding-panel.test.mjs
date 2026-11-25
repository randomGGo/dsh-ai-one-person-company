import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { TaskWorkspaceBindingPanel } from '../src/client/TaskWorkspaceBindingPanel.jsx';

describe('task workspace binding panel', () => {
  it('starts collapsed without inspecting files or invoking an adapter', () => {
    const adapter = Object.fromEntries(['getTaskWorkspaceBinding', 'inspectTaskWorkspaceBinding',
      'previewTaskWorkspaceBinding', 'bindTaskWorkspace'].map((name) => [name, vi.fn()]));
    const html = renderToStaticMarkup(React.createElement(TaskWorkspaceBindingPanel, {
      adapter, handoffId: 'synthetic-task',
    }));
    expect(html).toContain('代码工作区与修改范围');
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(html).not.toContain('<input');
    for (const method of Object.values(adapter)) expect(method).not.toHaveBeenCalled();
  });

  it('does not eagerly request unavailable backend capabilities', () => {
    expect(() => renderToStaticMarkup(React.createElement(TaskWorkspaceBindingPanel, {
      adapter: {}, handoffId: 'synthetic-task',
    }))).not.toThrow();
  });

  it('checks the saved binding after a timeout or conflict without retrying the write', async () => {
    const { outputFiles } = await build({
      stdin: {
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { TaskWorkspaceBindingPanel } from './TaskWorkspaceBindingPanel.jsx';
          let saved = null;
          window.bindingFixture = { writes: 0, reads: 0, shouldSave: true, immediateReply: false };
          const adapter = {
            getTaskWorkspaceBinding: async () => { window.bindingFixture.reads++; return saved; },
            inspectTaskWorkspaceBinding: async () => { throw new Error('unexpected inspection'); },
            previewTaskWorkspaceBinding: async ({ handoffId, workspaceRoot, declaredScope }) => ({
              status: 'ready',
              input: { handoffId, workspaceRoot, declaredScope, branch: 'fixture', repositoryId: 'synthetic-repo',
                baseCommit: 'a'.repeat(40), currentCommit: 'b'.repeat(40), ...(saved ? { expectedRevision: saved.revision } : {}) },
            }),
            bindTaskWorkspace: async (input) => {
              window.bindingFixture.writes++;
              const failure = window.bindingFixture.nextFailure;
              if (failure) {
                window.bindingFixture.nextFailure = null;
                if (failure === 'workspace-binding-revision-conflict') {
                  saved = { ...saved, revision: saved.revision + 1, declaredScope: ['src/concurrent.mjs'] };
                }
                throw new Error(failure);
              }
              if (window.bindingFixture.shouldSave) saved = { ...input, revision: (input.expectedRevision ?? 0) + 1 };
              if (window.bindingFixture.immediateReply) return { status: 'verified', binding: saved };
              return new Promise(resolve => { window.releaseBindingReply = () => resolve({ status: 'verified', binding: saved }); });
            },
          };
          createRoot(document.getElementById('root')).render(
            <TaskWorkspaceBindingPanel adapter={adapter} handoffId="synthetic-task" />);
        `,
        resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx',
      },
      bundle: true, write: false, platform: 'browser', define: { 'process.env.NODE_ENV': '"test"' },
    });
    const browser = await chromium.launch({ channel: 'msedge', headless: true,
      args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 620 } });
      page.setDefaultTimeout(4000);
      await page.clock.install();
      await page.setContent('<!doctype html><div id="root"></div>');
      await page.addScriptTag({ content: outputFiles[0].text });
      await page.getByText('代码工作区与修改范围', { exact: true }).press('Enter');
      const root = page.getByRole('textbox', { name: '已有代码目录', exact: true });
      const scope = page.getByRole('textbox', { name: '计划修改的文件或目录（每行一项）' });
      const preview = page.getByRole('button', { name: '检查目录与范围', exact: true });
      const save = page.getByRole('button', { name: '确认关联此任务', exact: true });
      const readback = page.getByRole('button', { name: '核对绑定结果', exact: true });
      await root.fill('F:/synthetic/first');
      await scope.fill('src/fixture.mjs');
      await preview.press('Enter');
      await save.press('Enter');
      expect(await page.evaluate(() => window.bindingFixture.writes)).toBe(1);
      await page.clock.fastForward(15_050);
      expect(await readback.isVisible()).toBe(true);
      expect(await root.isDisabled()).toBe(true);
      expect(await save.count()).toBe(0);
      await readback.and(page.locator(':focus')).press('Enter');
      await page.getByText('已核对，当前登记与本次确认一致。', { exact: true }).waitFor();
      expect(await root.inputValue()).toBe('F:/synthetic/first');
      await page.evaluate(() => window.releaseBindingReply());
      expect(await page.evaluate(() => window.bindingFixture.writes)).toBe(1);

      await page.evaluate(() => { window.bindingFixture.shouldSave = false; });
      await root.fill('F:/synthetic/second');
      await preview.press('Enter');
      await save.press('Enter');
      await page.clock.fastForward(15_050);
      await readback.press('Enter');
      await page.getByText(/未找到与本次确认一致的绑定/u).waitFor();
      expect(await root.inputValue()).toBe('F:/synthetic/second');
      expect(await scope.inputValue()).toBe('src/fixture.mjs');
      expect(await save.count()).toBe(0);
      expect(await preview.evaluate(button => button === document.activeElement)).toBe(true);
      expect(await page.evaluate(() => ({ writes: window.bindingFixture.writes, reads: window.bindingFixture.reads })))
        .toEqual({ writes: 2, reads: 3 });

      await page.evaluate(() => Object.assign(window.bindingFixture, { shouldSave: true, immediateReply: true }));
      await preview.press('Enter');
      await save.press('Enter');
      await page.getByText('工作区绑定已保存。', { exact: true }).waitFor();
      expect(await root.inputValue()).toBe('F:/synthetic/second');

      await root.fill('F:/synthetic/third');
      await preview.press('Enter');
      await page.evaluate(() => { window.bindingFixture.nextFailure = 'workspace-binding-revision-conflict'; });
      await save.press('Enter');
      await page.getByText(/当前登记版本已变化/u).waitFor();
      expect(await save.count()).toBe(0);
      await readback.and(page.locator(':focus')).press('Enter');
      await page.getByText(/未找到与本次确认一致的绑定/u).waitFor();
      expect(await page.getByText(/本任务修改范围 · src\/concurrent.mjs/u).isVisible()).toBe(true);
      expect(await root.inputValue()).toBe('F:/synthetic/third');
      expect(await scope.inputValue()).toBe('src/fixture.mjs');
      expect(await page.evaluate(() => window.bindingFixture.writes)).toBe(4);

      await preview.press('Enter');
      await page.evaluate(() => { window.bindingFixture.nextFailure = 'workspace-binding-verification-failed'; });
      await save.press('Enter');
      await page.getByRole('alert').getByText(/目录、分支或提交已变化/u).waitFor();
      expect(await save.count()).toBe(0);
      expect(await preview.evaluate(button => button === document.activeElement)).toBe(true);
      expect(await root.inputValue()).toBe('F:/synthetic/third');
    } finally {
      await browser.close();
    }
  }, 15000);
});
