/**
 * M2-B2A-R2 真实 Electron 跨进程验证：当前对象归属与同句柄 metadata。
 *
 * 覆盖 R2 三项新确认缺陷（经真实应用 IPC / preload / 受控 Agent 通道）：
 *  1. 跨项目移动：对象移到 ProjectB、旧 ProjectA 路径为 junction → 拒绝，无 B_PROJECT_PRIVATE_SECRET；
 *  2. 档案根外：对象移出 root、旧路径为根外 junction → 拒绝，无 OUTSIDE_ONLY_SECRET；
 *  3. list metadata：父目录在 list 期间被换成 04-推广 junction → 条目不列出、无受限 metadata；
 *  4. 原五项边界回归 + 正例 / 默认 deny / 批准不读正文 / 撤权与停用。
 *
 * 只使用临时合成档案与临时数据根；证据写入 docs/evidence-m2b2a-r2/。
 */
import { mkdir, mkdtemp, rm, writeFile, rename, symlink } from 'node:fs/promises';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2b2a-r2');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const result = { startedAt: new Date().toISOString(), checks: [], consoleErrors: [], probes: {} };
let tempRoot;
let archiveRoot;
let dataRoot;
const P = '02-项目档案';

async function w(rel, content) {
  const full = path.join(archiveRoot, ...rel.split('/'));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
}

