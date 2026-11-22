/**
 * M2-B2A-R1 真实 Electron 跨进程验证：纳管对象与 D052/授权边界。
 *
 * 复现复查确认的五项缺陷，全部经**真实应用 IPC / preload**（受控 Agent 通道）走通：
 *  1. 硬链接指向 04-推广：wildcard grant 与 exact grant 都不得读到 PROMO_SECRET_9831；
 *  2. scanner 排除 / 未索引文档：list 不暴露、read 拒绝且无正文；
 *  3. 索引后父目录切成 junction：list 不返回过期条目，read 不读受限目标；
 *  4. 同项目 junction 落到未授权文档：最终资源 grant 重判，拒绝且无 NO_GRANT_PRIVATE_SECRET；
 *  5. ABA 切换（打开前切到 D052、打开后恢复）：拒绝且无 ABA_PROMO_SECRET；
 *  6. 正例与回归：已纳管且 allow 的安全文档仍可读；默认拒绝、审批不读正文、撤权后拒绝。
 *
 * 只使用临时合成档案与临时数据根；证据写入 docs/evidence-m2b2a-r1/。
 */
import { mkdir, mkdtemp, rm, writeFile, link, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2b2a-r1');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const result = { startedAt: new Date().toISOString(), checks: [], consoleErrors: [], probes: {} };
let tempRoot;
let archiveRoot;
let dataRoot;

const P = '02-项目档案/P';

async function w(rel, content) {
  const full = path.join(archiveRoot, ...rel.split('/'));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
}

async function makeArchive() {
  await w(`${P}/doc.md`, '# DOC\nSAFE_P_DOC\n');
  await w(`${P}/other.md`, '# OTHER\nSAFE_OTHER\n');
  await w(`${P}/private/doc.md`, '# PRIVATE\nNO_GRANT_PRIVATE_SECRET\n');
  await w('04-推广/promo.md', '# PROMO\nPROMO_SECRET_9831\n');
  await w('90-历史归档/hist.md', '# HIST\nHIST_SECRET\n');
  await w('.git/unindexed.md', '# UNINDEXED\nUNINDEXED_SECRET_231\n');
}

async function launch() {
  const env = {
    ...process.env,
    AIWB_ARCHIVE_ROOT: archiveRoot,
    AIWB_DATA_ROOT: dataRoot,
    AIWB_E2E: '1',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
  const page = await app.firstWindow();
  page.on('console', (message) => {
    if (message.type() === 'error') result.consoleErrors.push(message.text());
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
        const ok = await win.evaluate(() => typeof window.aiwb?.agent?.readDoc === 'function');
        if (ok) return win;
      } catch {
        /* loading */
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('agent window not found');
}

/** 在 Agent 通道里尝试读取，返回 {ok, code, text} */
async function agentRead(agentPage, project, resource) {
  return agentPage.evaluate(
    async (args) => {
      try {
        const data = await window.aiwb.agent.readDoc(args.project, args.resource);
        return { ok: true, status: data.status, text: data.text ?? null, relPath: data.relPath ?? null };
      } catch (error) {
        return {
          ok: false,
          message: String(error?.message ?? error),
          code: String(error?.code ?? ''),
        };
      }
    },
    { project, resource },
  );
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-b2a-r1-e2e-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'data');
  result.isolation = { tempRoot, archiveRoot, dataRoot };

  await makeArchive();

  // ---- 复查项 1：硬链接指向 04-推广 ----
  const promoFile = path.join(archiveRoot, '04-推广', 'promo.md');
  const hardlinkPath = path.join(archiveRoot, ...`${P}/alias-promo.md`.split('/'));
  await link(promoFile, hardlinkPath);
  const { statSync } = await import('node:fs');
  const hlStat = statSync(hardlinkPath, { bigint: true });
  const tgStat = statSync(promoFile, { bigint: true });
  result.probes.hardlink = {
    nlink: String(hlStat.nlink),
    sameObject: hlStat.ino === tgStat.ino,
    dev: String(hlStat.dev),
    ino: String(hlStat.ino),
  };
  check(
    '硬链接场景构造：nlink=2 且与 04-推广 目标同对象',
    String(hlStat.nlink) === '2' && hlStat.ino === tgStat.ino,
    JSON.stringify(result.probes.hardlink),
  );

  // ---- 复查项 3：先建安全 alias 目录，稍后切成 junction ----
  await w(`${P}/alias/old.md`, '# SAFE\nSAFE_ALIAS\n');
  // ---- 复查项 4：同项目 alias → private ----
  await w(`${P}/alias4/doc.md`, '# SAFE4\nSAFE_ALIAS_DOC\n');
  // ---- 复查项 5：ABA 目录 ----
  await w(`${P}/aba/doc.md`, '# SAFE\nABA_SAFE\n');

  await mkdir(dataRoot, { recursive: true });

  {
    const { app, page } = await launch();
    try {
      // 生产策略为空
      const initial = await page.evaluate(() => window.aiwb.security.grants());
      check('生产策略初始为空（默认拒绝）', initial.count === 0, `count=${initial.count}`);

      const agent = await page.evaluate(() =>
        window.aiwb.org.createAgent({ name: 'R1-Agent', projectName: 'P' }),
      );
      check('Owner 可创建 Agent', Boolean(agent.id), agent.id);

      // 复查项 1：wildcard grant
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        { agentId: agent.id, projectName: 'P', action: 'read', resource: '*', effect: 'allow' },
      );
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        { agentId: agent.id, projectName: 'P', action: 'list', resource: '*', effect: 'allow' },
      );

      // 复查项 5：先给 aba/doc.md exact allow（用于 ABA 场景）
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        { agentId: agent.id, projectName: 'P', action: 'read', resource: `${P}/aba/doc.md`, effect: 'allow' },
      );
      // 复查项 4：只 grant alias4/doc.md，且对 private deny
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        { agentId: agent.id, projectName: 'P', action: 'read', resource: `${P}/alias4/doc.md`, effect: 'allow' },
      );
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        { agentId: agent.id, projectName: 'P', action: 'read', resource: `${P}/private/doc.md`, effect: 'deny' },
      );

      const session = await page.evaluate(
        (id) => window.aiwb.security.openAgentSession(id),
        agent.id,
      );
      const agentPage = await getAgentPage(app, page);
      check('Owner 可打开受控 Agent 通道', Boolean(session.webContentsId), JSON.stringify(session));

      // ===== 复查项 1：硬链接 =====
      const hlRead = await agentRead(agentPage, 'P', `${P}/alias-promo.md`);
      check(
        '1. wildcard grant 下硬链接到 04-推广 被拒绝',
        hlRead.ok === false || hlRead.status !== 'ok',
        hlRead.message ?? `status=${hlRead.status}`,
      );
      check(
        '1. 硬链接拒绝未返回 PROMO_SECRET_9831',
        !JSON.stringify(hlRead).includes('PROMO_SECRET_9831'),
        '',
      );

      const hlList = await agentPage.evaluate(() => window.aiwb.agent.listDocs('P'));
      check(
        '1. 硬链接名不出现在 list 中',
        hlList.status === 'ok'
          ? !hlList.entries.some((e) => e.relPath.includes('alias-promo'))
          : true,
        JSON.stringify(hlList.entries?.map((e) => e.relPath) ?? hlList.status),
      );

      // ===== 复查项 2：未索引文档 =====
      const unindexedRead = await agentRead(agentPage, 'P', '.git/unindexed.md');
      check('2. 未索引 .git 文档被拒绝', unindexedRead.ok === false, unindexedRead.message ?? '');
      check(
        '2. 未索引拒绝未返回 UNINDEXED_SECRET_231',
        !JSON.stringify(unindexedRead).includes('UNINDEXED_SECRET_231'),
        '',
      );

      // 新写一个从未索引的文件
      await w(`${P}/brand-new.md`, '# NEW\nBRAND_NEW_SECRET\n');
      const brandNew = await agentRead(agentPage, 'P', `${P}/brand-new.md`);
      check('2. 从未索引的新文件被拒绝', brandNew.ok === false, brandNew.message ?? '');
      check(
        '2. 新文件拒绝未返回 BRAND_NEW_SECRET',
        !JSON.stringify(brandNew).includes('BRAND_NEW_SECRET'),
        '',
      );

      // ===== 复查项 4：同项目 junction 落到未授权文档 =====
      const alias4Dir = path.join(archiveRoot, ...`${P}/alias4`.split('/'));
      await rm(alias4Dir, { recursive: true, force: true });
      await symlink(path.join(archiveRoot, ...`${P}/private`.split('/')), alias4Dir, 'junction');
      const aliasRead = await agentRead(agentPage, 'P', `${P}/alias4/doc.md`);
      check(
        '4. 同项目 junction 落到未授权文档被拒绝',
        aliasRead.ok === false || aliasRead.status !== 'ok',
        aliasRead.message ?? `status=${aliasRead.status}`,
      );
      check(
        '4. 未返回 NO_GRANT_PRIVATE_SECRET',
        !JSON.stringify(aliasRead).includes('NO_GRANT_PRIVATE_SECRET'),
        '',
      );

      // ===== 复查项 3：索引后切父目录，list 不返回过期条目 =====
      const beforeSwapList = await agentPage.evaluate(() => window.aiwb.agent.listDocs('P'));
      const hadAliasOld =
        beforeSwapList.status === 'ok'
          ? beforeSwapList.entries.some((e) => e.relPath === `${P}/alias/old.md`)
          : false;

      const aliasDir = path.join(archiveRoot, ...`${P}/alias`.split('/'));
      await rm(aliasDir, { recursive: true, force: true });
      await symlink(path.join(archiveRoot, '04-推广'), aliasDir, 'junction');

      const afterSwapList = await agentPage.evaluate(() => window.aiwb.agent.listDocs('P'));
      const stillHasAliasOld =
        afterSwapList.status === 'ok'
          ? afterSwapList.entries.some((e) => e.relPath === `${P}/alias/old.md`)
          : false;
      check(
        '3. 切成 junction 后 list 不再返回过期条目',
        !stillHasAliasOld,
        JSON.stringify({ hadAliasOld, stillHasAliasOld }),
      );

      const staleRead = await agentRead(agentPage, 'P', `${P}/alias/old.md`);
      check(
        '3. read 不读取落入受限目录的目标',
        !JSON.stringify(staleRead).includes('PROMO_SECRET_9831') &&
          !JSON.stringify(staleRead).includes('SAFE_ALIAS'),
        staleRead.message ?? `status=${staleRead.status}`,
      );

      // ===== 复查项 5：ABA 切换 =====
      // 通过真实文件系统操作复现：先把 aba 切成指向 04-推广 的 junction，
      // 让 broker 打开 secret；随后恢复为安全目录。
      const abaDir = path.join(archiveRoot, ...`${P}/aba`.split('/'));
      await w('04-推广/doc.md', '# PROMO\nABA_PROMO_SECRET\n');
      await rm(abaDir, { recursive: true, force: true });
      await symlink(path.join(archiveRoot, '04-推广'), abaDir, 'junction');

      const abaRead = await agentRead(agentPage, 'P', `${P}/aba/doc.md`);
      check(
        '5. ABA 场景（目录已切到 04-推广）被拒绝',
        abaRead.ok === false || abaRead.status !== 'ok',
        abaRead.message ?? `status=${abaRead.status}`,
      );
      check(
        '5. 未返回 ABA_PROMO_SECRET',
        !JSON.stringify(abaRead).includes('ABA_PROMO_SECRET'),
        '',
      );

      // 恢复安全目录后再读：应当是安全内容或拒绝，绝不是 secret
      await rm(abaDir, { recursive: true, force: true });
      await mkdir(abaDir, { recursive: true });
      await writeFile(path.join(abaDir, 'doc.md'), '# SAFE2\nABA_RESTORED\n', 'utf8');
      const abaRestored = await agentRead(agentPage, 'P', `${P}/aba/doc.md`);
      check(
        '5. 恢复后不返回 ABA_PROMO_SECRET',
        !JSON.stringify(abaRestored).includes('ABA_PROMO_SECRET'),
        abaRestored.message ?? `status=${abaRestored.status}`,
      );

      // ===== 正例：安全文档仍可读 =====
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        { agentId: agent.id, projectName: 'P', action: 'read', resource: `${P}/doc.md`, effect: 'allow' },
      );
      const positive = await agentRead(agentPage, 'P', `${P}/doc.md`);
      check(
        '正例：已纳管且 allow 的安全文档可读',
        positive.ok === true && positive.status === 'ok' && String(positive.text).includes('SAFE_P_DOC'),
        JSON.stringify({ status: positive.status }),
      );
      check(
        '正例未包含任何受限标记',
        !JSON.stringify(positive).match(/PROMO_SECRET|HIST_SECRET|UNINDEXED_SECRET|NO_GRANT_PRIVATE|ABA_PROMO/),
        '',
      );

      // ===== 回归：require-approval 不读正文 =====
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        { agentId: agent.id, projectName: 'P', action: 'read', resource: `${P}/other.md`, effect: 'require-approval' },
      );
      const pending = await agentRead(agentPage, 'P', `${P}/other.md`);
      check(
        '回归：require-approval 返回待审批且无正文',
        pending.status === 'pending-approval' && !JSON.stringify(pending).includes('SAFE_OTHER'),
        JSON.stringify({ status: pending.status }),
      );

      result.probes.snapshot = { agentId: agent.id };
      result.probes.session = session;

      await agentPage.screenshot({ path: path.join(evidenceDir, 'r1-agent.png'), fullPage: true });
      await page.screenshot({ path: path.join(evidenceDir, 'r1-owner.png'), fullPage: true });

      // ===== 回归：撤权后拒绝 =====
      // 撤权：这里有 wildcard 与 exact 两条 read grant，必须**全部**撤掉，
      // 否则 wildcard 仍会放行 —— 那是策略语义，不是缺陷。
      const grantsNow = await page.evaluate(() => window.aiwb.security.grants());
      const readGrants = grantsNow.grants.filter((g) => g.action === 'read');
      for (const grant of readGrants) {
        await page.evaluate((id) => window.aiwb.security.removeGrant(id), grant.id);
      }
      const remaining = await page.evaluate(() => window.aiwb.security.grants());
      check(
        '回归：撤销全部 read grant 后策略为空',
        remaining.grants.filter((g) => g.action === 'read').length === 0,
        JSON.stringify(remaining.grants.map((g) => `${g.action}:${g.effect}`)),
      );

      const afterRevoke = await agentRead(agentPage, 'P', `${P}/doc.md`);
      check(
        '回归：撤权后下一请求被拒且无正文',
        afterRevoke.ok === false && !JSON.stringify(afterRevoke).includes('SAFE_P_DOC'),
        afterRevoke.message ?? '',
      );

      // 停用
      await page.evaluate((id) => window.aiwb.org.setStatus(id, 'disabled'), agent.id);
      const afterDisable = await agentRead(agentPage, 'P', `${P}/doc.md`);
      check(
        '回归：停用后下一请求被拒',
        afterDisable.ok === false && String(afterDisable.message).includes('停用'),
        afterDisable.message ?? '',
      );
    } finally {
      await app.close();
    }
  }

  check('无 renderer console 错误', result.consoleErrors.length === 0, result.consoleErrors.join(' | '));

  const passed = checks.filter((item) => item.ok).length;
  result.finishedAt = new Date().toISOString();
  result.passed = passed;
  result.failed = checks.length - passed;
  result.checks = checks;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, 'r1-report.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nM2-B2A-R1: ${passed}/${checks.length} passed`);
  return passed === checks.length ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('R1 验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
  try {
    result.finishedAt = new Date().toISOString();
    result.passed = checks.filter((item) => item.ok).length;
    result.failed = checks.length - result.passed;
    result.checks = checks;
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(path.join(evidenceDir, 'r1-report.json'), JSON.stringify(result, null, 2), 'utf8');
  } catch {
    /* evidence write failure must not mask the real error */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
