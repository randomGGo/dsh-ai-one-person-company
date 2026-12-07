import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('groups ordinary Native authorization, session settings, and explicit launch in one preparation area', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { OrdinaryExecutionPreparationPanel } from './NativeSessionPanels.jsx';
        const handoff = { id: 'fixture-preparation', agentId: 'fixture-agent', snapshot: {}, execution: { status: 'pending' } };
        const authorization = { handoffId: handoff.id, authorizationId: 'fixture-grant', status: 'active',
          provider: 'fixture-provider', model: 'fixture-model', modelRequests: 1, maxModelRequests: 4, expiresAt: Date.now() + 60000 };
        const adapter = {
          getNativeTextAuthorization: async () => authorization,
          getManagedSessionReuseChoice: async () => ({ mode: 'unselected', nativeSessionSettingsOptions: {
            workspaces: [{ id: 'fixture-workspace', label: '合成工作区' }], permissionPresets: [{ value: 'workspace-write' }],
          } }),
          listManagedSessionReuseCandidates: async () => [], previewManagedSessionReuse: async () => ({}),
          issueManagedSessionHistoryGrant: async () => ({}), chooseManagedSessionForHandoff: async () => ({}),
          revokeManagedSessionHistoryGrant: async () => ({}),
        };
        createRoot(document.getElementById('root')).render(<OrdinaryExecutionPreparationPanel adapter={adapter} handoff={handoff}
          authorization={authorization} formatDate={() => '合成有效期'} startAction={<button type="button">明确启动合成任务</button>} />);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    const preparation = page.getByRole('region', { name: '普通任务执行准备' });
    await preparation.getByRole('heading', { name: '执行准备', exact: true }).waitFor();
    await preparation.getByText('受控 DSH 文本执行授权：已授权', { exact: true }).click();
    await preparation.getByText(/fixture-provider\/fixture-model/).waitFor();
    await preparation.getByText(/模型请求额度.*已用 1\/4.*当前可用 3 次/).waitFor();
    await preparation.getByRole('combobox', { name: /^工作区/ }).waitFor();
    await preparation.getByLabel('权限预设').waitFor();
    await preparation.getByRole('button', { name: '明确启动合成任务', exact: true }).waitFor();
  } finally {
    await browser.close();
  }
}, 15_000);

it('reads delegation budget again after a parent session change and ignores the previous read', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { TaskDelegationBudgetPanel } from './Workbench.jsx';
        const root = createRoot(document.getElementById('root'));
        const active = { grantId: 'budget', status: 'active', usedDelegations: 3, maxDelegations: 4, expiresAt: Date.now() + 60000,
          receiptCounts: { inProgress: 1, finished: 1, unconfirmed: 1 } };
        let reads = 0;
        const adapter = {
          getTaskDelegationBudgetOverview() {
            reads++;
            if (reads === 2) return new Promise(resolve => { window.finishOldRead = () => resolve({ current: active, previous: [] }); });
            if (reads === 3) return Promise.resolve({ current: { ...active, status: 'stale' }, previous: [] });
            const previous = [{ ...active, usedDelegations: 2, createdAt: Date.now() - 120_000, revokedAt: Date.now() - 60_000,
              receiptCounts: { inProgress: 0, finished: 1, unconfirmed: 1 } }];
            return Promise.resolve(reads === 1 ? { current: active, previous: [] } : { current: null, previous });
          },
        };
        window.showBinding = (sessionId, model = 'original') => root.render(<TaskDelegationBudgetPanel adapter={adapter}
          handoff={{ id: 'fixture-delegation', agentId: 'fixture-agent', execution: {
            status: 'running', sessionId, requestId: 'request-' + sessionId,
            modelSelection: { source: 'agent', selection: { provider: 'fixture', model } },
          } }} />);
        window.showBinding('first');
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3500);
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByText('本任务临时子代理额度：已授权', { exact: true }).click();
    await page.getByText('处理中 1 · 已结束 1 · 结果待核对 1', { exact: true }).waitFor();
    await page.evaluate(() => window.showBinding('second'));
    await page.waitForFunction(() => typeof window.finishOldRead === 'function', undefined, { timeout: 2500 });
    await page.getByText('本任务临时子代理额度：正在核对', { exact: true }).waitFor();
    expect(await page.getByRole('button', { name: '授权此任务' }).isDisabled()).toBe(true);
    await page.evaluate(() => window.showBinding('third', 'changed'));
    const stale = page.getByText('本任务临时子代理额度：绑定已变化', { exact: true });
    await stale.waitFor();
    await page.evaluate(async () => { window.finishOldRead(); await new Promise(requestAnimationFrame); });
    expect(await stale.isVisible()).toBe(true);
    await page.evaluate(() => window.showBinding('after-revocation', 'changed'));
    await page.getByText('本任务临时子代理额度：未授权', { exact: true }).waitFor();
    await page.getByText('历史额度（1）', { exact: true }).click();
    await page.getByText('处理中 0 · 已结束 1 · 结果待核对 1', { exact: true }).waitFor();
    expect(await page.getByText(/撤回或替换.*已占用 2\/4/).isVisible()).toBe(true);
    expect(await page.getByRole('button', { name: '撤回', exact: true }).count()).toBe(0);
    expect(await page.getByRole('button', { name: '重新读取额度' }).isVisible()).toBe(true);
  } finally { await browser.close(); }
});

