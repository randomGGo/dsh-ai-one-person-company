/**
 * M2-B2A-R4 隔离 Electron 验证：list 故障语义 + 普通安全正例/常规拒绝。
 *
 * 按合同要求，本脚本**不包含文件移动 / 竞态注入**场景
 * （那些历史 E2E 不重跑；list 基础设施故障的注入证明限于单测）。
 *
 * 覆盖：
 *  1. 授权安全 Markdown 的普通 IPC list / read 正例；
 *  2. 常规拒绝：默认 deny、require-approval 不读正文、D052 硬拒绝、未授权文档；
 *  3. 撤权 / 停用即时生效；生产 grant 初始为空。
 *
 * 只使用临时合成档案与临时数据根；证据写入 docs/evidence-m2b2a-r4/。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2b2a-r4');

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

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-b2a-r4-e2e-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'data');
  result.isolation = { tempRoot, archiveRoot, dataRoot };

  await w(`${P}/A/doc.md`, '# A DOC\nSAFE_A_DOC\n');
  await w(`${P}/A/second.md`, '# SECOND\nSAFE_SECOND\n');
  await w(`${P}/A/pending.md`, '# PENDING\nSAFE_PENDING\n');
  await w(`${P}/B/other.md`, '# B OTHER\nSAFE_B\n');
  await w('04-推广/promo.md', '# PROMO\nPROMO_SECRET_9831\n');
  await w('90-历史归档/hist.md', '# HIST\nHIST_SECRET\n');
  await mkdir(dataRoot, { recursive: true });

  const { app, page } = await launch();
  try {
    const initial = await page.evaluate(() => window.aiwb.security.grants());
    check('生产 grant 初始为空（默认拒绝）', initial.count === 0, `count=${initial.count}`);

    const agent = await page.evaluate(() => window.aiwb.org.createAgent({ name: 'R4-Agent', projectName: 'A' }));
    check('Owner 可创建 Agent', Boolean(agent.id), agent.id);

    const setGrant = (payload) => page.evaluate((p) => window.aiwb.security.setGrant(p), payload);
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'list', resource: '*', effect: 'allow' });
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/doc.md`, effect: 'allow' });
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/second.md`, effect: 'allow' });
    await setGrant({ agentId: agent.id, projectName: 'A', action: 'read', resource: `${P}/A/pending.md`, effect: 'require-approval' });

    const session = await page.evaluate((id) => window.aiwb.security.openAgentSession(id), agent.id);
    const agentPage = await getAgentPage(app, page);
    check('Owner 可打开受控 Agent 通道', Boolean(session.webContentsId), JSON.stringify(session));

    // ===== 1. 普通安全正例：read =====
    const read = await agentRead(agentPage, 'A', `${P}/A/doc.md`);
    check(
      '正例：read 返回安全正文',
      read.ok === true && read.status === 'ok' && String(read.text).includes('SAFE_A_DOC'),
      JSON.stringify({ status: read.status }),
    );
    check('正例：返回 relPath 与请求一致', read.relPath === `${P}/A/doc.md`, String(read.relPath));

    // ===== 1. 普通安全正例：list =====
    const list = await agentPage.evaluate(() => window.aiwb.agent.listDocs('A'));
    check('正例：list 返回 ok', list.status === 'ok', String(list.status));
    const listPaths = list.status === 'ok' ? list.entries.map((e) => e.relPath) : [];
    check('正例：list 含已授权的安全条目', listPaths.includes(`${P}/A/doc.md`), JSON.stringify(listPaths));
    check('正例：list 不含未授权文档', !listPaths.includes(`${P}/A/pending.md`), '');
    check('正例：list 不含 D052 目录', !listPaths.some((p) => p.startsWith('04-推广')), '');
    // metadata 与真实文件一致
    const { statSync } = await import('node:fs');
    const docBytes = statSync(path.join(archiveRoot, ...`${P}/A/doc.md`.split('/'))).size;
    const docEntry = list.status === 'ok' ? list.entries.find((e) => e.relPath === `${P}/A/doc.md`) : null;
    check('正例：list metadata 与实际文件大小一致', docEntry?.bytes === docBytes, `bytes=${docEntry?.bytes}`);

    // ===== 2. 常规拒绝 =====
    const pending = await agentRead(agentPage, 'A', `${P}/A/pending.md`);
    check(
      '常规拒绝：require-approval 返回待审批且无正文',
      pending.status === 'pending-approval' && !JSON.stringify(pending).includes('SAFE_PENDING'),
      JSON.stringify({ status: pending.status }),
    );

    for (const [label, rel, secret] of [
      ['04-推广', '04-推广/promo.md', 'PROMO_SECRET_9831'],
      ['90-历史归档', '90-历史归档/hist.md', 'HIST_SECRET'],
    ]) {
      const denied = await agentRead(agentPage, 'A', rel);
      check(`常规拒绝：D052 ${label} 被拒`, denied.ok === false, denied.message ?? '');
      check(`常规拒绝：D052 ${label} 未泄漏正文`, !JSON.stringify(denied).includes(secret), '');
    }

    const unauthorized = await agentRead(agentPage, 'A', `${P}/B/other.md`);
    check('常规拒绝：未授权/跨项目文档被拒', unauthorized.ok === false, unauthorized.message ?? '');
    check('常规拒绝：未授权未泄漏正文', !JSON.stringify(unauthorized).includes('SAFE_B'), '');

    // ===== 3. 撤权 / 停用 =====
    const grantsNow = await page.evaluate(() => window.aiwb.security.grants());
    for (const g of grantsNow.grants.filter((x) => x.action === 'read')) {
      await page.evaluate((id) => window.aiwb.security.removeGrant(id), g.id);
    }
    const afterRevoke = await agentRead(agentPage, 'A', `${P}/A/doc.md`);
    check(
      '撤权后下一请求被拒且无正文',
      afterRevoke.ok === false && !JSON.stringify(afterRevoke).includes('SAFE_A_DOC'),
      afterRevoke.message ?? '',
    );

    await page.evaluate((id) => window.aiwb.org.setStatus(id, 'disabled'), agent.id);
    const afterDisable = await agentRead(agentPage, 'A', `${P}/A/doc.md`);
    check(
      '停用后下一请求被拒',
      afterDisable.ok === false && String(afterDisable.message).includes('停用'),
      afterDisable.message ?? '',
    );

    await page.screenshot({ path: path.join(evidenceDir, 'r4-owner.png'), fullPage: true });
    await agentPage.screenshot({ path: path.join(evidenceDir, 'r4-agent.png'), fullPage: true });
    result.probes.session = session;
    result.probes.listPaths = listPaths;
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
  await writeFile(path.join(evidenceDir, 'r4-report.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nM2-B2A-R4: ${passed}/${checks.length} passed`);
  return passed === checks.length ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('R4 验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
  try {
    result.finishedAt = new Date().toISOString();
    result.passed = checks.filter((c) => c.ok).length;
    result.failed = checks.length - result.passed;
    result.checks = checks;
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(path.join(evidenceDir, 'r4-report.json'), JSON.stringify(result, null, 2), 'utf8');
  } catch {
    /* evidence failure must not mask the real error */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
