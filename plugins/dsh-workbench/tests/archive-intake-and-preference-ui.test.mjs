import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';

let browser;
let bundle;

beforeAll(async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const built = await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { ArchivePersonalIntake } from './ArchivePersonalIntake.jsx';
      import { AssignmentArchive } from './AssignmentDesk.jsx';

      window.archiveReads = [];
      window.archiveCreates = [];
      window.remotePreference = '原来保存的偏好';
      const adapter = {
        getGenericArchiveState: async () => {
          window.archiveReads.push(window.remotePreference);
          return { status: 'ready', preference: window.remotePreference, files: [] };
        },
        saveGenericArchivePreference: ({ preference }) => new Promise(resolve => {
          window.finishArchiveSave = () => resolve({ saved: true, preference });
        }),
        createPersonalArchive: async (draft) => {
          window.archiveCreates.push(draft);
          return { created: true };
        },
      };
      function Fixture() {
        const disclosure = React.useRef(null);
        return window.fixture === 'preference'
          ? <AssignmentArchive adapter={adapter} visible archiveState="ready" revision={0}
              targets={[]} archiveDisclosure={disclosure} />
          : <ArchivePersonalIntake adapter={adapter} />;
      }
      createRoot(document.getElementById('root')).render(<Fixture />);
    ` },
    define: { 'process.env.NODE_ENV': '"test"' },
    loader: { '.css': 'empty' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
  });
  bundle = built.outputFiles[0].text;
  browser = await chromium.launch({
    channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
});

afterAll(() => browser?.close());

async function openFixture(fixture) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(3500);
  const url = 'https://archive-fixture.test/' + fixture;
  try {
    await page.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' }) : route.abort());
    await page.goto(url);
    await page.evaluate(name => { window.fixture = name; }, fixture);
    await page.addScriptTag({ content: bundle });
    return page;
  } catch (error) {
    await page.close();
    throw error;
  }
}

it('refreshes a reopened archive after the pending preference receipt arrives', async () => {
  const page = await openFixture('preference');
  try {
    const archive = page.getByText('查看通用档案历史', { exact: true });
    await archive.press('Enter');
    await page.getByText('协作偏好 · 已保存', { exact: true }).press('Enter');
    const preference = page.getByRole('textbox', { name: '希望 AI 以后怎么和你配合？' });
    await preference.fill('本窗口保存的偏好');
    await page.getByRole('button', { name: '确认保存偏好', exact: true }).press('Enter');
    await page.getByText('正在保存偏好…', { exact: true }).waitFor();

    await archive.press('Enter');
    await preference.waitFor({ state: 'detached' });
    await archive.press('Enter');
    await page.getByText('正在保存偏好…', { exact: true }).waitFor();

    await page.evaluate(() => {
      window.remotePreference = '另一窗口随后保存的偏好';
      window.finishArchiveSave();
    });
    await expect.poll(() => page.evaluate(() => window.archiveReads))
      .toEqual(['原来保存的偏好', '另一窗口随后保存的偏好']);
    await expect.poll(() => preference.inputValue()).toBe('另一窗口随后保存的偏好');
  } finally {
    await page.close();
  }
});

it('keeps personal archive creation unavailable until project and task issues are corrected', async () => {
  const page = await openFixture('intake');
  try {
    const paste = page.getByRole('textbox', { name: '粘贴 AI 生成的草稿' });
    const review = page.getByRole('button', { name: '核对草稿', exact: true });
    const draft = {
      background: '合成背景', preference: '用中文报告', bounds: '隔离测试',
      projects: [
        { name: '安装项目', scope: '安装说明', status: '已有初稿', nextStep: '检查' },
        { name: '安装项目', scope: '简化发布', status: '', nextStep: '', acceptance: '列出发布步骤' },
      ],
      tasks: [{ name: '', goal: '流程验证', status: '', nextStep: '', projectIndex: 3 }],
    };
    await paste.fill(JSON.stringify({ ...draft, projects: [], tasks: [] }));
    await review.press('Enter');
    await page.getByRole('heading', { name: '核对并修改内容', exact: true }).waitFor();
    await page.getByRole('button', { name: '返回粘贴草稿', exact: true }).press('Enter');
    await paste.fill(JSON.stringify(draft));
    await review.press('Enter');

    const invalid = page.getByRole('alert').filter({ hasText: '请处理项目或任务中的提示，再确认建档。' });
    await invalid.waitFor();
    const confirm = page.getByRole('button', { name: '确认新建并绑定', exact: true });
    expect(await confirm.isDisabled()).toBe(true);
    expect(await page.getByText(/^预览将创建的文件/u).count()).toBe(0);
    expect(await page.evaluate(() => window.archiveCreates)).toEqual([]);

    await page.getByText(/^项目（2）.*待核对/u).press('Enter');
    const duplicate = page.locator('details.personal-intake-file').filter({ hasText: '安装项目 · 名称待修正' }).last();
    await duplicate.locator('summary').first().press('Enter');
    await duplicate.getByRole('textbox', { name: /^项目名称/u }).fill('运营项目');

    await page.getByText(/^任务（1）.*待核对/u).press('Enter');
    const task = page.locator('details.personal-intake-file').filter({ hasText: '项目归属待修正' });
    await task.locator('summary').first().press('Enter');
    await page.getByRole('textbox', { name: /^任务名称/u }).fill('合成任务');
    expect(await confirm.isDisabled()).toBe(true);
    await page.getByRole('combobox', { name: /^所属项目/u }).selectOption({ label: '运营项目' });
    await invalid.waitFor({ state: 'detached' });
    await page.getByText(/^预览将创建的文件/u).waitFor();
    expect(await confirm.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.archiveCreates)).toEqual([]);
  } finally {
    await page.close();
  }
});