it('invalidates the history preview and ignores delayed session choices when Native authorization changes', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ManagedSessionChoicePanel } from './NativeSessionPanels.jsx';

        const handoff = { id: 'fixture-task', snapshot: {}, execution: { status: 'pending' } };
        const fixture = { reads: [], modes: [], candidates: [], grants: 0, revoked: [] };
        window.fixture = fixture;
        let currentAuthorization = 'grant-a';
        const adapter = {
          async listManagedSessionReuseCandidates() {
            fixture.candidates.push(currentAuthorization);
            return [{ sessionId: 'fixture-session', sourceCardTitle: '合成任务', lineage: [] }];
          },
          getManagedSessionReuseChoice() {
            fixture.reads.push(currentAuthorization);
            if (currentAuthorization === 'grant-b') {
              return new Promise(resolve => { window.releaseStaleChoice = () => resolve({ mode: 'reuse' }); });
            }
            if (currentAuthorization === 'grant-executor') return Promise.resolve({ mode: 'unselected', manualFileSession: { role: 'executor' } });
            if (currentAuthorization === 'grant-reviewer') return Promise.resolve({ mode: 'unselected', manualFileSession: { role: 'reviewer' } });
            if (currentAuthorization === 'grant-completed-history') return Promise.resolve({
              mode: 'reuse', selection: { sourceSessionId: '合成历史会话', status: 'consumed' },
              historyGrant: { grantId: 'fixture-history-grant', status: 'active', revokedAt: fixture.revoked.length ? Date.now() : null },
            });
            if (currentAuthorization === 'grant-reserved') return Promise.resolve({
              mode: 'reuse', selection: { sourceSessionId: 'fixture-session', status: 'reserved' },
              nativeSessionSettingsOptions: { workspaces: [{ id: 'fixture-workspace', label: '合成工作区' }], permissionPresets: [{ value: 'read-only' }] },
            });
            return Promise.resolve({ mode: 'new' });
          },
          async previewManagedSessionReuse({ handoffId, sessionId }) {
            return { targetHandoffId: handoffId, sourceSessionId: sessionId, targetNativeAuthorizationId: currentAuthorization,
              targetNativeExpiresAt: Date.now() + 3_600_000, targetProjectName: '合成项目', targetRoute: { provider: 'fixture', model: 'fixture' },
              historyBoundary: { lastSeq: 1, eventCount: 2 }, lineage: [], previewDigest: 'preview:' + currentAuthorization };
          },
          async issueManagedSessionHistoryGrant() { fixture.grants += 1; },
          async chooseManagedSessionForHandoff() {},
          async revokeManagedSessionHistoryGrant({ grantId }) { fixture.revoked.push(grantId); },
        };
        function Fixture() {
          const [authorizationId, setAuthorizationId] = useState(currentAuthorization);
          window.renewAuthorization = (id) => { currentAuthorization = id; setAuthorizationId(id); };
          return <ManagedSessionChoicePanel adapter={adapter}
            handoff={authorizationId.startsWith('grant-completed') ? { ...handoff, execution: { status: 'completed' } } : handoff}
            authorization={{ authorizationId, status: 'active' }} formatDate={() => '合成有效期'}
            onChoiceUpdated={(taskId, mode) => fixture.modes.push({ taskId, mode })} />;
        }
        createRoot(document.getElementById('root')).render(<Fixture />);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    const session = page.getByLabel('可复用 Session');
    const preview = page.getByRole('button', { name: '预览完整历史范围' });
    const issue = page.getByRole('button', { name: '签发历史共享授权（不启动）' });
    await session.selectOption('fixture-session');
    await preview.click();
    await issue.waitFor();

    await page.evaluate(() => window.renewAuthorization('grant-b'));
    await page.waitForFunction(() => typeof window.releaseStaleChoice === 'function');
    expect(await issue.count()).toBe(0);

    await page.evaluate(() => window.renewAuthorization('grant-c'));
    await page.waitForFunction(() => window.fixture.reads.includes('grant-c') && window.fixture.modes.length === 2);
    await page.evaluate(async () => {
      window.releaseStaleChoice();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    expect(await page.evaluate(() => window.fixture.modes)).toEqual([
      { taskId: 'fixture-task', mode: 'new' },
      { taskId: 'fixture-task', mode: 'new' },
    ]);
    expect(await issue.count()).toBe(0);
    await session.selectOption('fixture-session');
    await preview.click();
    await issue.waitFor();
    expect(await page.evaluate(() => window.fixture.grants)).toBe(0);

    await page.evaluate(() => window.renewAuthorization('grant-executor'));
    await page.getByText('此分步有必交文件。请先取得文件工具授权，再在目标工作区新建 Session，并选择「工作区内修改」。', { exact: true }).waitFor();
    expect(await session.count()).toBe(0);
    expect(await preview.count()).toBe(0);
    await page.evaluate(() => window.renewAuthorization('grant-reviewer'));
    await page.getByText('独立复核须在原执行任务的同一工作区新建 Session，并选择「仅可查看」。', { exact: true }).waitFor();
    expect(await session.count()).toBe(0);
    expect(await preview.count()).toBe(0);
    expect(await page.evaluate(() => window.fixture.candidates)).toEqual(['grant-a', 'grant-c']);
    await page.evaluate(() => window.renewAuthorization('grant-reserved'));
    await page.getByText('复用会话会向模型共享授权截止位置之前的完整历史。本任务仍需单独授权。', { exact: true }).waitFor();
    const settings = page.getByRole('group', { name: '新建会话', exact: true });
    const switchSession = settings.getByRole('button', { name: '改用新会话', exact: true });
    expect(await switchSession.isDisabled()).toBe(true);
    expect(await page.getByRole('button', { name: '确认新建会话', exact: true }).count()).toBe(0);
    await settings.getByRole('combobox', { name: '工作区' }).selectOption('fixture-workspace');
    expect(await switchSession.isDisabled()).toBe(true);
    await settings.getByLabel('权限预设').selectOption('read-only');
    expect(await switchSession.isEnabled()).toBe(true);
    await page.evaluate(() => window.renewAuthorization('grant-completed'));
    await page.waitForFunction(() => window.fixture.reads.includes('grant-completed'));
    expect(await page.getByRole('heading', { name: '会话与权限', exact: true }).count()).toBe(0);
    expect(await page.getByText('受管会话记录', { exact: true }).count()).toBe(0);
    await page.evaluate(() => window.renewAuthorization('grant-completed-history'));
    const sessionRecord = page.getByText('受管会话记录', { exact: true });
    await sessionRecord.waitFor();
    const selected = page.getByText(/选择的会话：合成历史会话/);
    expect(await selected.isVisible()).toBe(false);
    await sessionRecord.press('Enter');
    await selected.waitFor();
    await page.getByRole('button', { name: '撤回历史共享授权', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.fixture.revoked)).toEqual(['fixture-history-grant']);
  } finally {
    await browser.close();
  }
}, 15_000);

