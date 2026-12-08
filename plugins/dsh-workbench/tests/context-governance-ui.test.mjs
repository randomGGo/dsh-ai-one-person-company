import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('shows saved progress first and connects recovery to the current task progress', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';

      const card = { id:'card', title:'合成项目卡', projectName:'合成项目', metrics:[] };
      const agent = { id:'agent', name:'合成人员', role:'', status:'enabled' };
      const recovering = window.location.search === '?recover';
      const task = { id:'task', cardId:card.id, agentId:agent.id, requestId:'created', goal:'合成接续任务',
        createdAt:'2026-11-20T00:00:00Z', execution:recovering ? {status:'interrupted', sessionId:'fixture-session',
          requestId:'fixture-request', diagnostic:{kind:'owner-reconnect-required'}} : {status:'pending'}, snapshot:{card,agent} };
      const state = window.fixture = { calls:[], readFailed:!recovering, reason:'task-continuation-checkpoint-missing',
        changeOnRead:false, saved:recovering ? null : {
        handoffId:task.id, version:1, stage:'进行中', progress:'已读合成文件', blockers:[],
        nextStep:'整理最初的说明', archiveDisposition:'required',
      } };
      const adapter = {
        getWorkspace:async () => ({cards:[card], agents:[agent], handoffs:[task],
          contextGovernanceCapability:true, sessionGovernanceOverviewCapability:true, archiveMaintenanceCapability:true,
          taskContinuationCapability:recovering}),
        getHandoff:async () => task,
        getContextGovernance:async (id) => {
          state.calls.push(['load',id]);
          if (state.readFailed) throw new Error('fixture-read-failed');
          return state.saved;
        },
        getSessionGovernanceOverview:async () => ({events:[{eventId:'fixture-event',eventType:'compaction',
          eventSeq:4,evidenceRef:'fixture-evidence'}], grantsByEvent:{}}),
        listArchiveMaintenanceProposals:async (id) => {state.calls.push(['archive',id]); return [];},
        ...(window.innerWidth > 1000 ? { dispatchRequiredArchiveMaintenance:async () => {
          state.calls.push(['dispatch']);
          throw new Error('Must not create archive tasks by opening proposals');
        } } : {}),
        saveContextCheckpoint:async (input) => {
          state.calls.push(['save',input.handoffId,input.expectedVersion]);
          if (input.expectedVersion !== (state.saved?.version ?? 0)) throw new Error('context-governance-version-conflict');
          state.saved = {...input,version:input.expectedVersion + 1};
          return state.saved;
        },
        prepareContextRotation:async (input) => {
          state.calls.push(['prepare',input.handoffId,input.expectedVersion]);
          const ready = state.saved.archiveDisposition === 'no-content-change';
          return {status:ready ? 'ready' : 'blocked',blockedReason:ready ? null : 'archive-maintenance-pending',
            checkpointVersion:state.saved.version,packetVersion:5,checkpoint:state.saved};
        },
        readContextResumePacket:async (input) => {
          state.calls.push(['verify',input.handoffId,input.expectedStateVersion,input.packetVersion]);
          if (state.changeOnRead) {
            state.saved = {...state.saved,version:state.saved.version + 1,nextStep:'会话更新后的下一步'};
            return {status:'blocked',blockedReason:'checkpoint-changed'};
          }
          return {status:'ready',checkpoint:state.saved};
        },
        inspectTaskContinuation:async (id) => {
          state.calls.push(['inspect',id]);
          return {status:'blocked',blockedReason:state.reason,
            ...(state.reason === 'task-continuation-outcome-unknown' ? {outcomeUnknown:true} : {})};
        },
        approveTaskContinuation:async () => { state.calls.push(['approve']); throw new Error('unexpected-approval'); },
        continueTaskContinuation:async () => { state.calls.push(['start']); throw new Error('unexpected-start'); },
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    ` },
    define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.css':'empty' },
    bundle:true, write:false, platform:'browser', format:'iife',
  })).outputFiles[0].text;
  const browser = await chromium.launch({channel:'msedge',headless:true,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    for (const width of [1200, 760]) {
      const page = await browser.newPage({viewport:{width,height:780},serviceWorkers:'block'});
      try {
        const url = 'https://context-governance.test/';
        page.setDefaultTimeout(5000);
        await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === url
          ? route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}) : route.abort());
        await page.goto(url);
        await page.addScriptTag({content:bundle});
        for (const css of ['interface.css','workbench.css']) {
          await page.addStyleTag({path:fileURLToPath(new URL('../src/client/' + css, import.meta.url))});
        }
        await page.getByRole('navigation',{name:'工作台主导航'}).getByRole('button',{name:/^任务/}).press('Enter');
        const tools = page.locator('.todo-tools');
        const toolsSummary = tools.getByText('辅助工具',{exact:true});
        const modelCheck = tools.getByText('模型服务检查',{exact:true});
        expect(await modelCheck.isVisible()).toBe(false);
        await toolsSummary.press('Enter');
        await modelCheck.waitFor();
        await toolsSummary.press('Enter');
        expect(await modelCheck.isVisible()).toBe(false);
        await page.getByRole('button',{name:/^全部任务/}).press('Enter');
        await page.getByRole('button',{name:'查看任务：合成接续任务'}).press('Enter');
        const record = page.locator('.current-task-record');
        await record.locator(':scope > summary').waitFor();
        expect(await record.evaluate(node => node.open)).toBe(false);
        const panel = page.locator('.context-governance-panel');
        const open = panel.getByText('进展与会话接续',{exact:true});
        const reload = panel.getByRole('button',{name:'重新读取进展'});
        const save = panel.getByRole('button',{name:'保存进展'});
        const verify = panel.getByRole('button',{name:/核对接续资料/,exact:false});
        const next = panel.getByRole('textbox',{name:'下一步',exact:true});
        await record.locator(':scope > summary').press('Enter');
        await open.waitFor();
        expect(await page.evaluate(() => window.fixture.calls.filter(([name]) => name === 'load'))).toEqual([]);
        await open.press('Enter');
        await panel.getByRole('alert').filter({hasText:'无法读取已保存的进展'}).waitFor();
        expect(await save.isVisible()).toBe(false);
        await page.evaluate(() => { window.fixture.readFailed = false; });
        await reload.press('Enter');
        await panel.getByText(/已完成进展 已读合成文件/).waitFor();
        expect(await next.isVisible()).toBe(false);
        expect(await panel.locator('details[aria-label="会话历史正文授权"]').evaluate(el => el.open)).toBe(false);
        await verify.press('Enter');
        await panel.getByRole('alert').filter({hasText:'档案更新尚未核对'}).waitFor();
        expect(await page.evaluate(() => window.fixture.calls.filter(([name]) => name === 'verify'))).toEqual([]);
        await panel.getByRole('button',{name:'查看档案修改建议'}).press('Enter');
        if (width > 1000) {
          await page.locator('.archive-maintenance-panel[open] > summary').and(page.locator(':focus')).waitFor();
          await page.waitForFunction(() => window.fixture.calls.some(([name,id]) => name === 'archive' && id === 'task'));
        } else {
          await panel.getByRole('status').filter({hasText:'暂无可查看的档案建议'}).waitFor();
          expect(await page.evaluate(() => window.fixture.calls.some(([name,id]) => name === 'archive' && id === 'task'))).toBe(true);
        }
        await panel.getByRole('button',{name:'编辑进展'}).press('Enter');
        await panel.getByRole('textbox',{name:'当前阶段'}).and(page.locator(':focus')).waitFor();
        await next.fill('放弃本次修改');
        await panel.getByRole('button',{name:'取消编辑'}).press('Enter');
        await panel.getByText(/已保存进展 · 第 1 版/).and(page.locator(':focus')).waitFor();
        await panel.getByRole('button',{name:'编辑进展'}).press('Enter');
        expect(await next.inputValue()).toBe('整理最初的说明');
        await next.fill('合成草稿下一步');
        await panel.getByRole('checkbox',{name:'我已确认这次进展无需更新协作档案'}).check();
        await page.evaluate(() => { window.fixture.saved = {...window.fixture.saved,version:2,nextStep:'另一窗口保存的进展'}; });
        await save.press('Enter');
        await panel.getByRole('alert').filter({hasText:'其他操作已更新进展'}).waitFor();
        expect(await save.isEnabled()).toBe(false);
        await reload.press('Enter');
        await panel.getByText(/已保存进展 · 第 2 版/).waitFor();
        expect(await next.inputValue()).toBe('合成草稿下一步');
        await save.press('Enter');
        await panel.getByText(/已保存进展 · 第 3 版/).and(page.locator(':focus')).waitFor();
        await page.evaluate(() => { window.fixture.changeOnRead = true; });
        await verify.press('Enter');
        await panel.getByRole('alert').filter({hasText:'其他操作已更新进展'}).waitFor();
        expect(await panel.getByText(/接续资料已核对/).count()).toBe(0);
        await page.evaluate(() => { window.fixture.changeOnRead = false; });
        await reload.press('Enter');
        await panel.getByText(/下一步 会话更新后的下一步/).waitFor();
        await verify.press('Enter');
        await panel.getByRole('status').filter({hasText:'接续资料已核对'}).waitFor();
        const operations = await page.evaluate(() => window.fixture.calls);
        expect(operations.slice(-2)).toEqual([['prepare','task',4],['verify','task',4,5]]);
        expect(operations.some(([name]) => name === 'dispatch')).toBe(false);
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      } finally { await page.close(); }
    }
    const page = await browser.newPage({viewport:{width:960,height:780},serviceWorkers:'block'});
    try {
      const url = 'https://context-governance.test/?recover';
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === url
        ? route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}) : route.abort());
      await page.goto(url);
      await page.addScriptTag({content:bundle});
      for (const css of ['interface.css','workbench.css']) {
        await page.addStyleTag({path:fileURLToPath(new URL('../src/client/' + css, import.meta.url))});
      }
      await page.getByRole('navigation',{name:'工作台主导航'}).getByRole('button',{name:/^任务/}).press('Enter');
      await page.getByRole('button',{name:/^全部任务/}).press('Enter');
      await page.getByRole('button',{name:'核对原会话：合成接续任务'}).press('Enter');
      const continuation = page.locator('#task-continuation-task');
      const continuationHeading = continuation.getByRole('heading',{name:'续作中断任务'});
      expect(await page.evaluate(() => window.fixture.calls.filter(([name]) => name === 'inspect'))).toEqual([]);
      await page.getByRole('region',{name:'当前任务进展',exact:true})
        .getByRole('button',{name:'检查原任务续作条件',exact:true}).press('Enter');
      await continuationHeading.and(page.locator(':focus')).waitFor();
      await continuation.getByRole('alert').filter({hasText:'此任务还没有保存进展'}).waitFor();
      expect(await page.evaluate(() => window.fixture.calls.some(([name]) => ['approve','start'].includes(name)))).toBe(false);
      const recovery = page.locator('#task-diagnostic-recovery-task');
      const recoverySummary = recovery.locator('summary').first();
      if (!await recoverySummary.isVisible()) await page.getByText('任务记录与设置',{exact:true}).press('Enter');
      if (!await recovery.evaluate(el => el.open)) await recoverySummary.press('Enter');
      await recovery.getByRole('link',{name:'前往续作核对'}).press('Enter');
      await continuationHeading.and(page.locator(':focus')).waitFor();
      const inspect = continuation.getByRole('button',{name:'检查续作条件'});
      const progress = page.locator('#task-diagnostic-progress-task');
      const progressSummary = progress.getByText('进展与会话接续',{exact:true});
      await continuation.getByRole('button',{name:'补充任务进展'}).press('Enter');
      await progressSummary.and(page.locator(':focus')).waitFor();
      await progress.getByRole('textbox',{name:'当前阶段'}).fill('交付前');
      await progress.getByRole('textbox',{name:'已完成进展'}).fill('已整理第一部分');
      await progress.getByRole('textbox',{name:'下一步',exact:true}).fill('核对剩余内容');
      await page.evaluate(() => {
        window.fixture.reason = 'archive-maintenance-pending';
        window.fixture.saved = { version:1, stage:'另一操作者的阶段' };
      });
      const saveAndCheck = progress.getByRole('button',{name:'保存进展并检查续作条件',exact:true});
      await saveAndCheck.press('Enter');
      await progress.getByRole('alert').filter({hasText:'其他操作已更新进展'}).waitFor();
      expect(await page.evaluate(() => window.fixture.calls.filter(([name]) => name === 'inspect')))
        .toEqual([['inspect','task']]);
      await progress.getByRole('button',{name:'重新读取进展'}).press('Enter');
      await saveAndCheck.click();
      await progress.getByText(/已保存进展 · 第 2 版/).waitFor();
      expect(await page.evaluate(() => window.fixture.saved.nextStep)).toBe('核对剩余内容');
      const returnAndCheck = progress.getByRole('button',{name:'返回并重新检查续作条件',exact:true});
      await continuationHeading.and(page.locator(':focus')).waitFor();
      await continuation.getByRole('alert').filter({hasText:'档案更新未通过核对'}).waitFor();
      expect(await page.evaluate(() => window.fixture.calls.filter(([name]) => name === 'inspect' || name === 'save')))
        .toEqual([['inspect','task'],['save','task',0],['save','task',1],['inspect','task']]);
      await continuation.getByRole('button',{name:'查看接续资料'}).press('Enter');
      await progressSummary.and(page.locator(':focus')).waitFor();
      await page.evaluate(() => { window.fixture.reason = 'task-continuation-outcome-unknown'; });
      await returnAndCheck.press('Enter');
      await continuation.getByRole('alert').filter({hasText:'本次操作的结果待核对'}).waitFor();
      await inspect.press('Enter');
      await continuation.getByRole('alert').filter({hasText:'本次操作的结果待核对'}).waitFor();
      expect(await continuation.getByRole('button',{name:/任务进展|接续资料|开始续作/}).count()).toBe(0);
      expect(await page.evaluate(() => window.fixture.calls.some(([name]) => ['approve','start'].includes(name)))).toBe(false);
    } finally { await page.close(); }
  } finally { await browser.close(); }
}, 22000);
