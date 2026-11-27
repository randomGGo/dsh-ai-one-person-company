import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { beforeAll, afterAll, expect, it } from 'vitest';

let browser;
let script;

beforeAll(async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { TaskWorkspaceBindingPanel } from './TaskWorkspaceBindingPanel.jsx';
      import { TaskRecoveryPanel } from './TaskRecoveryPanel.jsx';
      import { TaskDeliverablesPanel } from './TaskDeliverablesPanel.jsx';
      function Panels() {
        const [bindingVersion, setBindingVersion] = React.useState(0);
        const [handoff, setHandoff] = React.useState(window.handoff);
        const [refreshRevision, setRefreshRevision] = React.useState(0);
        React.useEffect(() => {
          window.setTask = setHandoff;
          window.refreshWorkbench = () => setRefreshRevision(value => value + 1);
        }, []);
        const bindingChanged = () => {
          window.bindingChanges++;
          setBindingVersion(version => version + 1);
        };
        return <>
          <TaskWorkspaceBindingPanel adapter={window.adapter} handoffId="synthetic-task" onBindingChanged={bindingChanged} />
          <TaskRecoveryPanel adapter={window.adapter} handoff={handoff} refreshRevision={refreshRevision} />
          <TaskDeliverablesPanel key={bindingVersion} handoff={window.handoff} onInspectArtifacts={window.adapter.inspectTaskDeliverables} />
        </>;
      }
      createRoot(document.getElementById('root')).render(<Panels />);
    ` },
    bundle: true, platform: 'browser', write: false,
  });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'],
  });
});

afterAll(async () => { await browser?.close(); });

async function fixture() {
  const page = await browser.newPage({ viewport: { width: 880, height: 540 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(2500);
  await page.route('**/*', route => route.abort());
  await page.clock.install();
  await page.setContent('<!doctype html><html lang="zh"><div class="workbench command-workbench"><div class="wb-ui-surface" id="root"></div></div>');
  for (const file of ['workbench.css', 'interface.css']) {
    await page.addStyleTag({ content: readFileSync(new URL('../src/client/' + file, import.meta.url), 'utf8') });
  }
  await page.evaluate(() => {
    window.bindingChanges = 0;
    window.requests = { load: [], check: [], inspect: [], session: [], artifacts: [] };
    const deferRead = name => (...args) => new Promise(resolve => window.requests[name].push({ args, resolve }));
    window.handoff = { id: 'synthetic-task', execution: { status: 'failed', sessionId: 'synthetic-session' } };
    window.adapter = {
      getTaskWorkspaceBinding: deferRead('load'),
      previewTaskWorkspaceBinding: deferRead('check'),
      inspectTaskWorkspaceBinding: deferRead('inspect'),
      inspectTaskRecoverySession: deferRead('session'),
      inspectTaskDeliverables: deferRead('artifacts'),
      bindTaskWorkspace: () => { throw new Error('Fixture does not write bindings'); },
    };
    window.binding = {
      handoffId: 'synthetic-task', workspaceRoot: 'C:/synthetic/current', branch: 'synthetic',
      baseCommit: 'a'.repeat(40), currentCommit: 'b'.repeat(40), declaredScope: ['src'], revision: 1,
    };
  });
  await page.addScriptTag({ content: script });
  return page;
}

async function waitForRequest(page, name, count) {
  await expect.poll(() => page.evaluate(key => window.requests[key].length, name)).toBe(count);
}

it('recovers stalled binding reads and checks without losing the draft or accepting late results', async () => {
  const page = await fixture();
  try {
    const panel = page.locator('.task-workspace-binding');
    const summary = panel.getByText('代码工作区与修改范围', { exact: true });
    await summary.press('Enter');
    await waitForRequest(page, 'load', 1);
    await panel.getByRole('status').getByText('正在读取已保存的工作区登记…', { exact: true }).waitFor();
    expect(await panel.getByRole('textbox').count()).toBe(0);
    expect(await panel.getByText('此任务尚未关联代码工作区。', { exact: true }).count()).toBe(0);
    await page.clock.fastForward(15_100);
    await panel.getByRole('alert').getByText(/读取已保存绑定超时/).waitFor();
    const retry = panel.getByRole('button', { name: '重试读取工作区登记' });
    await page.keyboard.press('Tab');
    expect(await retry.evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press('Enter');
    await waitForRequest(page, 'load', 2);
    await page.keyboard.press('Space');
    await waitForRequest(page, 'load', 2);
    await page.evaluate(() => window.requests.load[1].resolve(window.binding));
    const root = panel.getByRole('textbox', { name: '已有代码目录' });
    const scope = panel.getByRole('textbox', { name: /计划修改的文件或目录/ });
    await expect.poll(() => root.inputValue()).toBe('C:/synthetic/current');
    expect(await summary.evaluate(el => document.activeElement === el)).toBe(true);
    await page.setViewportSize({ width: 1366, height: 760 });
    const directoryWidth = await root.evaluate(el => el.getBoundingClientRect().width);
    const scopeWidth = await scope.evaluate(el => el.getBoundingClientRect().width);
    expect(Math.abs(directoryWidth - scopeWidth)).toBeLessThanOrEqual(1);
    expect(scopeWidth).toBeLessThan(await panel.evaluate(el => el.getBoundingClientRect().width));
    await page.setViewportSize({ width: 880, height: 540 });
    await page.locator('#root').evaluate(el => { el.style.inlineSize = '360px'; });
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await scope.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(
      await panel.evaluate(el => el.getBoundingClientRect().right));
    await page.evaluate(() => window.requests.load[0].resolve({ ...window.binding, workspaceRoot: 'C:/synthetic/old' }));
    const inspect = panel.getByRole('button', { name: '核对当前工作区' });
    await inspect.press('Enter');
    await waitForRequest(page, 'inspect', 1);
    await page.clock.fastForward(15_100);
    await panel.getByRole('alert').getByText(/核对当前工作区超时/).waitFor();
    await inspect.press('Enter');
    await waitForRequest(page, 'inspect', 2);
    await page.evaluate(() => window.requests.inspect[1].resolve({ status: 'verified', binding: window.binding }));
    await panel.getByText('目录与提交身份已核验', { exact: true }).waitFor();
    await page.evaluate(() => window.requests.inspect[0].resolve({ status: 'changed', binding: window.binding }));
    await root.fill('C:/synthetic/replacement');
    await scope.fill('src/ui\r\ntests/ui');
    const check = panel.getByRole('button', { name: '检查目录与范围' });
    await scope.press('Tab');
    expect(await check.evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    await waitForRequest(page, 'check', 1);
    await page.clock.fastForward(15_100);
    await panel.getByRole('alert').getByText(/检查目录与范围超时/).waitFor();
    expect(await root.inputValue()).toBe('C:/synthetic/replacement');
    expect(await scope.inputValue()).toBe('src/ui\ntests/ui');
    expect(await panel.getByRole('button', { name: '确认关联此任务' }).count()).toBe(0);
    await check.press('Enter');
    await waitForRequest(page, 'check', 2);
    await page.evaluate(() => window.requests.check[1].resolve({ status: 'ready', input: {
      ...window.binding, ...window.requests.check[1].args[0],
    } }));
    await panel.getByText('待确认：', { exact: false }).waitFor();
    await page.evaluate(() => window.requests.check[0].resolve({ status: 'ready', input: {
      ...window.binding, workspaceRoot: 'C:/synthetic/late-candidate',
    } }));
    expect(await panel.getByText('C:/synthetic/late-candidate', { exact: true }).count()).toBe(0);
    expect(await panel.getByText('目录与提交身份已核验', { exact: true }).count()).toBe(1);
    expect(await panel.getByText('C:/synthetic/replacement', { exact: true }).count()).toBe(1);
    const artifacts = page.locator('.task-deliverables');
    await artifacts.getByText('成果、审阅与履历', { exact: true }).press('Enter');
    await artifacts.getByRole('button', { name: '查看变更文件' }).press('Enter');
    await waitForRequest(page, 'artifacts', 1);
    const priorFile = artifacts.getByText('src/old-binding.mjs', { exact: true });
    await page.evaluate(() => window.requests.artifacts[0].resolve({
      status: 'verified', binding: window.binding, artifacts: [{ path: 'src/old-binding.mjs', status: 'candidate' }],
    }));
    await priorFile.waitFor();
    expect(await page.evaluate(() => window.bindingChanges)).toBe(0);
    await panel.getByRole('button', { name: '重新载入已保存绑定' }).press('Enter');
    await waitForRequest(page, 'load', 3);
    await page.evaluate(() => window.requests.load[2].resolve({
      ...window.binding, workspaceRoot: 'C:/synthetic/updated', declaredScope: ['docs'], revision: 2,
    }));
    await panel.getByText('C:/synthetic/updated', { exact: true }).waitFor();
    expect(await root.inputValue()).toBe('C:/synthetic/replacement');
    expect(await scope.inputValue()).toBe('src/ui\ntests/ui');
    expect(await panel.getByRole('button', { name: '确认关联此任务' }).count()).toBe(0);
    expect(await priorFile.count()).toBe(0);
    expect(await page.evaluate(() => window.bindingChanges)).toBe(1);
    await panel.getByRole('button', { name: '核对当前工作区' }).press('Enter');
    await waitForRequest(page, 'inspect', 3);
    await page.evaluate(() => window.requests.inspect[2].resolve({
      status: 'changed', binding: { ...window.binding, workspaceRoot: 'C:/synthetic/updated', declaredScope: ['docs'], revision: 2 },
    }));
    await panel.getByText(/目录、分支或提交已变化/u).waitFor();
    expect(await page.evaluate(() => window.bindingChanges)).toBe(2);
    expect(await page.evaluate(() => window.requests.artifacts.length)).toBe(1);
  } finally {
    await page.close();
  }
});

it('keeps successful recovery evidence visible when another read stalls and allows a bounded retry', async () => {
  const page = await fixture();
  try {
    const panel = page.locator('.task-recovery-panel');
    await panel.getByText('分层恢复范围', { exact: true }).press('Enter');
    await waitForRequest(page, 'load', 1);
    await waitForRequest(page, 'session', 1);
    await page.evaluate(() => window.requests.load[0].resolve(window.binding));
    await panel.getByText(/登记分支 synthetic/).waitFor();
    await page.clock.fastForward(15_100);
    await panel.getByRole('status').getByText(/部分凭证读取超时/).waitFor();
    const refresh = panel.getByRole('button', { name: '刷新恢复凭证并核对当前工作区' });
    expect(await refresh.isEnabled()).toBe(true);
    expect(await panel.getByText(/登记分支 synthetic/).count()).toBe(1);
    await refresh.press('Enter');
    await waitForRequest(page, 'inspect', 1);
    await waitForRequest(page, 'session', 2);
    await page.evaluate(() => {
      window.requests.inspect[0].resolve({ status: 'verified', binding: window.binding });
      window.requests.session[1].resolve(null);
    });
    await expect.poll(() => refresh.isEnabled()).toBe(true);
    expect(await panel.getByText('当前目录、分支与登记版本一致。', { exact: true }).count()).toBe(1);
    expect(await panel.getByText(/部分凭证读取超时/).count()).toBe(0);
  } finally {
    await page.close();
  }
});

it('rereads open recovery evidence after manual workspace refresh without repeating Git inspection', async () => {
  const page = await fixture();
  try {
    const panel = page.locator('.task-recovery-panel');
    await panel.getByText('分层恢复范围', { exact: true }).press('Enter');
    await waitForRequest(page, 'session', 1);
    await waitForRequest(page, 'load', 1);
    await page.evaluate(() => {
      const { id: handoffId, execution: { sessionId, requestId } } = window.handoff;
      window.requests.session[0].resolve({ handoffId, sessionId, requestId, status: 'registered' });
      window.requests.load[0].resolve(window.binding);
    });
    await panel.getByText(/当前 Host 可找到原会话/).waitFor();
    await panel.getByRole('button', { name: '刷新恢复凭证并核对当前工作区' }).press('Enter');
    await waitForRequest(page, 'inspect', 1);
    await waitForRequest(page, 'session', 2);
    await page.evaluate(() => window.refreshWorkbench());
    await waitForRequest(page, 'load', 2);
    await waitForRequest(page, 'session', 3);
    await page.evaluate(() => {
      const { id: handoffId, execution: { sessionId, requestId } } = window.handoff;
      window.requests.session[2].resolve({ handoffId, sessionId, requestId, status: 'not_registered' });
      window.requests.load[1].resolve(window.binding);
      window.requests.session[1].resolve({ handoffId, sessionId, requestId, status: 'registered' });
      window.requests.inspect[0].resolve({ status: 'verified', binding: window.binding });
    });
    await panel.getByText(/原会话当前未在 Host 中登记/).waitFor();
    expect(await panel.getByText(/当前 Host 可找到原会话/).count()).toBe(0);
    expect(await panel.getByText('当前目录、分支与登记版本一致。', { exact: true }).count()).toBe(0);
    expect(await page.evaluate(() => window.requests.inspect.length)).toBe(1);
  } finally {
    await page.close();
  }
});

it('refreshes the open recovery panel when the same request becomes interrupted', async () => {
  const page = await fixture();
  try {
    await page.waitForFunction(() => typeof window.setTask === 'function');
    await page.evaluate(() => {
      window.handoff = { ...window.handoff, execution: { ...window.handoff.execution, status: 'running', requestId: 'request-1' } };
      window.setTask(window.handoff);
      window.adapter.getContextGovernance = (...args) => new Promise(resolve => window.requests.checkpoint.push({ args, resolve }));
      window.requests.checkpoint = [];
    });
    const panel = page.locator('.task-recovery-panel');
    await panel.getByText('分层恢复范围', { exact: true }).press('Enter');
    await waitForRequest(page, 'checkpoint', 1);
    await waitForRequest(page, 'load', 1);
    await waitForRequest(page, 'session', 1);
    await page.evaluate(() => {
      window.requests.session[0].resolve({ handoffId: window.handoff.id, sessionId: 'synthetic-session', requestId: 'request-1', status: 'registered' });
      window.requests.load[0].resolve(window.binding);
      window.requests.checkpoint[0].resolve({ runtimeSessions: [{ sessionId: 'synthetic-session', requestId: 'request-1', stage: 'running' }] });
    });
    await panel.getByText(/当前 Host 可找到原会话/).waitFor();
    await panel.getByRole('button', { name: '刷新恢复凭证并核对当前工作区' }).press('Enter');
    await waitForRequest(page, 'inspect', 1);
    await waitForRequest(page, 'session', 2);
    await waitForRequest(page, 'checkpoint', 2);
    await page.evaluate(() => window.setTask({ ...window.handoff, execution: { ...window.handoff.execution, status: 'interrupted' } }));
    await panel.getByText(/当前记录：已中断/).waitFor();
    expect(await panel.getByText(/当前 Host 可找到原会话/).count()).toBe(0);
    await waitForRequest(page, 'checkpoint', 3);
    await waitForRequest(page, 'load', 2);
    await waitForRequest(page, 'session', 3);
    await page.evaluate(() => {
      window.requests.checkpoint[2].resolve({ runtimeSessions: [{ sessionId: 'synthetic-session', requestId: 'request-1', stage: 'terminal' }] });
      window.requests.session[2].resolve({ handoffId: window.handoff.id, sessionId: 'synthetic-session', requestId: 'request-1', status: 'not_registered' });
      window.requests.checkpoint[1].resolve({ runtimeSessions: [{ sessionId: 'synthetic-session', requestId: 'request-1', stage: 'running' }] });
      window.requests.session[1].resolve({ handoffId: window.handoff.id, sessionId: 'synthetic-session', requestId: 'request-1', status: 'registered' });
      window.requests.inspect[0].resolve({ status: 'verified', binding: window.binding });
    });
    await panel.getByText(/原会话当前未在 Host 中登记/).waitFor();
    await panel.getByText(/session · 检查点阶段 terminal/).waitFor();
    expect(await panel.getByText(/检查点阶段 running/).count()).toBe(0);
    expect(await panel.getByText(/当前目录、分支与登记版本一致/).count()).toBe(0);
    expect(await page.evaluate(() => window.requests.inspect.length)).toBe(1);
  } finally {
    await page.close();
  }
});