it('distinguishes authorization and preview timeouts from an empty grant, then retries in place', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { NativeTextAuthorizationPanel } from './NativeSessionPanels.jsx';
        const handoff = { id: 'fixture-authorization', snapshot: {}, execution: { status: 'pending' } };
        window.grantReads = 0;
        window.previewReads = 0;
        window.authorizationWrites = 0;
        window.issuedAuthorizations = [];
        window.authorizationUpdates = [];
        const activeGrant = { handoffId: handoff.id, authorizationId: 'fixture-grant', status: 'active',
          expiresAt: Date.now() + 180_000, provider: 'fixture', model: 'current' };
        let returnedGrant;
        const adapter = {
          getNativeTextAuthorization() {
            ++window.grantReads;
            if (window.revocationMode) return Promise.resolve(returnedGrant);
            if (window.grantReads === 1) return new Promise(resolve => {
              window.releaseOldGrant = () => resolve({ status: 'active', authorizationId: 'stale', provider: 'fixture', model: 'stale' });
            });
            if (window.grantReads === 2) return Promise.reject(new Error('read unavailable'));
            return Promise.resolve(null);
          },
          getNativeTextAuthorizationPreview() {
            if (++window.previewReads === 1) return new Promise(resolve => {
              window.releaseOldPreview = () => resolve({ provider: 'fixture', model: 'stale' });
            });
            if (window.failAutomaticPreview) {
              window.failAutomaticPreview = false;
              return Promise.reject(new Error('preview unavailable'));
            }
            return Promise.resolve({ provider: 'fixture', model: 'current', snapshotDigest: 'fixture-revised',
              previewDigestWithoutArchive: 'text-only', previewDigestWithArchive: 'archive-only',
              previewDigestWithoutArchiveWithDshFileTools: 'file-only', previewDigestWithArchiveWithDshFileTools: 'files-and-archive',
              dshFileToolsAvailable: true, archiveExcerptsAvailable: true,
              archiveDocumentPreview: { documents: [{ relativePath: 'fixture/allowed.md' }] } });
          },
          async issueNativeTextAuthorization(input) {
            ++window.authorizationWrites;
            window.issuedAuthorizations.push(input);
            returnedGrant = { ...activeGrant, expiresAt: input.expiresAt, maxModelRequests: input.maxModelRequests,
              allowArchiveExcerpts: input.allowArchiveExcerpts, allowDshFileTools: input.allowDshFileTools };
            return returnedGrant;
          },
          async revokeNativeTextAuthorization() {
            ++window.authorizationWrites;
            returnedGrant = { ...activeGrant, status: 'revoked' };
            if (window.revocationMode === 'lost') throw new Error('reply lost after revoke');
            return { revoked: true, authorization: returnedGrant };
          },
        };
        const root = createRoot(document.getElementById('root'));
        function mount(mode, status = 'active', expiresAt = activeGrant.expiresAt, followup = false) {
          window.revocationMode = mode;
          returnedGrant = mode ? { ...activeGrant, status, expiresAt } : undefined;
          const continuation = mode === 'workflow-recovery';
          const currentHandoff = continuation ? { ...handoff, execution: { status: 'interrupted' } } : followup ? { ...handoff,
            snapshot: { purpose: 'query', queryThread: { threadId: 'synthetic-thread', turnNumber: 2 } } } : handoff;
          root.render(<NativeTextAuthorizationPanel key={mode ?? 'reads'} adapter={adapter} handoff={currentHandoff}
            continuation={continuation} autoPreview={continuation}
            onIssuedAndAnswer={followup ? () => { ++window.authorizationWrites; } : null}
            onContinueToSession={() => {}}
            formatDate={value => new Date(value).toLocaleString()}
            onUpdated={value => window.authorizationUpdates.push(value?.status)} />);
        }
        window.mountRevocation = mount;
        mount(null);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.clock.install();
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    const summary = page.locator('.native-text-authorization-panel > summary');
    await summary.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在读取授权状态…' }).waitFor();
    expect(await summary.textContent()).not.toContain('未授权');
    const preview = page.getByRole('button', { name: '查看本次授权范围', exact: true });
    expect(await preview.isDisabled()).toBe(true);
    await page.clock.fastForward(15_100);
    await page.getByRole('alert').filter({ hasText: '读取授权状态超过 15 秒，请重试。' }).waitFor();
    const retry = page.getByRole('button', { name: '重试读取授权状态' });
    await retry.press('Enter');
    await page.getByRole('alert').filter({ hasText: '暂时无法读取授权状态，请重试。' }).waitFor();
    await retry.press('Enter');
    await summary.filter({ hasText: '未授权' }).waitFor();
    expect(await summary.evaluate(el => document.activeElement === el)).toBe(true);
    await page.evaluate(() => window.releaseOldGrant());
    await preview.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在读取本次授权范围…' }).waitFor();
    await preview.press('Enter');
    expect(await page.evaluate(() => window.previewReads)).toBe(1);
    await page.clock.fastForward(15_100);
    await page.getByRole('alert').filter({ hasText: '读取本次授权范围超过 15 秒，请重试。' }).waitFor();
    const retryPreview = page.getByRole('button', { name: '重试读取本次授权范围' });
    expect(await retryPreview.evaluate(el => document.activeElement === el)).toBe(true);
    await retryPreview.press('Enter');
    await page.getByText('fixture/current', { exact: true }).waitFor();
    await page.evaluate(() => window.releaseOldPreview());
    await page.clock.runFor(50);
    expect(await summary.textContent()).toContain('未授权');
    expect(await page.getByText('fixture/stale', { exact: true }).count()).toBe(0);
    expect(await page.evaluate(() => [window.grantReads, window.previewReads, window.authorizationWrites])).toEqual([3, 2, 0]);
    await page.evaluate(() => window.mountRevocation('confirmed'));
    await page.clock.runFor(100);
    await summary.filter({ hasText: '已授权' }).waitFor();
    await summary.press('Enter');
    await page.getByRole('button', { name: '撤回授权' }).press('Enter');
    await summary.filter({ hasText: '已撤回' }).waitFor();
    expect(await page.evaluate(() => [window.grantReads, window.authorizationWrites, window.authorizationUpdates]))
      .toEqual([4, 1, ['revoked']]);
    await page.evaluate(() => window.mountRevocation('lost'));
    await page.clock.runFor(100);
    await summary.filter({ hasText: '已授权' }).waitFor();
    await summary.press('Enter');
    await page.getByRole('button', { name: '撤回授权' }).press('Enter');
    await summary.filter({ hasText: '状态待核对' }).waitFor();
    expect(await page.getByRole('button', { name: '撤回授权' }).count()).toBe(0);
    await retry.press('Enter');
    await summary.filter({ hasText: '已撤回' }).waitFor();
    expect(await page.evaluate(() => [window.grantReads, window.authorizationWrites, window.authorizationUpdates]))
      .toEqual([6, 2, ['revoked', 'revoked']]);
    const revoke = page.getByRole('button', { name: '撤回授权', exact: true });
    for (const [status, label, canRevoke] of [
      ['exhausted', '请求次数已用完', true],
      ['expired', '已过期', false],
      ['revoked', '已撤回', false],
    ]) {
      await page.evaluate(value => window.mountRevocation(value, value), status);
      await summary.filter({ hasText: label }).waitFor();
      await summary.press('Enter');
      expect(await revoke.count()).toBe(Number(canRevoke));
    }
    await page.evaluate(() => window.mountRevocation('expired-in-transit', 'active', 1, true));
    await summary.filter({ hasText: '已过期' }).waitFor();
    await summary.press('Enter');
    expect(await revoke.count()).toBe(0);
    const renew = page.getByRole('button', { name: '查看本次授权范围', exact: true });
    expect(await renew.isEnabled()).toBe(true);
    expect(await page.getByRole('button', { name: '使用此授权回答', exact: true }).count()).toBe(0);
    await page.evaluate(() => window.mountRevocation('expires-after-read', 'active', Date.now() + 1000, true));
    await summary.filter({ hasText: '已授权' }).waitFor();
    await summary.press('Enter');
    const answer = page.getByRole('button', { name: '使用此授权回答', exact: true });
    await answer.waitFor();
    await page.clock.fastForward(1500);
    await answer.press('Enter');
    await page.getByRole('alert').filter({ hasText: '当前授权已失效' }).waitFor();
    expect(await renew.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.authorizationWrites)).toBe(2);

    await page.evaluate(() => window.mountRevocation('extra-permissions', 'revoked'));
    await summary.filter({ hasText: '已撤回' }).waitFor();
    await summary.press('Enter');
    const continueToSession = page.getByRole('button', { name: '继续核对会话与权限', exact: true });
    expect(await continueToSession.count()).toBe(0);
    await preview.press('Enter');
    const limits = page.locator('.native-authorization-limits');
    const maxRequests = limits.getByLabel('模型请求次数上限');
    const validHours = limits.getByLabel('有效期（小时）');
    expect(await maxRequests.inputValue()).toBe('1');
    expect(await validHours.inputValue()).toBe('1');
    await page.getByText('项目文件 · 未选。档案片段 · 未选。', { exact: true }).waitFor();
    const extraPermissions = page.getByText('文件与档案权限', { exact: true });
    const filePermission = page.getByRole('checkbox', { name: /^允许本任务在随后/u });
    const archivePermission = page.getByRole('checkbox', { name: /^允许读取此任务已关联/u });
    expect(await filePermission.isVisible()).toBe(false);
    await extraPermissions.press('Enter');
    await filePermission.check();
    await archivePermission.check();
    await page.getByText('fixture/allowed.md', { exact: true }).waitFor();
    await extraPermissions.press('Enter');
    await page.getByText('项目文件 · 已选工作区内读写文本。档案片段 · 已选读取关联片段。', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.issuedAuthorizations)).toEqual([]);
    await maxRequests.fill('3');
    await validHours.fill('2');
    await page.getByRole('button', { name: '明确授权此任务', exact: true }).press('Enter');
    await summary.filter({ hasText: '已授权' }).waitFor();
    await continueToSession.and(page.locator(':focus')).waitFor();
    const issued = await page.evaluate(() => window.issuedAuthorizations);
    expect(issued).toEqual([expect.objectContaining({ handoffId: 'fixture-authorization',
      expectedPreviewDigest: 'files-and-archive', maxModelRequests: 3, allowArchiveExcerpts: true, allowDshFileTools: true })]);
    const issuedDuration = issued[0].expiresAt - await page.evaluate(() => Date.now());
    expect(issuedDuration).toBeGreaterThan(7_190_000);
    expect(issuedDuration).toBeLessThanOrEqual(7_200_000);

    const counters = () => page.evaluate(() => [window.previewReads, window.authorizationWrites]);
    const [priorReads, priorWrites] = await counters();
    await page.evaluate(() => {
      window.failAutomaticPreview = true;
      window.mountRevocation('workflow-recovery');
    });
    await page.getByText('本次续作授权：已授权', { exact: true }).waitFor();
    expect(await counters()).toEqual([priorReads, priorWrites]);
    await revoke.click();
    await page.getByRole('alert').filter({ hasText: '读取续作授权范围失败' }).waitFor();
    expect(await counters()).toEqual([priorReads + 1, priorWrites + 1]);
    expect(await page.getByRole('button', { name: '保存续作授权' }).count()).toBe(0);
    await page.getByRole('button', { name: '重试读取续作授权范围' }).click();
    await page.getByRole('button', { name: '保存续作授权' }).waitFor();
    expect(await counters()).toEqual([priorReads + 2, priorWrites + 1]);
  } finally {
    await browser.close();
  }
}, 20_000);

