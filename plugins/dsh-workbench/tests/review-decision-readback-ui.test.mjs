import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reconciles unconfirmed review requests and Owner decisions before allowing an exact retry', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const fixture = createFixtureAdapter();
    const taskId = 'fixture-handoff-completed-user-review';
    window.decisions = [];
    window.creates = [];
    const createMode = window.reviewMode.startsWith('create-');
    window.commitOtherRequest = () => fixture.createReviewRequest({ handoffId: taskId, risk: 'irreversible', rationale: '合成：另一窗口的请求' });
    window.readSavedRequests = async () => (await fixture.getWorkspace()).reviewRequests;
    const adapter = {
      ...fixture,
      getWorkspace: async () => {
        if (window.readMode === 'offline') throw Error('synthetic read unavailable');
        const state = await fixture.getWorkspace();
        if (window.readMode === 'wrong-binding') state.reviewRequests = state.reviewRequests.map(record => ({
          ...record, sessionId: 'unrelated-session',
        }));
        if (window.reviewMode === 'stale') state.reviewRequests = state.reviewRequests.map(record => ({
          ...record, resultBinding: 'stale',
        }));
        if (window.readMode === 'changed-result') {
          state.handoffs.find(task => task.id === taskId).execution.result.summary = '合成：同一会话的新成果';
        }
        return state;
      },
      createReviewRequest: async (input) => {
        window.creates.push(input);
        if (window.creates.length === 1) {
          const saved = window.reviewMode === 'create-recorded' ? await fixture.createReviewRequest(input) : null;
          await new Promise(resolve => { window.releaseCreate = resolve; });
          if (saved) return saved;
        }
        return fixture.createReviewRequest(input);
      },
      decideReviewRequest: async (input) => {
        window.decisions.push(input);
        if (window.waitFirstDecision) {
          if (window.decisions.length === 1) await new Promise(resolve => { window.releaseDecision = resolve; });
          return fixture.decideReviewRequest(input);
        }
        const saved = await fixture.decideReviewRequest(input);
        return new Promise(resolve => { window.releaseDecision = () => resolve(saved); });
      },
    };
    const request = createMode || window.reviewMode === 'unrequested' ? Promise.resolve(null)
      : fixture.createReviewRequest({ handoffId: taskId, risk: 'important', rationale: '合成待验收请求' });
    request.then((request) => {
      if (request) window.commitOtherDecision = () => fixture.decideReviewRequest({ id: request.id, decision: 'reject', reason: '合成：另一窗口决定' });
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    });
  `, resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx' }, bundle: true,
    platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'] });
  try {
    for (const mode of ['recorded', 'pending', 'changed', 'unrequested', 'stale',
      'create-recorded', 'create-pending', 'create-competing', 'create-replaced']) {
      const width = mode === 'unrequested' || mode === 'stale' ? 800 : 1040;
      const page = await browser.newPage({ viewport: { width, height: 720 }, serviceWorkers: 'block' });
      const url = 'http://127.0.0.1/review-decision-fixture';
      page.setDefaultTimeout(3300);
      await page.route('**/*', route => route.request().url() === url ? route.fulfill({
        body: '<!doctype html><html lang="zh"><div id="root"></div></html>',
        contentType: 'text/html; charset=utf-8',
      }) : route.abort());
      await page.goto(url);
      await page.clock.install();
      await page.evaluate(mode => {
        window.reviewMode = mode;
        window.waitFirstDecision = mode !== 'recorded';
      }, mode);
      await page.addScriptTag({ content: bundle });
      const nav = page.getByRole('navigation', { name: '工作台主导航' });
      await nav.getByRole('button', { name: /^待办/u }).press('Enter');
      const progress = page.getByRole('region', { name: '当前任务进展', exact: true });
      const review = page.getByRole('region', { name: '结果复核与用户决策', exact: true });
      if (mode.startsWith('create-')) {
        await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
        await page.getByRole('button', { name: '查看结果：复核内容互动记录', exact: true }).press('Enter');
        await progress.getByRole('button', { name: '发起成果验收', exact: true }).press('Enter');
        await review.getByRole('combobox', { name: '风险类型' }).selectOption('important');
        const rationale = review.getByRole('textbox', { name: '提出理由', exact: true });
        await rationale.fill('合成：申请验收当前成果');
        await review.getByRole('button', { name: '提交验收请求', exact: true }).press('Enter');
        await page.waitForFunction(() => window.releaseCreate);
        await page.clock.fastForward(15_100);
        const check = review.getByRole('button', { name: '核对本次验收请求', exact: true });
        await check.waitFor();
        expect(await rationale.inputValue()).toBe('合成：申请验收当前成果');
        expect(await rationale.isDisabled()).toBe(true);
        expect(await check.evaluate(el => document.activeElement === el)).toBe(true);
        const retry = review.getByRole('button', { name: '按原请求重试', exact: true });
        expect(await retry.count()).toBe(0);
        if (mode === 'create-recorded') {
          await page.evaluate(() => { window.readMode = 'offline'; });
          await check.press('Enter');
          await review.getByText(/暂时无法核对本次验收请求/).waitFor();
          await page.evaluate(() => { window.readMode = 'wrong-binding'; });
          await check.press('Enter');
          await review.getByText(/已有请求与本次成果不一致/).waitFor();
          expect(await retry.count()).toBe(0);
          await page.evaluate(() => { window.readMode = 'matched'; });
          await check.press('Enter');
          await review.getByText('验收请求已保存。', { exact: true }).waitFor();
        } else if (mode === 'create-pending') {
          await check.press('Enter');
          await review.getByText(/本次请求尚未记录/).waitFor();
          await retry.press('Enter');
          await review.getByText('验收请求已保存。', { exact: true }).waitFor();
          const writes = await page.evaluate(() => window.creates);
          expect(writes).toHaveLength(2);
          expect(writes[1]).toEqual(writes[0]);
          await page.evaluate(() => window.releaseCreate());
        } else if (mode === 'create-competing') {
          await page.evaluate(() => window.commitOtherRequest());
          await check.press('Enter');
          await review.getByText(/已读取另一份验收请求/).waitFor();
          await review.getByText('提出理由：合成：另一窗口的请求', { exact: true }).waitFor();
          expect(await review.getByText('验收请求已保存。', { exact: true }).count()).toBe(0);
        } else {
          await page.evaluate(() => { window.readMode = 'changed-result'; });
          await check.press('Enter');
          await review.getByText(/原成果已变化/).waitFor();
          expect(await retry.count()).toBe(0);
          await review.getByRole('button', { name: '停止核对并放弃草稿', exact: true }).press('Enter');
          expect(await rationale.inputValue()).toBe('');
        }
        expect(await page.evaluate(() => window.creates.length)).toBe(mode === 'create-pending' ? 2 : 1);
        const saved = await page.evaluate(() => window.readSavedRequests());
        expect(saved).toHaveLength(mode === 'create-replaced' ? 0 : 1);
        await nav.getByRole('button', { name: '总览', exact: true }).press('Enter');
        await page.getByRole('heading', { name: '业务总览', exact: true }).waitFor();
        await page.close();
        continue;
      }
      if (mode === 'unrequested' || mode === 'stale') {
        await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
        await page.getByRole('button', { name: '查看结果：复核内容互动记录', exact: true }).press('Enter');
        const open = progress.getByRole('button', { name: mode === 'stale' ? '查看历史验收' : '发起成果验收', exact: true });
        await open.press('Enter');
        expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
        const submit = review.getByRole('button', { name: '提交验收请求', exact: true });
        if (mode === 'stale') {
          await review.getByText(/历史状态：/).waitFor();
          expect(await submit.count()).toBe(0);
          expect(await review.getByRole('button', { name: '记录接受此验收请求', exact: true }).count()).toBe(0);
        } else {
          expect(await submit.isDisabled()).toBe(true);
        }
        await review.getByRole('button', { name: '返回任务进展', exact: true }).press('Enter');
        expect(await open.evaluate(el => document.activeElement === el)).toBe(true);
        expect(await page.evaluate(() => window.decisions.length)).toBe(0);
        await page.close();
        continue;
      }
      await page.getByRole('button', { name: '查看任务并决定：复核内容互动记录', exact: true }).press('Enter');
      await progress.getByRole('button', { name: '查看验收请求', exact: true }).press('Enter');
      const reason = review.getByRole('textbox', { name: '决定理由', exact: true });
      await reason.fill('合成：对照记录通过');
      const accept = review.getByRole('button', { name: '记录接受此验收请求', exact: true });
      await accept.press('Enter');
      await page.waitForFunction(() => window.releaseDecision);
      await page.clock.fastForward(15_100);
      const check = review.getByRole('button', { name: '核对本次验收决定', exact: true });
      await check.waitFor();
      expect(await accept.isDisabled()).toBe(true);
      expect(await reason.inputValue()).toBe('合成：对照记录通过');
      expect(await check.evaluate(el => document.activeElement === el)).toBe(true);
      const retry = review.getByRole('button', { name: '按原决定重试', exact: true });
      expect(await retry.count()).toBe(0);
      if (mode === 'changed') {
        await page.evaluate(() => window.commitOtherDecision());
        await check.press('Enter');
        await review.getByText(/其内容与本次提交不同/).waitFor();
        await review.getByText('已记录驳回', { exact: true }).waitFor();
        expect(await review.getByText('本次验收决定已核对。', { exact: true }).count()).toBe(0);
        expect(await retry.count()).toBe(0);
        expect(await page.evaluate(() => window.decisions.length)).toBe(1);
        await page.close();
        continue;
      }
      if (mode === 'pending') {
        await check.press('Enter');
        await review.getByText(/本次决定尚未记录/).waitFor();
        expect(await page.evaluate(() => window.decisions.length)).toBe(1);
        await retry.press('Enter');
        await review.getByText('本次验收决定已核对。', { exact: true }).waitFor();
        await expect.poll(() => page.evaluate(() => JSON.stringify(window.decisions[0]) === JSON.stringify(window.decisions[1]))).toBe(true);
        await page.evaluate(() => window.releaseDecision());
        expect(await page.evaluate(() => window.decisions.length)).toBe(2);
        await page.close();
        continue;
      }
      await page.evaluate(() => { window.readMode = 'offline'; });
      await check.press('Enter');
      await review.getByText(/暂时无法读取本次决定/).waitFor();
      await page.evaluate(() => { window.readMode = 'wrong-binding'; });
      await check.press('Enter');
      await review.getByText(/回执与本次决定的任务或成果绑定不一致/).waitFor();
      expect(await accept.isDisabled()).toBe(true);
      await page.evaluate(() => { window.readMode = 'matched'; });
      await check.press('Enter');
      await review.getByText('本次验收决定已核对。', { exact: true }).waitFor();
      await review.getByText('已记录接受', { exact: true }).waitFor();
      expect(await accept.count()).toBe(0);
      expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
      const receipt = progress.getByRole('button', { name: '查看验收回执', exact: true });
      await review.getByRole('button', { name: '返回任务进展', exact: true }).press('Enter');
      expect(await receipt.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await progress.evaluate(el => el.closest('aside').scrollTop)).toBe(0);
      await receipt.press('Enter');
      expect(await review.evaluate(el => document.activeElement === el)).toBe(true);
      await page.evaluate(() => window.releaseDecision());
      expect(await page.evaluate(() => window.decisions.length)).toBe(1);
      await nav.getByRole('button', { name: '总览', exact: true }).press('Enter');
      await page.getByRole('heading', { name: '业务总览', exact: true }).waitFor();
      await page.close();
    }
  } finally { await browser.close(); }
}, 32_000);
