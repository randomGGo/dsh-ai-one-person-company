/** Narrow B2A bootstrap/identity lifecycle acceptance on the real packaged app. */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDir = process.env.AIWB_BOOTSTRAP_EVIDENCE_DIR;
if (!evidenceDir || !path.isAbsolute(evidenceDir)) throw new Error('Evidence directory must be absolute');
mkdirSync(evidenceDir, { recursive: true });

const tempRoot = mkdtempSync(path.join(evidenceDir, 'synthetic-'));
const archiveRoot = path.join(tempRoot, 'archive');
const dataRoot = path.join(tempRoot, 'data');
const doc = '02-项目档案/Bootstrap/合成正文.md';
const fullDoc = path.join(archiveRoot, ...doc.split('/'));
mkdirSync(path.dirname(fullDoc), { recursive: true });
mkdirSync(dataRoot, { recursive: true });
writeFileSync(fullDoc, '# 合成验证\n\nBOOTSTRAP_SYNTHETIC_ONLY\n', 'utf8');
const fixtureHashBefore = createHash('sha256').update(readFileSync(fullDoc)).digest('hex');

const checks = [];
function check(name, condition, detail = '') {
  const ok = typeof condition === 'boolean' && condition;
  checks.push({ name, ok, booleanCondition: typeof condition === 'boolean', detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}
async function rejected(page, invoke) {
  try {
    return { rejected: false, value: await invoke(page) };
  } catch (error) {
    return { rejected: true, message: String(error?.message ?? error) };
  }
}

const result = {
  startedAt: new Date().toISOString(),
  repoRoot,
  tempRoot,
  archiveRoot,
  dataRoot,
  fixture: { path: fullDoc, sha256Before: fixtureHashBefore },
  checks,
};
let app;
let childProcess;
let childExitPromise;
try {
  const env = { ...process.env, AIWB_ARCHIVE_ROOT: archiveRoot, AIWB_DATA_ROOT: dataRoot, AIWB_E2E: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
  childProcess = app.process();
  childExitPromise = new Promise((resolve) => childProcess.once('exit', (code, signal) => resolve({ code, signal })));
  const ownerPage = await app.firstWindow();
  await ownerPage.waitForSelector('.app', { timeout: 90000 });
  const ownerTitle = await ownerPage.title();

  const initial = await ownerPage.evaluate(async () => ({
    grants: await window.aiwb.security.grants(),
    org: await window.aiwb.org.snapshot(),
  }));
  check('隔离合成数据库初始 grant 为零', initial.grants.count === 0, `count=${initial.grants.count}`);
  const baseAgentCount = initial.org.agents.length;
  const baseWindowCount = app.windows().length;

  for (const [label, invalidId] of [['空 id', ''], ['未知 id', 'bootstrap-no-such-agent']]) {
    const attempt = await rejected(ownerPage, (page) =>
      page.evaluate((id) => window.aiwb.security.openAgentSession(id), invalidId),
    );
    check(`Owner ${label} 打开会话被拒`, attempt.rejected === true, attempt.message ?? '');
    const state = await ownerPage.evaluate(async () => ({
      grants: (await window.aiwb.security.grants()).count,
      agents: (await window.aiwb.org.snapshot()).agents.length,
    }));
    check(`Owner ${label} 拒绝无窗口/数据库副作用`, app.windows().length === baseWindowCount &&
      state.grants === initial.grants.count && state.agents === baseAgentCount,
    JSON.stringify({ windows: app.windows().length, grants: state.grants, agents: state.agents }));
  }

  const agent = await ownerPage.evaluate(() =>
    window.aiwb.org.createAgent({ name: 'Bootstrap-Synthetic-Agent', projectName: 'Bootstrap' }),
  );
  check('Owner 正式 API 创建 Agent', typeof agent.id === 'string' && agent.id.length > 0, agent.id);

  const noGrantSession = await ownerPage.evaluate((id) => window.aiwb.security.openAgentSession(id), agent.id);
  check('Owner 正式 API 打开 Agent 会话', Number.isInteger(noGrantSession.webContentsId), JSON.stringify(noGrantSession));
  const ownerWindows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((win) => ({
    id: win.webContents.id,
    title: win.getTitle(),
    prefs: win.webContents.getLastWebPreferences(),
  })));
  const exactAgentWindow = ownerWindows.find((win) => win.id === noGrantSession.webContentsId);
  check('按 session 返回 webContentsId 精确找到窗口', Boolean(exactAgentWindow), JSON.stringify(ownerWindows.map(({ id, title }) => ({ id, title }))));
  const isolated = exactAgentWindow?.prefs;
  let agentPage = null;
  let agentWindowHandle = null;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !agentPage) {
    const nonOwnerPages = app.windows().filter((page) => page !== ownerPage);
    for (const candidate of nonOwnerPages) {
      try {
        const handle = await app.browserWindow(candidate);
        const candidateId = await handle.evaluate((win) => win.webContents.id);
        if (candidateId === noGrantSession.webContentsId && ownerWindows.length === 2 &&
            await candidate.evaluate(() => typeof window.aiwb?.agent?.readDoc === 'function')) {
          agentPage = candidate;
          agentWindowHandle = handle;
          break;
        }
        await handle.dispose();
      } catch { /* renderer is still loading */ }
    }
    if (!agentPage) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  check('Playwright 窗口句柄 webContents.id 精确匹配 session 返回值', Boolean(agentPage && agentWindowHandle),
    JSON.stringify({ returnedId: noGrantSession.webContentsId, mainWindowIds: ownerWindows.map((win) => win.id), playwrightPages: app.windows().length }));
  if (!agentPage) throw new Error('Exact Agent renderer page was not found');
  const preloadExposed = await agentPage.evaluate(() => typeof window.aiwb?.agent?.readDoc === 'function');
  check('Agent 窗口隔离 webPreferences 且真实 preload 已暴露 Agent API', isolated?.contextIsolation === true &&
    isolated?.nodeIntegration === false && isolated?.sandbox === true && isolated?.webSecurity === true && preloadExposed === true,
  JSON.stringify(isolated && { contextIsolation: isolated.contextIsolation, nodeIntegration: isolated.nodeIntegration,
    sandbox: isolated.sandbox, webSecurity: isolated.webSecurity, preloadExposed }));

  const beforeAgentAdmin = await ownerPage.evaluate(async () => ({
    grants: (await window.aiwb.security.grants()).count,
    agents: (await window.aiwb.org.snapshot()).agents.length,
  }));
  const agentCreate = await rejected(agentPage, (page) =>
    page.evaluate(() => window.aiwb.org.createAgent({ name: 'Should-Be-Rejected' })),
  );
  const agentManageSession = await rejected(agentPage, (page) =>
    page.evaluate(() => window.aiwb.security.openAgentSession('bootstrap-no-such-agent')),
  );
  const afterAgentAdmin = await ownerPage.evaluate(async () => ({
    grants: (await window.aiwb.security.grants()).count,
    agents: (await window.aiwb.org.snapshot()).agents.length,
  }));
  check('Agent 创建管理对象被拒', agentCreate.rejected === true, agentCreate.message ?? '');
  check('Agent 调用 session-open 被拒', agentManageSession.rejected === true, agentManageSession.message ?? '');
  check('Agent 管理拒绝无授权/窗口/Agent 副作用', app.windows().length === 2 &&
    afterAgentAdmin.grants === beforeAgentAdmin.grants && afterAgentAdmin.agents === beforeAgentAdmin.agents,
  JSON.stringify({ windows: app.windows().length, ...afterAgentAdmin }));

  const noGrant = await agentPage.evaluate((resource) => window.aiwb.agent.readDoc('Bootstrap', resource), doc)
    .then((value) => ({ rejected: false, value }), (error) => ({ rejected: true, message: String(error?.message ?? error) }));
  check('无 grant 的同一 Agent 窗口 read 被拒', noGrant.rejected === true && !JSON.stringify(noGrant).includes('BOOTSTRAP_SYNTHETIC_ONLY'),
    noGrant.message ?? JSON.stringify(noGrant.value));

  const listGrant = await ownerPage.evaluate(({ id }) => window.aiwb.security.setGrant({
    agentId: id, projectName: 'Bootstrap', action: 'list', resource: '*', effect: 'allow',
  }), { id: agent.id });
  const readGrant = await ownerPage.evaluate(({ id, resource }) => window.aiwb.security.setGrant({
    agentId: id, projectName: 'Bootstrap', action: 'read', resource, effect: 'allow',
  }), { id: agent.id, resource: doc });
  const grantedRead = await agentPage.evaluate((resource) => window.aiwb.agent.readDoc('Bootstrap', resource), doc);
  const grantedList = await agentPage.evaluate(() => window.aiwb.agent.listDocs('Bootstrap'));
  check('Owner 为合成 Agent 写入 list/read grant', typeof listGrant.id === 'string' && typeof readGrant.id === 'string',
    JSON.stringify({ list: listGrant.id, read: readGrant.id }));
  check('有授权的同一窗口 read/list 成功', grantedRead.status === 'ok' && grantedRead.text.includes('BOOTSTRAP_SYNTHETIC_ONLY') &&
    grantedList.status === 'ok' && grantedList.entries.some((entry) => entry.relPath === doc),
  JSON.stringify({ read: grantedRead.status, listed: grantedList.entries?.some((entry) => entry.relPath === doc) }));

  await ownerPage.evaluate((id) => window.aiwb.security.removeGrant(id), readGrant.id);
  const revokedRead = await agentPage.evaluate((resource) => window.aiwb.agent.readDoc('Bootstrap', resource), doc)
    .then((value) => ({ rejected: false, value }), (error) => ({ rejected: true, message: String(error?.message ?? error) }));
  const grantsAfterRevoke = await ownerPage.evaluate(() => window.aiwb.security.grants());
  check('撤权后同一窗口下一 read 被拒且无正文', revokedRead.rejected === true &&
    !JSON.stringify(revokedRead).includes('BOOTSTRAP_SYNTHETIC_ONLY') && grantsAfterRevoke.count === 1,
  JSON.stringify({ rejected: revokedRead.rejected, message: revokedRead.message, grantCount: grantsAfterRevoke.count }));

  const readGrantAgain = await ownerPage.evaluate(({ id, resource }) => window.aiwb.security.setGrant({
    agentId: id, projectName: 'Bootstrap', action: 'read', resource, effect: 'allow',
  }), { id: agent.id, resource: doc });
  const beforeDisableRead = await agentPage.evaluate((resource) => window.aiwb.agent.readDoc('Bootstrap', resource), doc);
  await ownerPage.evaluate((id) => window.aiwb.org.setStatus(id, 'disabled'), agent.id);
  const disabledRead = await agentPage.evaluate((resource) => window.aiwb.agent.readDoc('Bootstrap', resource), doc)
    .then((value) => ({ rejected: false, value }), (error) => ({ rejected: true, message: String(error?.message ?? error) }));
  check('停用前同一窗口有 grant 可读', beforeDisableRead.status === 'ok' && beforeDisableRead.text.includes('BOOTSTRAP_SYNTHETIC_ONLY'), beforeDisableRead.status);
  check('停用后同一窗口下一请求被拒', disabledRead.rejected === true &&
    !JSON.stringify(disabledRead).includes('BOOTSTRAP_SYNTHETIC_ONLY'), disabledRead.message ?? '');
  result.grants = { listGrantId: listGrant.id, revokedReadGrantId: readGrant.id, replacementReadGrantId: readGrantAgain.id,
    countAfterRevoke: grantsAfterRevoke.count };

  // Lifecycle observation only: a hidden Agent window may outlive its sole visible Owner.
  await ownerPage.close();
  const afterOwnerClose = await Promise.race([
    childExitPromise.then((exit) => ({ exited: true, ...exit })),
    new Promise((resolve) => setTimeout(() => resolve({ exited: false }), 1200)),
  ]);
  afterOwnerClose.returnedWebContentsId = noGrantSession.webContentsId;
  if (!afterOwnerClose.exited) {
    afterOwnerClose.windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((win) => ({
      id: win.webContents.id, title: win.getTitle(), visible: win.isVisible(),
    })));
  }
  result.ownerCloseObservation = afterOwnerClose;
  check('关闭唯一 Owner 后应用自行退出', afterOwnerClose.exited === true, JSON.stringify(afterOwnerClose));
} catch (error) {
  result.fatal = String(error?.stack ?? error);
  console.error(result.fatal);
} finally {
  if (app && childProcess && childProcess.exitCode === null && childProcess.signalCode === null) {
    await app.close().catch((error) => console.error(`cleanup app.close failed: ${error}`));
  }
  if (childProcess) {
    result.harnessCleanup = {
      childExitCode: childProcess.exitCode,
      childSignalCode: childProcess.signalCode,
      harnessForcedCleanup: result.ownerCloseObservation?.exited !== true,
    };
  }
}

result.fixture.sha256After = createHash('sha256').update(readFileSync(fullDoc)).digest('hex');
check('合成 fixture 前后 hash 一致', result.fixture.sha256Before === result.fixture.sha256After,
  `${result.fixture.sha256Before} -> ${result.fixture.sha256After}`);
result.finishedAt = new Date().toISOString();
result.passed = checks.filter((item) => item.ok).length;
result.total = checks.length;
writeFileSync(path.join(evidenceDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
console.log(`RESULT ${result.passed}/${result.total} evidence=${evidenceDir}`);
if (result.fatal || result.passed !== result.total) process.exitCode = 1;