it('keeps the workbench start button disabled until the current authorization choice is read back', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { Workbench } from './Workbench.jsx';

        const agent = { id: 'fixture-agent', name: '合成执行者', status: 'enabled', projectName: '合成项目' };
        const card = { id: 'fixture-card', title: '合成卡片', projectName: agent.projectName, responsibleAgentId: agent.id, metrics: [] };
        const task = { id: 'fixture-task', requestId: 'fixture-request', goal: '合成启动绑定任务', cardId: card.id, agentId: agent.id,
          status: 'pending_execution_adapter', createdAt: '2026-11-21T00:00:00.000Z', execution: { status: 'pending' },
          snapshot: { version: 1, card, agent } };
        const directTask = { ...task, id: 'fixture-cancel', requestId: 'fixture-cancel-request', goal: '合成直接取消任务' };
        let authorizationId = 'fixture-first-grant';
        let savedSettings = { workspaceId: 'fixture-workspace', permissionPreset: 'read-only' };
        const previousSettings = savedSettings;
        let readCurrentGrant = false;
        let holdReboundRead = false;
        let loseBindingReply = false;
        let queue = null;
        window.nativeStarts = [];
        window.startReadbacks = [];
        window.nativeCancels = [];
        window.fullWorkspaceReads = 0;
        window.startBehavior = 'reject';
        window.allowStartReadback = true;
        window.savedNativeChoices = [];
        const nativeOptions = {
          workspaces: [
            { id: 'fixture-workspace', title: '合成工作区', label: '合成工作区 · /synthetic/first/workspace' },
            { id: 'fixture-other-workspace', title: '合成工作区', label: '合成工作区 · /synthetic/second/workspace' },
          ],
          permissionPresets: [{ value: 'read-only' }, { value: 'workspace-write' }],
        };
        const currentChoice = (settings = savedSettings) => ({ mode: window.staleNativeSettings ? 'unselected' : 'new',
          nativeSessionSettingsPathMatches: !window.staleNativeSettings, nativeSessionSettingsOptions: nativeOptions,
          executionChoice: { nativeAuthorizationId: authorizationId, nativeSessionSettings: { ...settings, nativeAuthorizationId: authorizationId } } });
        const authorization = () => ({ handoffId: task.id, authorizationId, status: 'active', expiresAt: window.expiredStartGrant ? 1 : Date.now() + 60_000,
          maxModelRequests: 1, modelRequests: 0, provider: 'fixture', model: 'fixture' });
        const adapter = {
          sharedBridge: true,
          async getWorkspace() {
            window.fullWorkspaceReads++;
            if (window.failWorkspaceReads) throw new Error('fixture full workspace unavailable');
            const grant = authorization();
            if (window.hideNativeRoute) { delete grant.provider; delete grant.model; }
            const handoffs = window.useDirectCancelTask ? [{ ...directTask, execution: { status: 'queued_paused',
              queue: { state: 'queued_paused', pauseReason: '模型请求频率超限；需用户明确继续' } } }]
              : window.showBothTasks ? [task, directTask] : [task];
            return { cards: [card], agents: [agent], handoffs, nativeTextAuthorizations: window.noNativeGrant ? [] : [grant],
              nativeTextExecutionReadiness: { ready: !window.environmentWaiting } };
          },
          async listCardLinks() { return { links: [] }; },
          async getNativeTextAuthorization() { return window.noNativeGrant ? null : authorization(); },
          async executeHandoff(handoffId) {
            window.nativeStarts.push(handoffId);
            if (window.startBehavior === 'reject') throw new Error('manual-workflow-file-executor-workspace-required');
            if (window.startBehavior === 'retry-choice') throw new Error('native-retry-new-session-choice-required');
            if (window.startBehavior === 'database-busy') throw new Error('workbench-start-database-busy');
            queue = { state: 'queued' };
            if (window.startBehavior === 'hold') {
              return new Promise(resolve => { window.releaseStart = () => resolve({ ...task, id: 'unrelated-task', execution: { status: 'queued', queue } }); });
            }
            throw new Error('fixture start reply lost after enqueue');
          },
          async cancelQueuedHandoff(handoffId) {
            window.nativeCancels.push(handoffId);
            if (handoffId === directTask.id) return { ...directTask, execution: { status: 'cancelled', queue: { state: 'cancelled' } } };
            if (window.cancelBehavior === 'kept-queued') return { ...task, execution: { status: 'queued', queue } };
            if (window.cancelBehavior === 'hold') {
              queue = { state: 'cancelled' };
              return new Promise(resolve => { window.releaseCancel = () => resolve({ ...task, id: 'unrelated-task', execution: { status: 'cancelled', queue } }); });
            }
            queue = { state: 'cancelled' };
            throw new Error('fixture cancel reply lost after commit');
          },
          async getHandoff(handoffId) {
            window.startReadbacks.push(handoffId);
            if (!window.allowStartReadback) throw new Error('fixture start readback unavailable');
            if (window.allowStartReadback === 'hold') {
              return new Promise(resolve => { window.releaseQueueRead = () => resolve(task); });
            }
            if (window.allowStartReadback === 'wrong-task') return { ...task, id: 'unrelated-task', execution: { status: 'queued', queue } };
            if (window.allowStartReadback === 'pending') return task;
            if (window.allowStartReadback === 'still-queued') return { ...task, execution: { status: 'queued', queue: { state: 'queued' } } };
            return queue ? { ...task, execution: { status: queue.state, queue } } : task;
          },
          async listManagedSessionReuseCandidates() {
            if (authorizationId === 'fixture-new-grant') throw new Error('fixture reuse candidates unavailable');
            return [];
          },
          getManagedSessionReuseChoice(handoffId) {
            if (handoffId !== task.id) return Promise.resolve({ mode: 'unselected' });
            if (window.failNativeChoiceRead) return Promise.reject(new Error('fixture choice read unavailable'));
            if (window.holdStaleNativeRead) return new Promise(resolve => {
              window.releaseStaleNativeRead = () => {
                window.holdStaleNativeRead = false;
                delete window.releaseStaleNativeRead;
                resolve(currentChoice());
              };
            });
            if (authorizationId === 'fixture-new-grant' && !readCurrentGrant) {
              return new Promise(resolve => {
                window.releaseCurrentChoice = () => { readCurrentGrant = true; resolve(currentChoice()); };
              });
            }
            if (holdReboundRead) return new Promise(resolve => {
              window.releaseReboundChoice = (previous = false) => {
                delete window.releaseReboundChoice;
                holdReboundRead = false;
                resolve(currentChoice(previous ? previousSettings : savedSettings));
              };
            });
            if (window.readPreviousBinding) {
              window.readPreviousBinding = false;
              window.previousBindingRead = true;
              return Promise.resolve(currentChoice(previousSettings));
            }
            return Promise.resolve(currentChoice());
          },
          async previewManagedSessionReuse() {},
          async issueManagedSessionHistoryGrant() {},
          async chooseManagedSessionForHandoff({ handoffId, mode, workspaceId, permissionPreset }) {
            window.savedNativeChoices.push({ handoffId, mode, workspaceId, permissionPreset });
            if (window.holdNextBindingWrite) await new Promise(resolve => {
              window.finishBindingWrite = () => { window.holdNextBindingWrite = false; resolve(); };
            });
            savedSettings = { workspaceId, permissionPreset };
            holdReboundRead = true;
            if (loseBindingReply) throw new Error('fixture binding reply lost after commit');
          },
          async revokeManagedSessionHistoryGrant() {},
        };
        window.renewKickoffAuthorization = () => { authorizationId = 'fixture-new-grant'; };
        window.loseNextBindingReply = () => { loseBindingReply = true; };
        createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
    const results = page.getByRole('region', { name: '任务筛选结果' });
    await results.getByRole('button', { name: '查看任务：合成启动绑定任务', exact: true }).click();
    const progress = page.getByRole('region', { name: '当前任务进展' });
    const authSummary = page.locator('.native-text-authorization-panel > summary');
    const start = page.getByRole('button', { name: '启动受控 DSH 任务' });
    const refresh = page.getByRole('button', { name: '刷新工作台' });
    await page.evaluate(() => { window.noNativeGrant = true; });
    await refresh.click();
    const openAuthorization = progress.getByRole('button', { name: '查看执行授权' });
    const continueToSession = page.getByRole('button', { name: '继续核对会话与权限', exact: true });
    await progress.getByText('待执行授权', { exact: true }).waitFor();
    await openAuthorization.press('Enter', { timeout: 1500 });
    await authSummary.filter({ hasText: '未授权' }).waitFor();
    expect(await authSummary.evaluate(el => el.parentElement.open && document.activeElement === el)).toBe(true);
    expect(await continueToSession.count()).toBe(0);
    await page.getByText('暂不可启动：', { exact: true }).waitFor();
    const sessionSettings = page.getByText('会话设置', { exact: true });
    const sessionHint = page.getByText('要选择新建或复用会话，请先完成执行授权。', { exact: true });
    await sessionSettings.waitFor();
    expect(await sessionHint.isVisible()).toBe(false);
    await sessionSettings.press('Enter');
    await sessionHint.waitFor();
    await sessionSettings.press('Enter');
    expect(await page.evaluate(() => [window.nativeStarts, window.savedNativeChoices])).toEqual([[], []]);
    await page.evaluate(() => { window.failNativeChoiceRead = true; });
    await refresh.click();
    await page.getByText('暂时无法读取会话选择状态。', { exact: true }).waitFor();
    await page.evaluate(() => { window.failNativeChoiceRead = false; });
    expect(await start.count()).toBe(0);
    expect(await progress.getByText('查看启动条件和授权', { exact: true }).count()).toBe(0);
    await page.getByRole('button', { name: '从授权回到任务概况' }).press('Enter');
    await openAuthorization.and(page.locator(':focus')).waitFor();
    await page.evaluate(() => { window.noNativeGrant = false; });
    await refresh.click();
    const openSessionChoice = progress.getByRole('button', { name: '核对会话与权限', exact: true });
    await continueToSession.press('Enter', { timeout: 1500 });
    const sessionHeading = page.getByRole('heading', { name: '会话与权限', exact: true });
    await sessionHeading.and(page.locator(':focus')).waitFor();
    const sessionPanel = page.getByRole('region', { name: '受管会话选择', exact: true });
    expect(await sessionPanel.getByRole('button', { name: '启动受控 DSH 任务', exact: true }).count()).toBe(1);
    expect(await start.count()).toBe(1);
    await page.getByRole('button', { name: '从会话与权限回到任务概况' }).press('Enter');
    await openSessionChoice.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => [window.nativeStarts, window.savedNativeChoices])).toEqual([[], []]);
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => !button.disabled && button.textContent === '启动受控 DSH 任务'));
    await progress.getByText('待你启动', { exact: true }).waitFor();
    expect(await sessionPanel.getByLabel('可复用 Session', { exact: true }).count()).toBe(0);
    expect(await sessionPanel.getByText('当前没有可复用会话', { exact: false }).count()).toBe(0);
    await page.evaluate(() => { window.environmentWaiting = true; });
    await refresh.click();
    await progress.getByText('等待执行环境', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.nativeStarts)).toEqual([]);
    await page.evaluate(() => { window.environmentWaiting = false; });
    await refresh.click();
    await progress.getByText('待你启动', { exact: true }).waitFor();
    await page.evaluate(() => { window.hideNativeRoute = true; });
    await refresh.click();
    await progress.getByText('待核对模型', { exact: true }).waitFor();
    await progress.getByRole('button', { name: '查看执行授权', exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    await page.evaluate(() => { window.hideNativeRoute = false; });
    await refresh.click();
    await progress.getByText('待你启动', { exact: true }).waitFor();
    await page.evaluate(() => { window.expiredStartGrant = true; });
    await refresh.click();
    await progress.getByText('执行授权已过期。', { exact: true }).waitFor();
    expect(await start.count()).toBe(0);
    await progress.getByRole('button', { name: '查看执行授权' }).press('Enter');
    expect(await authSummary.evaluate(el => el.parentElement.open && document.activeElement === el)).toBe(true);
    await page.evaluate(() => { window.expiredStartGrant = false; });
    await refresh.click();
    await expect.poll(() => start.isEnabled()).toBe(true);

    await page.evaluate(() => { window.staleNativeSettings = true; window.holdStaleNativeRead = true; });
    await refresh.click();
    await page.waitForFunction(() => typeof window.releaseStaleNativeRead === 'function');
    expect(await start.isDisabled()).toBe(true);
    await page.evaluate(() => window.releaseStaleNativeRead());
    await page.getByText('原生工作区或权限配置已变化，请重新绑定。', { exact: true }).waitFor();
    await progress.getByText('待核对会话', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.nativeStarts)).toEqual([]);
    await page.evaluate(() => { window.staleNativeSettings = false; });
    await refresh.click();
    await expect.poll(() => start.isEnabled()).toBe(true);

    await page.evaluate(() => { window.failNativeChoiceRead = true; });
    await refresh.click();
    await page.getByText('暂时无法读取会话选择状态。', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    const stalePreset = page.getByRole('group', { name: '新建会话', exact: true }).getByLabel('权限预设');
    if (await stalePreset.isVisible()) {
      await stalePreset.selectOption('workspace-write');
      await stalePreset.selectOption('read-only');
    }
    expect(await start.isDisabled()).toBe(true);
    expect(await stalePreset.isVisible()).toBe(false);
    await page.evaluate(() => { window.failNativeChoiceRead = false; });
    await page.getByRole('button', { name: '重新读取会话选择' }).click();
    await expect.poll(() => start.isEnabled()).toBe(true);

    await page.evaluate(() => { window.showBothTasks = true; });
    await refresh.click();
    await results.getByRole('button', { name: '查看任务：合成直接取消任务', exact: true }).click();
    const taskSummary = page.locator('details.handoff-row > summary').filter({ hasText: '合成启动绑定任务' });
    expect(await taskSummary.isVisible()).toBe(false);
    await page.getByRole('button', { name: /^展开同卡交办记录/ }).press('Enter');
    if (await taskSummary.evaluate(element => element.parentElement.open)) await taskSummary.click();
    expect(await start.isVisible()).toBe(false);
    await page.evaluate(() => { window.staleNativeSettings = true; window.holdStaleNativeRead = true; });
    await refresh.click();
    await page.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
    expect(await page.evaluate(() => typeof window.releaseStaleNativeRead)).toBe('undefined');
    await taskSummary.click();
    expect(await start.isDisabled()).toBe(true);
    await page.waitForFunction(() => typeof window.releaseStaleNativeRead === 'function');
    await page.evaluate(() => window.releaseStaleNativeRead());
    await page.getByText('原生工作区或权限配置已变化，请重新绑定。', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    await page.evaluate(() => { window.staleNativeSettings = false; window.showBothTasks = false; });
    await refresh.click();
    await expect.poll(() => start.isEnabled()).toBe(true);

    await page.evaluate(() => { window.hideNativeRoute = true; });
    await refresh.click();
    await page.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    await page.evaluate(() => { window.hideNativeRoute = false; });
    await refresh.click();
    await expect.poll(() => start.isEnabled()).toBe(true);

    await page.evaluate(() => window.renewKickoffAuthorization());
    await refresh.click();
    await page.waitForFunction(() => typeof window.releaseCurrentChoice === 'function');
    await page.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
    expect(await refresh.isEnabled()).toBe(true);
    expect(await start.isDisabled()).toBe(true);

    await page.evaluate(() => window.releaseCurrentChoice());
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => !button.disabled && button.textContent === '启动受控 DSH 任务'));
    await page.getByText('暂时无法读取可复用会话。仍可绑定新 Session。', { exact: true }).waitFor();

    const settings = page.getByRole('group', { name: '新建会话', exact: true });
    const preset = settings.getByLabel('权限预设');
    const workspace = settings.getByRole('combobox', { name: /^工作区/ });
    expect(await workspace.locator('option').allTextContents()).toEqual([
      '明确选择工作区', '合成工作区 · /synthetic/first/workspace', '合成工作区 · /synthetic/second/workspace',
    ]);
    await preset.selectOption('workspace-write');
    expect(await start.isDisabled()).toBe(true);
    await preset.selectOption('read-only');
    expect(await start.isEnabled()).toBe(true);

    await workspace.selectOption({ label: '合成工作区 · /synthetic/second/workspace' });
    await preset.selectOption('workspace-write');
    expect(await start.isDisabled()).toBe(true);
    await settings.getByRole('button', { name: '保存会话修改', exact: true }).click();
    await page.waitForFunction(() => typeof window.releaseReboundChoice === 'function');
    expect(await start.isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.savedNativeChoices)).toEqual([
      { handoffId: 'fixture-task', mode: 'new', workspaceId: 'fixture-other-workspace', permissionPreset: 'workspace-write' },
    ]);
    await page.evaluate(() => window.releaseReboundChoice(true));
    await page.getByText('尚未读回本次绑定的工作区和权限预设。请先重新核对。', { exact: true }).waitFor();
    await page.evaluate(() => { window.readPreviousBinding = true; });
    await refresh.click();
    await page.waitForFunction(() => window.previousBindingRead === true);
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => !button.disabled
      && button.textContent === '重新核对本次绑定') || [...document.querySelectorAll('button')].some(button => !button.disabled
      && button.textContent === '启动受控 DSH 任务'));
    expect(await start.isDisabled()).toBe(true);
    expect(await workspace.inputValue()).toBe('fixture-other-workspace');
    expect(await preset.inputValue()).toBe('workspace-write');
    await workspace.selectOption('fixture-workspace');
    await preset.selectOption('read-only');
    expect(await start.isDisabled()).toBe(true);
    await workspace.selectOption('fixture-other-workspace');
    await preset.selectOption('workspace-write');
    await page.getByRole('button', { name: '重新核对本次绑定' }).click();
    await settings.getByText('已选：合成工作区 · /synthetic/second/workspace · 工作区内修改', { exact: true }).waitFor();
    expect(await start.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.savedNativeChoices.length)).toBe(1);

    await page.evaluate(() => { window.loseNextBindingReply(); window.holdNextBindingWrite = true; });
    await preset.selectOption('read-only');
    await settings.getByRole('button', { name: '保存会话修改', exact: true }).click();
    await page.waitForFunction(() => typeof window.finishBindingWrite === 'function');
    await refresh.click();
    await page.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    await page.evaluate(() => window.finishBindingWrite());
    await page.waitForFunction(() => typeof window.releaseReboundChoice === 'function');
    expect(await start.isDisabled()).toBe(true);
    await page.evaluate(() => window.releaseReboundChoice());
    await settings.getByText('已选：合成工作区 · /synthetic/second/workspace · 仅可查看', { exact: true }).waitFor();
    expect(await start.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.savedNativeChoices.length)).toBe(2);

    await start.click();
    await page.getByText('有必交文件的手工分步需要文件授权和新会话。请选择目标 DSH 工作区及「工作区内修改」。任务尚未启动。', { exact: true }).waitFor();
    expect(await start.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.startReadbacks)).toEqual(['fixture-task']);

    await page.evaluate(() => { window.startBehavior = 'retry-choice'; });
    await start.click();
    await page.getByText('重新准备后需要为当前授权选择新会话，再启动任务。', { exact: true }).waitFor();
    expect(await page.getByRole('button', { name: '核对启动状态' }).count()).toBe(0);

    await page.evaluate(() => { window.startBehavior = 'database-busy'; });
    await start.click();
    await page.getByText('工作库正在写入。任务尚未启动，稍后可以再次点击启动。', { exact: true }).waitFor();
    expect(await start.isEnabled()).toBe(true);
    expect(await page.getByRole('button', { name: '核对启动状态' }).count()).toBe(0);

    await results.getByRole('button', { name: '查看任务：合成启动绑定任务', exact: true }).press('Enter');
    await expect.poll(() => start.isEnabled()).toBe(true);
    await page.clock.install();
    await page.evaluate(() => { window.startBehavior = 'hold'; window.allowStartReadback = 'hold'; });
    await start.click();
    await page.waitForFunction(() => typeof window.releaseStart === 'function');
    await page.clock.fastForward(15_100);
    await page.waitForFunction(() => typeof window.releaseQueueRead === 'function', undefined, { timeout: 2000 });
    await page.clock.fastForward(15_100);
    await progress.getByText('启动结果待核对。请先读取当前任务状态。', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    expect(await page.getByRole('button', { name: '取消未启动任务' }).count()).toBe(0);
    await page.evaluate(() => { window.allowStartReadback = 'wrong-task'; });
    const check = progress.getByRole('button', { name: '核对启动状态' });
    await check.click();
    await page.getByText('暂时无法核对当前任务的启动状态。', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    await page.evaluate(() => { window.allowStartReadback = 'pending'; });
    await check.press('Enter');
    await progress.getByText('当前任务仍显示待启动，原请求结果仍待确认。可在此继续核对。', { exact: true }).waitFor();
    expect(await start.isDisabled()).toBe(true);
    expect(await check.evaluate(el => document.activeElement === el)).toBe(true);
    await page.evaluate(() => { window.allowStartReadback = true; });
    await check.click();
    await page.getByText('已核对任务状态：排队中。', { exact: true }).waitFor();
    await progress.getByRole('status').getByText('已排队', { exact: true }).waitFor();
    await page.evaluate(() => { window.releaseStart(); window.releaseQueueRead(); });
    expect(await start.count()).toBe(0);
    expect(await page.evaluate(() => ({ starts: window.nativeStarts, readbacks: window.startReadbacks }))).toEqual({
      starts: Array(4).fill('fixture-task'), readbacks: Array(7).fill('fixture-task'),
    });

    const fullReads = await page.evaluate(() => {
      window.failWorkspaceReads = true;
      window.cancelBehavior = 'kept-queued';
      return window.fullWorkspaceReads;
    });
    const cancel = page.getByRole('button', { name: '取消未启动任务' });
    await cancel.click();
    await page.getByText('本次未取消，请核对最新任务状态', { exact: true }).waitFor();
    await progress.getByRole('status').getByText('已排队', { exact: true }).waitFor();
    await page.evaluate(() => { window.cancelBehavior = 'hold'; window.allowStartReadback = false; });
    await cancel.click();
    await page.waitForFunction(() => typeof window.releaseCancel === 'function');
    await page.clock.fastForward(15_100);
    const checkCancel = page.getByRole('button', { name: '核对取消结果', exact: true });
    await checkCancel.waitFor({ timeout: 2000 });
    const cancelStatus = page.getByText('取消结果待核对。可在原处重新读取当前任务。', { exact: true });
    await cancelStatus.waitFor();
    expect(await page.getByRole('button', { name: '取消未启动任务', exact: true }).count()).toBe(0);
    await page.evaluate(() => { window.allowStartReadback = 'wrong-task'; });
    await checkCancel.press('Enter');
    await cancelStatus.waitFor();
    await page.evaluate(() => { window.allowStartReadback = 'still-queued'; });
    await checkCancel.press('Enter');
    await page.getByText('当前任务仍未启动。可继续核对，或再次取消此任务。', { exact: true }).waitFor();
    expect(await page.getByRole('button', { name: '再次取消此任务', exact: true }).count()).toBe(1);
    await page.evaluate(() => { window.allowStartReadback = true; });
    await checkCancel.press('Enter');
    await page.getByText('未启动任务已取消', { exact: true }).waitFor();
    await progress.getByRole('status').getByText('已撤回', { exact: true }).waitFor();
    await page.evaluate(() => window.releaseCancel());
    expect(await cancel.count()).toBe(0);
    expect(await page.evaluate(() => ({ cancels: window.nativeCancels, fullReads: window.fullWorkspaceReads, readbacks: window.startReadbacks.length }))).toEqual({
      cancels: ['fixture-task', 'fixture-task'], fullReads, readbacks: 11,
    });

    await page.evaluate(() => { window.useDirectCancelTask = true; window.failWorkspaceReads = false; });
    await refresh.click();
    await results.getByRole('button', { name: '查看暂停队列：合成直接取消任务', exact: true }).press('Enter');
    await progress.getByText('模型请求频率超限。', { exact: true }).waitFor();
    expect(await progress.getByRole('button', { name: '取消未启动任务' }).isEnabled()).toBe(true);
    await progress.getByRole('button', { name: '查看暂停记录' }).press('Enter');
    const recovery = page.locator('.task-recovery-panel');
    await recovery.getByText('暂停原因：模型请求频率超限。', { exact: true }).waitFor();
    expect(await recovery.locator(':scope > summary').evaluate(el => el === document.activeElement)).toBe(true);
    const directFullReads = await page.evaluate(() => { window.failWorkspaceReads = true; return window.fullWorkspaceReads; });
    await cancel.click();
    await page.getByText('未启动任务已取消', { exact: true }).waitFor();
    expect(await page.evaluate(() => ({ cancels: window.nativeCancels, fullReads: window.fullWorkspaceReads, readbacks: window.startReadbacks.length }))).toEqual({
      cancels: ['fixture-task', 'fixture-task', 'fixture-cancel'], fullReads: directFullReads, readbacks: 11,
    });
  } finally {
    await browser.close();
  }
}, 15_000);
