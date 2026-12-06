import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reopens the same archived passage after a directory timeout and returns to the originating task', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';

      const card = { id:'fixture-card', title:'合成业务卡', projectName:'合成项目', metrics:[] };
      const agent = { id:'fixture-agent', name:'合成 Agent', role:'', status:'enabled' };
      const task = { id:'fixture-task', cardId:card.id, agentId:agent.id, requestId:'created',
        goal:'合成归档来源任务', createdAt:'2026-11-20T00:00:00Z',
        execution:{status:'completed', sessionId:'fixture-session', requestId:'fixture-request'},
        snapshot:{card,agent} };
      const relativePath = '资料/合成引用.md';
      const commit = 'a'.repeat(64);
      const entry = { type:'markdown', name:'合成引用.md', relativePath, readAllowed:true, linkAllowed:true };
      const fixtureText = { type:'text', name:'合成纯文本.txt', relativePath:'资料/合成纯文本.txt', readAllowed:true };
      window.fixture = { manifest:0, paths:[], previews:[], pending:true, binding:'bound', links:[], failLink:true };
      const fixture = window.fixture;
      const overview = {sections:[{id:'fixture-navigation',label:'合成档案快捷分类',relativePath:'资料'}]};
      const compact = window.location.search === '?compact';
      const common = () => ({ cards:[card], agents:[agent], archiveWorkspaceCapability:true, archiveBindingId:fixture.binding });
      const { requestId: _creation, ...summary } = task;
      const adapter = {
        getWorkspace: async () => ({ ...common(), handoffs:[task] }),
        ...(compact ? {
          getWorkspaceOverview: async () => ({ ...common(), handoffs:[], overviewHandoffs:[summary],
            todoOverviewCapability:true, taskDetailScopeCapability:true, workspaceRevision:'fixture-overview' }),
          getWorkspaceTaskHistory: async (cardId, ids) => ({ ...common(),
            todoOverviewCapability:true, taskDetailScopeCapability:true, overviewHandoffs:[summary],
            detailCardId:cardId, detailHandoffIds:ids, handoffs:ids.includes(task.id) ? [task] : [] }),
        } : {}),
        getHandoff: async () => task,
        listCardLinks: async () => ({links:[]}),
        getTaskMemoryManifest: async () => {
          fixture.manifest++;
          return { handoffId:task.id, current:{sessionId:task.execution.sessionId, requestId:task.execution.requestId,
            documents:[{relativePath,state:'read',receiptId:'fixture-receipt'}]}, history:[] };
        },
        inspectTaskMemorySource: async () => ({ status:'matched', excerpt:'合成证据行',
          source:{relativePath,bindingId:'bound'}, passage:{startLine:2,endLine:2,contentSha256:commit} }),
        getArchiveLocation: async () => ({root:'X:/fixture-archive',bindingId:fixture.binding,identityValid:true}),
        getArchiveOverview: async () => {
          if (window.finishOverview) return overview;
          return new Promise(resolve => { window.finishOverview = () => resolve(overview); });
        },
        listCardArchiveLinks: async () => fixture.links,
        saveCardArchiveLink: async (cardId, file, bindingId) => {
          if (bindingId !== 'bound') throw new Error('合成档案绑定缺失');
          if (cardId !== card.id || file !== relativePath || fixture.failLink) throw new Error('合成关联响应未返回');
          fixture.links = [{relativePath:file}];
          return fixture.links;
        },
        listArchiveEntries: async folder => {
          fixture.paths.push(folder);
          if (folder !== '资料') return [];
          if (fixture.pending) {
            fixture.pending = false;
            return new Promise(resolve => { window.finishOldDirectory = resolve; });
          }
          return [entry, fixtureText];
        },
        previewArchiveEntry: async (file,binding) => {
          fixture.previews.push([file,binding]);
          if (file === fixtureText.relativePath) return {type:'text',relativePath:file,text:'合成纯文本正文'};
          return {type:'markdown',relativePath:file,contentSha256:commit,text:'合成标题\\n合成证据行\\n合成末行'};
        },
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    ` },
    define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.css':'empty' },
    bundle:true, write:false, platform:'browser', format:'iife',
  })).outputFiles[0].text;
  const browser = await chromium.launch({channel:'msedge',headless:true,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    for (const compact of [false, true]) {
      const page = await browser.newPage({viewport:{width:900,height:740},serviceWorkers:'block'});
      const fixtureUrl = 'https://archive-source.test/' + (compact ? '?compact' : '');
      page.setDefaultTimeout(4500);
      await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === fixtureUrl
        ? route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}) : route.abort());
      await page.clock.install();
      await page.goto(fixtureUrl);
      await page.addScriptTag({content:bundle});
      await page.getByRole('navigation', {name:'工作台主导航'}).getByRole('button', {name:/^任务(?:\s|$)/u}).press('Enter');
      await page.getByRole('button', {name:/^全部任务/}).press('Enter');
      await page.getByRole('button', {name:'查看任务：合成归档来源任务'}).press('Enter');
      const memory = page.getByText('本轮读取了哪些资料',{exact:true});
      const records = page.locator('.task-technical-history');
      const recordsSummary = records.locator(':scope > summary');
      await recordsSummary.waitFor({ state: 'attached' });
      if (!await recordsSummary.isVisible()) await page.getByText('任务记录与设置', { exact: true }).press('Enter');
      expect(await memory.isVisible()).toBe(false);
      await recordsSummary.press('Enter');
      await memory.waitFor();
      expect(await page.evaluate(() => window.fixture.manifest)).toBe(0);
      await memory.press('Enter');
      const shortcut = page.getByRole('navigation',{name:'档案快捷视图和目录'}).getByRole('button',{name:'合成档案快捷分类'});
      const openSource = async () => {
        await page.getByRole('button',{name:'核对来源和片段'}).press('Enter');
        await page.getByRole('button',{name:'定位原文对应行'}).press('Enter');
        await page.waitForFunction(() => typeof window.finishOldDirectory === 'function');
        await page.evaluate(() => window.finishOverview());
        await shortcut.waitFor();
        await page.clock.runFor(15_100);
      };
      await openSource();
      const retry = page.getByRole('button',{name:'重新打开原文',exact:true});
      await retry.press('Enter',{timeout:2300});
      const original = page.getByRole('heading',{name:'合成引用.md',exact:true});
      await page.getByRole('status').filter({hasText:'已定位 · 第 2–2 行'}).waitFor();
      expect(await shortcut.isVisible()).toBe(true);
      await expect.poll(() => original.evaluate(element => document.activeElement === element)).toBe(true);
      expect(await page.evaluate(() => window.fixture.previews)).toEqual([['资料/合成引用.md','bound']]);
      if (compact) {
        await page.addStyleTag({ path: fileURLToPath(new URL('../src/client/workbench.css', import.meta.url)) });
        await page.addStyleTag({ path: fileURLToPath(new URL('../src/client/archive-workspace.css', import.meta.url)) });
        await page.addStyleTag({ path: fileURLToPath(new URL('../src/client/interface.css', import.meta.url)) });
        await page.emulateMedia({ forcedColors: 'active' });
        const current = page.getByRole('button', { name: /^合成引用\.md/ });
        const other = page.getByRole('button', { name: /^合成纯文本\.txt/ });
        await other.press('Shift');
        expect(await current.getAttribute('aria-current')).toBe('true');
        expect(await other.getAttribute('aria-current')).toBeNull();
        const appearance = (row) => row.evaluate((button) => {
          const style = getComputedStyle(button);
          return { edge: parseFloat(style.borderInlineStartWidth), focus: button.matches(':focus-visible'),
            outline: style.outlineStyle };
        });
        expect(await appearance(current)).toMatchObject({ edge: 3, focus: false });
        expect(await appearance(other)).toMatchObject({ edge: 1, focus: true, outline: 'solid' });
        await page.emulateMedia({ forcedColors: 'none' });
      }
      await page.evaluate(() => window.finishOldDirectory([]));
      await page.clock.runFor(50);
      await page.getByRole('status').filter({hasText:'已定位 · 第 2–2 行'}).waitFor();
      const inspector = page.getByRole('complementary',{name:'档案预览与卡片关联'});
      const references = inspector.getByRole('region',{name:'业务卡片关联'});
      expect(await inspector.getByLabel('引用段落和上下文').evaluate(node =>
        Boolean(node.compareDocumentPosition(node.closest('aside').querySelector('.archive-card-links')) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
      await references.getByLabel('选择业务卡片').selectOption('fixture-card');
      const link = references.getByRole('button',{name:'关联所选条目',exact:true});
      await expect.poll(() => link.isEnabled()).toBe(true);
      await link.press('Enter');
      await references.getByRole('alert').filter({hasText:'尚未确认关联结果'}).waitFor();
      await page.evaluate(() => { window.fixture.failLink = false; });
      await references.getByRole('button',{name:'刷新引用',exact:true}).press('Enter');
      await expect.poll(() => link.isEnabled()).toBe(true);
      await link.press('Enter');
      await references.getByRole('list',{name:'已关联条目'}).locator('li > span').filter({hasText:'资料/合成引用.md'}).waitFor();
      await page.getByRole('button',{name:/^合成纯文本\.txt/}).press('Enter');
      const text = inspector.getByLabel('纯文本原文');
      await text.waitFor();
      expect(await text.textContent()).toBe('合成纯文本正文');
      await text.press('ArrowDown');
      expect(await text.evaluate(node => document.activeElement === node)).toBe(true);
      await inspector.getByRole('button',{name:'返回原任务',exact:true}).press('Enter');
      await page.getByRole('heading',{name:'合成归档来源任务',exact:true}).waitFor();
      await expect.poll(() => memory.evaluate(element => document.activeElement === element)).toBe(true);
      expect(await records.getAttribute('open')).not.toBeNull();
      await page.getByText('有读取回执',{exact:true}).waitFor();
      expect(await page.evaluate(() => window.fixture.manifest)).toBe(2);

      await page.evaluate(() => { window.fixture.pending = true; window.finishOldDirectory = null; });
      await openSource();
      const before = await page.evaluate(() => window.fixture.paths.length);
      const previewCount = await page.evaluate(() => window.fixture.previews.length);
      await page.evaluate(() => { window.fixture.binding = 'different'; });
      await retry.press('Enter',{timeout:2300});
      await page.getByRole('alert').filter({hasText:'此来源属于此前绑定的档案'}).waitFor();
      expect(await page.evaluate(() => window.fixture.paths.length)).toBe(before);
      expect(await page.evaluate(() => window.fixture.previews.length)).toBe(previewCount);
      await page.getByRole('button',{name:'返回原任务',exact:true}).press('Enter');
      await page.getByRole('heading',{name:'合成归档来源任务',exact:true}).waitFor();
      await page.close();
    }
  } finally { await browser.close(); }
}, 22000);

it('opens references and matched sources only from the archive shown on the card', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      const card = { id:'fixture-card', title:'合成引用卡片', metrics:[] };
      const entries = ['markdown', 'image'].map((type, index) => {
        const name = index ? '合成图片.png' : '合成说明.md';
        return { type, name, relativePath:'资料/' + name, readAllowed:true, linkAllowed:true };
      });
      const directory = { type:'directory', name:'资料', relativePath:'资料' };
      window.fixture = { binding:'original', changeAtDirectoryRead:false, unavailable:false, directoryReads:[], previews:[], sourceReads:[] };
      const fixture = window.fixture;
      const adapter = {
        getWorkspace: async () => ({ cards:[card], agents:[], handoffs:[], archiveWorkspaceCapability:true, archiveBindingId:'original' }),
        getArchiveLocation: async () => ({ root:'X:/' + fixture.binding, bindingId:fixture.binding,
          identityValid:!fixture.unavailable, unavailableReason:fixture.unavailable ? 'missing' : undefined }),
        getArchiveOverview: async () => ({ sections:[] }),
        listCardArchiveLinks: async () => entries.map(({relativePath}) => ({relativePath})),
        listArchiveCardSources: async (id, binding) => {
          fixture.sourceReads.push([id, binding ?? null]);
          if (binding && binding !== fixture.binding) throw new Error('archive-binding-changed-before-read');
          return [directory, entries[0]].map(({relativePath, name}) => ({relativePath, label:name}));
        },
        listArchiveEntries: async (folder, binding) => {
          if (folder === '') return [directory];
          if (folder !== '资料') return [];
          if (fixture.changeAtDirectoryRead) fixture.binding = 'replacement';
          fixture.directoryReads.push([folder, binding ?? null]);
          if (fixture.unavailable) throw new Error('archive-root-location-missing');
          if (binding && binding !== fixture.binding) throw new Error('archive-binding-changed-before-read');
          return entries;
        },
        previewArchiveEntry: async (relativePath, binding) => {
          fixture.previews.push([relativePath, binding]);
          const file = entries.find(entry => entry.relativePath === relativePath);
          return { relativePath, type:file.type, text:fixture.binding + ' 合成目录正文', mimeType:'image/png',
            base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=' };
        },
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    ` },
    define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.css':'empty' },
    bundle:true, write:false, platform:'browser', format:'iife',
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel:'msedge', headless:true,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const url = 'https://whole-file-reference.test/';
    for (const scenario of ['rebound-matched-directory', 'matched-directory', 'matched-markdown', 'recover-matched-markdown',
      'rebound-before-open', 'rebound-during-open', 'markdown', 'image']) {
      const page = await browser.newPage({ viewport:{width:1000,height:740}, serviceWorkers:'block' });
      try {
        page.setDefaultTimeout(4000);
        await page.route('**/*', route => route.request().url() === url
          ? route.fulfill({ contentType:'text/html', body:'<div id="root"></div>' }) : route.abort());
        await page.goto(url);
        await page.addScriptTag({ content:bundle });
        await page.getByRole('button', { name:'卡片列表', exact:true }).click();
        await page.getByRole('button', { name:'合成引用卡片', exact:true }).click();
        const matched = scenario.includes('matched-');
        const opensDirectory = scenario.endsWith('directory');
        const rebound = scenario.startsWith('rebound');
        const recover = scenario.startsWith('recover');
        const refs = page.locator(matched ? '.card-archive-sources' : '.card-references');
        await refs.locator('summary').click();
        const name = scenario === 'image' ? '合成图片.png' : '合成说明.md';
        const path = opensDirectory ? '资料' : '资料/' + name;
        const reference = matched ? refs.getByRole('listitem').filter({ has:page.getByText(path, { exact:true }) })
          .getByRole('button', { name:'查看原档案', exact:true }) : refs.getByRole('button', { name:path, exact:true });
        await reference.waitFor();
        if (rebound && scenario !== 'rebound-during-open') await page.evaluate(() => { window.fixture.binding = 'replacement'; });
        if (scenario === 'rebound-during-open') await page.evaluate(() => { window.fixture.changeAtDirectoryRead = true; });
        if (recover) await page.evaluate(() => { window.fixture.unavailable = true; });
        await reference.press('Enter');
        const archive = page.getByRole('region', { name:'协作档案', exact:true });
        const fileEntry = archive.getByRole('region', { name:'档案条目' }).getByRole('button', { name:/^合成说明\.md/ });
        if (recover) {
          const unavailable = archive.getByRole('alert').filter({ hasText:'找不到原档案目录' });
          const reopen = archive.getByRole('button', { name:'重新打开原文', exact:true });
          await unavailable.waitFor();
          await reopen.press('Enter');
          await unavailable.waitFor();
          expect(await page.evaluate(() => [window.fixture.directoryReads, window.fixture.previews])).toEqual([[], []]);
          await page.evaluate(() => { window.fixture.unavailable = false; });
          await reopen.press('Enter');
        }
        if (rebound) {
          const alert = archive.getByRole('alert').filter({ hasText:/此前绑定的档案|另一份绑定档案/ });
          await alert.or(opensDirectory ? fileEntry : archive.getByLabel('Markdown 原文')).first().waitFor();
          expect(await page.evaluate(() => window.fixture.previews)).toEqual([]);
          if (opensDirectory) expect(await page.evaluate(() => window.fixture.directoryReads)).toEqual([]);
          await alert.waitFor();
        } else if (opensDirectory) {
          await fileEntry.waitFor();
        } else if (scenario === 'image') {
          await archive.getByRole('img', { name, exact:true }).waitFor();
        } else {
          await archive.getByLabel('Markdown 原文').filter({ hasText:'original 合成目录正文' }).waitFor();
        }
        const calls = await page.evaluate(() => ({ listings:window.fixture.directoryReads, previews:window.fixture.previews }));
        expect(calls.listings).toEqual(rebound && scenario !== 'rebound-during-open' ? [] : [['资料', 'original']]);
        expect(calls.previews).toEqual(rebound || opensDirectory ? [] : [[path, 'original']]);
        if (matched) expect(await page.evaluate(() => window.fixture.sourceReads[0])).toEqual(['fixture-card', 'original']);
        await archive.getByRole('button', { name:'返回原卡片', exact:true }).press('Enter');
        await page.getByRole('heading', { name:'合成引用卡片', exact:true }).waitFor();
        await refs.locator('summary').and(page.locator(':focus')).waitFor();
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
}, 28000);