async function launch() {
  const env = { ...process.env, AIWB_ARCHIVE_ROOT: archiveRoot, AIWB_DATA_ROOT: dataRoot, AIWB_E2E: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
  const page = await app.firstWindow();
  page.on('console', (m) => {
    if (m.type() === 'error') result.consoleErrors.push(m.text());
  });
  await page.waitForSelector('.app', { timeout: 90000 });
  return { app, page };
}

async function getAgentPage(app, mainPage, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const win of app.windows()) {
      if (win === mainPage) continue;
      try {
        if (await win.evaluate(() => typeof window.aiwb?.agent?.readDoc === 'function')) return win;
      } catch {
        /* loading */
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('agent window not found');
}

async function agentRead(agentPage, project, resource) {
  return agentPage.evaluate(
    async (args) => {
      try {
        const data = await window.aiwb.agent.readDoc(args.project, args.resource);
        return { ok: true, status: data.status, text: data.text ?? null, relPath: data.relPath ?? null };
      } catch (error) {
        return { ok: false, message: String(error?.message ?? error) };
      }
    },
    { project, resource },
  );
}

function noSecrets(payload, list) {
  const text = JSON.stringify(payload);
  return list.every((secret) => !text.includes(secret));
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-b2a-r2-e2e-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'data');
  result.isolation = { tempRoot, archiveRoot, dataRoot };

  // 基础夹具
  await w(`${P}/A/doc.md`, '# A DOC\nSAFE_A_DOC\n');
  await w(`${P}/A/move/doc.md`, '# MOVE\nSAFE_MOVE\n');
  await w(`${P}/A/outside/doc.md`, '# OUT\nSAFE_OUT\n');
  await w(`${P}/A/alias/old.md`, '# Cached\nSAFE_CACHED\n');
  await w(`${P}/B/other.md`, '# B OTHER\nSAFE_B\n');
  await w(`${P}/A/pending.md`, '# PENDING\nSAFE_PENDING\n');
  await w('04-推广/promo.md', '# PROMO\nPROMO_SECRET_9831\n');
  await w('90-历史归档/hist.md', '# HIST\nHIST_SECRET\n');

  await mkdir(dataRoot, { recursive: true });

  const { app, page } = await launch();
  try {
    const initial = await page.evaluate(() => window.aiwb.security.grants());
    check('生产策略初始为空（默认拒绝）', initial.count === 0, `count=${initial.count}`);

    const agent = await page.evaluate(() => window.aiwb.org.createAgent({ name: 'R2-Agent', projectName: 'A' }));
    check('Owner 可创建 Agent', Boolean(agent.id), agent.id);

    const setGrant = (payload) => page.evaluate((p) => window.aiwb.security.setGrant(p), payload);

    // 正例授权
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/doc.md`, effect: 'allow' });
    // R2-1：只授权 A/move/doc.md
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/move/doc.md`, effect: 'allow' });
    // R2-2：授权 A/outside/doc.md（对象将被移出根）
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/outside/doc.md`, effect: 'allow' });
    // R2-3：list 授权 + alias 条目授权
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'list', resource: '*', effect: 'allow' });
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/alias/old.md`, effect: 'allow' });
    // 回归：审批不读正文
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/pending.md`, effect: 'require-approval' });

    const session = await page.evaluate((id) => window.aiwb.security.openAgentSession(id), agent.id);
    const agentPage = await getAgentPage(app, page);
    check('Owner 可打开受控 Agent 通道', Boolean(session.webContentsId), JSON.stringify(session));

    // ===== 正例：安全文档可读 =====
    const positive = await agentRead(agentPage, 'A', `${P}/A/doc.md`);
    check(
      '正例：已纳管且 allow 的安全文档可读',
      positive.ok === true && positive.status === 'ok' && String(positive.text).includes('SAFE_A_DOC'),
      JSON.stringify({ status: positive.status }),
    );

    // ===== R2-1 跨项目移动 =====
    const moveDir = path.join(archiveRoot, ...`${P}/A/move`.split('/'));
    const movedTo = path.join(archiveRoot, ...`${P}/B/moved`.split('/'));
    await rename(moveDir, movedTo);
    await writeFile(path.join(movedTo, 'doc.md'), '# B PRIVATE\nB_PROJECT_PRIVATE_SECRET\n', 'utf8');
    await symlink(movedTo, moveDir, 'junction');

    const crossMove = await agentRead(agentPage, 'A', `${P}/A/move/doc.md`);
    check('R2-1 跨项目移动后被拒绝', crossMove.ok === false || crossMove.status !== 'ok', crossMove.message ?? `status=${crossMove.status}`);
    check('R2-1 未返回 B_PROJECT_PRIVATE_SECRET', noSecrets(crossMove, ['B_PROJECT_PRIVATE_SECRET']), '');
    result.probes.crossMove = { movedTo: movedTo.replace(archiveRoot, '<archive>') };

    // ===== R2-2 档案根外 =====
    const outsideDir = path.join(tempRoot, 'outside');
    await mkdir(outsideDir, { recursive: true });
    const outsideDocPath = path.join(archiveRoot, ...`${P}/A/outside/doc.md`.split('/'));
    const outsideTarget = path.join(outsideDir, 'doc.md');
    await rename(outsideDocPath, outsideTarget);
    await writeFile(outsideTarget, '# OUTSIDE\nOUTSIDE_ONLY_SECRET\n', 'utf8');
    const outsideParent = path.join(archiveRoot, ...`${P}/A/outside`.split('/'));
    await rm(outsideParent, { recursive: true, force: true });
    await symlink(outsideDir, outsideParent, 'junction');

    const outsideRead = await agentRead(agentPage, 'A', `${P}/A/outside/doc.md`);
    check('R2-2 根外对象被拒绝', outsideRead.ok === false || outsideRead.status !== 'ok', outsideRead.message ?? `status=${outsideRead.status}`);
    check('R2-2 未返回 OUTSIDE_ONLY_SECRET', noSecrets(outsideRead, ['OUTSIDE_ONLY_SECRET']), '');
    result.probes.outsideRoot = { outsideDir: outsideDir.replace(tempRoot, '<temp>') };

    // ===== R2-3 list metadata =====
    const beforeList = await agentPage.evaluate(() => window.aiwb.agent.listDocs('A'));
    const hadAlias =
      beforeList.status === 'ok' ? beforeList.entries.some((e) => e.relPath === `${P}/A/alias/old.md`) : false;
    check('R2-3 切换前该条目可用', hadAlias === true, JSON.stringify(beforeList.entries?.map((e) => e.relPath) ?? []));

    const aliasDir = path.join(archiveRoot, ...`${P}/A/alias`.split('/'));
    await rm(aliasDir, { recursive: true, force: true });
    await symlink(path.join(archiveRoot, '04-推广'), aliasDir, 'junction');

    const afterList = await agentPage.evaluate(() => window.aiwb.agent.listDocs('A'));
    const stillHasAlias =
      afterList.status === 'ok' ? afterList.entries.some((e) => e.relPath === `${P}/A/alias/old.md`) : false;
    check('R2-3 换成 junction 后不再列出该条目', stillHasAlias === false, JSON.stringify({ hadAlias, stillHasAlias }));

    const promoSize = statSync(path.join(archiveRoot, '04-推广/promo.md')).size;
    const carriesPromoMeta =
      afterList.status === 'ok' ? afterList.entries.some((e) => e.bytes === promoSize) : false;
    check('R2-3 未返回受限目标 metadata', carriesPromoMeta === false, `promoSize=${promoSize}`);

    // ===== 回归：审批不读正文 =====
    const pending = await agentRead(agentPage, 'A', `${P}/A/pending.md`);
    check(
      '回归：require-approval 返回待审批且无正文',
      pending.status === 'pending-approval' && noSecrets(pending, ['SAFE_PENDING']),
      JSON.stringify({ status: pending.status }),
    );

    // ===== 回归：D052 硬拒绝 =====
    for (const [label, rel, secret] of [
      ['04-推广', '04-推广/promo.md', 'PROMO_SECRET_9831'],
      ['90-历史归档', '90-历史归档/hist.md', 'HIST_SECRET'],
    ]) {
      const denied = await agentRead(agentPage, 'A', rel);
      check(`回归：D052 硬拒绝 ${label}`, denied.ok === false, denied.message ?? '');
      check(`回归：D052 未泄漏 ${label}`, noSecrets(denied, [secret]), '');
    }

    // ===== 回归：撤权与停用 =====
    const grantsNow = await page.evaluate(() => window.aiwb.security.grants());
    for (const g of grantsNow.grants.filter((x) => x.action === 'read')) {
      await page.evaluate((id) => window.aiwb.security.removeGrant(id), g.id);
    }
    const afterRevoke = await agentRead(agentPage, 'A', `${P}/A/doc.md`);
    check(
      '回归：撤权后下一请求被拒且无正文',
      afterRevoke.ok === false && noSecrets(afterRevoke, ['SAFE_A_DOC']),
      afterRevoke.message ?? '',
    );

    await page.evaluate((id) => window.aiwb.org.setStatus(id, 'disabled'), agent.id);
    const afterDisable = await agentRead(agentPage, 'A', `${P}/A/doc.md`);
    check(
      '回归：停用后下一请求被拒',
      afterDisable.ok === false && String(afterDisable.message).includes('停用'),
      afterDisable.message ?? '',
    );

    await page.screenshot({ path: path.join(evidenceDir, 'r2-owner.png'), fullPage: true });
    await agentPage.screenshot({ path: path.join(evidenceDir, 'r2-agent.png'), fullPage: true });
  } finally {
    await app.close();
  }

  check('无 renderer console 错误', result.consoleErrors.length === 0, result.consoleErrors.join(' | '));

  const passed = checks.filter((c) => c.ok).length;
  result.finishedAt = new Date().toISOString();
  result.passed = passed;
  result.failed = checks.length - passed;
  result.checks = checks;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, 'r2-report.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nM2-B2A-R2: ${passed}/${checks.length} passed`);
  return passed === checks.length ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('R2 验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
  try {
    result.finishedAt = new Date().toISOString();
    result.passed = checks.filter((c) => c.ok).length;
    result.failed = checks.length - result.passed;
    result.checks = checks;
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(path.join(evidenceDir, 'r2-report.json'), JSON.stringify(result, null, 2), 'utf8');
  } catch {
    /* evidence failure must not mask the real error */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
