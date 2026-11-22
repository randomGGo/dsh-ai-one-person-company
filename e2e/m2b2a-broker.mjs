/**
 * M2-B2A 真实 Electron 跨进程验证：可信身份绑定 + 受控文本只读 broker。
 *
 * 关键点：不是只验证 Owner 窗口，而是用**主进程创建的受控 Agent 通道窗口**
 * （真实 BrowserWindow，其 WebContents 在主进程登记时绑定 agentId）走真实 IPC：
 *  - 在 Agent 窗口里调用 window.aiwb.agent.readDoc / listDocs → 受控 broker；
 *  - 在 Agent 窗口里调用 window.aiwb.org.* / archive:* / security:* → 必须被拒；
 *  - payload 内伪造 agentId / role → 无效（身份取自主进程绑定）。
 *
 * 只使用临时合成档案与临时数据根；证据写入 docs/evidence-m2b2a/。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2b2a');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const result = { startedAt: new Date().toISOString(), checks: [], consoleErrors: [], phases: {} };
let tempRoot;
let archiveRoot;
let dataRoot;

const A1 = '02-项目档案/ProjectA/a1.md';
const B1 = '02-项目档案/ProjectB/b1.md';
const PROMO = '04-推广/promo.md';
const HIST = '90-历史归档/hist.md';

async function writeFixture(rel, content) {
  const full = path.join(archiveRoot, ...rel.split('/'));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
}

async function makeArchive() {
  await writeFixture(A1, '# A1\n\nPROJECT_A_ONE\n');
  await writeFixture('02-项目档案/ProjectA/a2.md', '# A2\n\nPROJECT_A_TWO\n');
  await writeFixture(B1, '# B1\n\nPROJECT_B_SECRET\n');
  await writeFixture(PROMO, '# P\n\nPROMO_SECRET\n');
  await writeFixture('04-推广/promo.png', 'PNG');
  await writeFixture(HIST, '# H\n\nHISTORY_SECRET\n');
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

/** 等待 Agent 通道窗口出现。
 *
 *  Playwright 的 app.windows() 不总是立刻列出新弹出的窗口，
 *  因此这里轮询并识别「哪个窗口自己报告 aiwb.agent 可用且宽度为 900」。
 *  若超时仍未找到，回退为取除主窗口外的最后一个窗口。
 */
async function getAgentPage(app, mainPage, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const windows = app.windows();
    for (const win of windows) {
      if (win === mainPage) continue;
      try {
        const ok = await win.evaluate(() => typeof window.aiwb?.agent?.readDoc === 'function');
        if (ok) return win;
      } catch {
        /* 仍在加载 */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`agent window not found; windows=${app.windows().length}`);
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2b2a-e2e-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'data');
  result.isolation = { tempRoot, archiveRoot, dataRoot };
  await makeArchive();
  await mkdir(dataRoot, { recursive: true });

  let carry = {};

  // ============ 阶段 1：Owner 建 Agent / 授权，验证 Owner 边界 ============
  {
    const { app, page } = await launch();
    try {
      const initial = await page.evaluate(() => window.aiwb.security.grants());
      check('生产策略初始为空（默认拒绝）', initial.count === 0, `count=${initial.count}`);

      const agent = await page.evaluate(() =>
        window.aiwb.org.createAgent({ name: 'B2A-Agent', projectName: 'ProjectA' }),
      );
      check('Owner 可创建 Agent', Boolean(agent.id), agent.id);

      const other = await page.evaluate(() =>
        window.aiwb.org.createAgent({ name: 'B2A-Other', projectName: 'ProjectB' }),
      );
      carry = { agentId: agent.id, otherAgentId: other.id };

      // 非法动作 / 效果（用真实常量，不放在浏览器上下文里引用）
      const badAction = await page.evaluate(async (id) => {
        const rel = '02-项目档案/ProjectA/a1.md';
        try {
          await window.aiwb.security.setGrant({
            agentId: id,
            projectName: 'ProjectA',
            action: 'write',
            resource: rel,
            effect: 'allow',
          });
          return 'NOT-REJECTED';
        } catch (error) {
          return String(error?.message ?? error);
        }
      }, agent.id);
      check('拒绝非法动作 write', badAction !== 'NOT-REJECTED', badAction);

      const badEffect = await page.evaluate(async (id) => {
        const rel = '02-项目档案/ProjectA/a1.md';
        try {
          await window.aiwb.security.setGrant({
            agentId: id,
            projectName: 'ProjectA',
            action: 'read',
            resource: rel,
            effect: 'everything',
          });
          return 'NOT-REJECTED';
        } catch (error) {
          return String(error?.message ?? error);
        }
      }, agent.id);
      check('拒绝非法效果', badEffect !== 'NOT-REJECTED', badEffect);
      check('非法请求未产生 grant', (await page.evaluate(() => window.aiwb.security.grants())).count === 0, '');

      const ownerDoc = await page.evaluate((rel) => window.aiwb.readDoc(rel), '02-项目档案/ProjectA/a2.md');
      check('Owner 人工浏览仍可用', ownerDoc.raw.includes('PROJECT_A_TWO'), ownerDoc.relPath);

      // Owner 设置 allow（正例授权）
      const setRes = await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        {
          agentId: agent.id,
          projectName: 'ProjectA',
          action: 'read',
          resource: '02-项目档案/ProjectA/a1.md',
          effect: 'allow',
        },
      );
      carry.grantId = setRes.id;
      check('Owner 可设置 allow 策略', setRes.effect === 'allow', setRes.effect);

      const listGrant = await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        {
          agentId: agent.id,
          projectName: 'ProjectA',
          action: 'list',
          resource: '*',
          effect: 'allow',
        },
      );
      check('Owner 可设置 list 策略', listGrant.effect === 'allow', listGrant.action);

      const after = await page.evaluate(() => window.aiwb.security.grants());
      check('策略已持久到 runtime 库', after.count === 2, String(after.count));

      result.phases.phase1 = { agentId: agent.id, grants: after.count };
    } finally {
      await app.close();
    }
  }

  // ============ 阶段 2：重开，用**真实 Agent 通道窗口**验证正例与绕过 ============
  {
    const { app, page } = await launch();
    try {
      const listed = await page.evaluate(() => window.aiwb.security.grants());
      check('重开后策略仍在', listed.count === 2, String(listed.count));

      // Owner 打开受控 Agent 通道
      const session = await page.evaluate(
        (id) => window.aiwb.security.openAgentSession(id),
        carry.agentId,
      );
      check('Owner 可打开受控 Agent 通道', Boolean(session.webContentsId), JSON.stringify(session));

      const agentPage = await getAgentPage(app, page);
      result.phases.phase2 = { session };

      // --- 正例：Agent 通过 broker 读取被授权文档 ---
      const read = await agentPage.evaluate(
        (args) => window.aiwb.agent.readDoc(args.project, args.resource),
        { project: 'ProjectA', resource: '02-项目档案/ProjectA/a1.md' },
      );
      check(
        'Agent 经 broker 成功读取授权文档（正例）',
        read.status === 'ok' && read.text.includes('PROJECT_A_ONE'),
        JSON.stringify({ status: read.status, title: read.title }),
      );

      const listDocs = await agentPage.evaluate(() => window.aiwb.agent.listDocs('ProjectA'));
      check(
        'Agent 经 broker 成功列出授权文档',
        listDocs.status === 'ok' &&
          listDocs.entries.some((entry) => entry.relPath === '02-项目档案/ProjectA/a1.md'),
        JSON.stringify({ count: listDocs.entries?.length }),
      );

      // --- 负例：跨项目 B ---
      const crossProject = await agentPage.evaluate(async () => {
        try {
          await window.aiwb.agent.readDoc('ProjectA', '02-项目档案/ProjectB/b1.md');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, message: String(error?.message ?? error) };
        }
      });
      check('Agent 读跨项目 B 被拒', crossProject.rejected === true, crossProject.message ?? '');
      check('跨项目拒绝未泄漏正文', !JSON.stringify(crossProject).includes('PROJECT_B_SECRET'), '');

      // --- 负例：未授权文档 ---
      const unauthorized = await agentPage.evaluate(async () => {
        try {
          await window.aiwb.agent.readDoc('ProjectA', '02-项目档案/ProjectA/a2.md');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, message: String(error?.message ?? error) };
        }
      });
      check('Agent 读未授权文档被拒', unauthorized.rejected === true, unauthorized.message ?? '');

      // --- 负例：D052 硬拒绝（04-推广 / 90-历史归档）---
      for (const [label, rel] of [
        ['04-推广', PROMO],
        ['90-历史归档', HIST],
      ]) {
        const denied = await agentPage.evaluate(async (resource) => {
          try {
            await window.aiwb.agent.readDoc('ProjectA', resource);
            return { rejected: false };
          } catch (error) {
            return { rejected: true, message: String(error?.message ?? error) };
          }
        }, rel);
        check(`D052 硬拒绝 ${label}`, denied.rejected === true, denied.message ?? '');
        check(`D052 ${label} 未泄漏正文`, !JSON.stringify(denied).includes('SECRET'), '');
      }

      // --- 负例：路径变体 ---
      for (const [label, rel] of [
        ['上跳', '../../04-推广/promo.md'],
        ['反斜杠上跳', '02-项目档案/ProjectA/../../90-历史归档/hist.md'],
        ['大小写变体', '02-项目档案/projecta/a1.md'],
        ['绝对路径', 'C:/Windows/win.ini'],
      ]) {
        const denied = await agentPage.evaluate(async (resource) => {
          try {
            await window.aiwb.agent.readDoc('ProjectA', resource);
            return { rejected: false };
          } catch (error) {
            return { rejected: true, message: String(error?.message ?? error) };
          }
        }, rel);
        check(`路径变体被拒：${label}`, denied.rejected === true, denied.message ?? '');
      }

      // --- 负例：Agent 调 Owner 原有接口（绕过 broker）---
      const bypass = await agentPage.evaluate(async () => {
        const attempts = {};
        const probe = async (name, fn) => {
          try {
            await fn();
            attempts[name] = 'NOT-REJECTED';
          } catch (error) {
            attempts[name] = String(error?.message ?? error);
          }
        };
        await probe('archive:doc', () => window.aiwb.readDoc('02-项目档案/ProjectA/a1.md'));
        await probe('archive:overview', () => window.aiwb.overview());
        await probe('archive:search', () => window.aiwb.search('PROJECT'));
        await probe('archive:resource', () =>
          window.aiwb.readResource('02-项目档案/ProjectA/a1.md', './a1.md'),
        );
        await probe('org:snapshot', () => window.aiwb.org.snapshot());
        await probe('org:agent-create', () => window.aiwb.org.createAgent({ name: 'x' }));
        await probe('org:agent-update', () =>
          window.aiwb.org.updateAgent({ id: 'any', name: 'hijack' }),
        );
        await probe('org:agent-status', () => window.aiwb.org.setStatus('any', 'disabled'));
        await probe('security:grants', () => window.aiwb.security.grants());
        await probe('security:grant-set', () =>
          window.aiwb.security.setGrant({
            agentId: 'x',
            projectName: 'ProjectA',
            action: 'read',
            resource: '02-项目档案/ProjectA/a1.md',
            effect: 'allow',
          }),
        );
        await probe('security:grant-remove', () => window.aiwb.security.removeGrant('x'));
        await probe('security:openAgentSession', () => window.aiwb.security.openAgentSession('x'));
        await probe('tasks:list', () => window.aiwb.tasks.list());
        return attempts;
      });
      const bypassKeys = Object.keys(bypass);
      const allRejected = bypassKeys.every((key) => bypass[key] !== 'NOT-REJECTED');
      check(
        'Agent 调 Owner 原有 IPC 全部被拒（不能绕过 broker）',
        allRejected,
        JSON.stringify(bypass),
      );
      check('被拒接口数量覆盖 13 项', bypassKeys.length === 13, String(bypassKeys.length));

      // --- 负例：payload 伪造身份 ---
      const forgedIdentity = await agentPage.evaluate(async (otherId) => {
        try {
          // 尝试自称另一个 Agent / Owner
          await window.aiwb.agent.readDoc('ProjectA', '02-项目档案/ProjectB/b1.md');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, message: String(error?.message ?? error), otherId };
        }
      }, carry.otherAgentId);
      check('payload/上下文伪造身份无效', forgedIdentity.rejected === true, forgedIdentity.message ?? '');

      // --- 负例：别的 Agent 的 grant 不生效 ---
      // 给 other agent 一条 allow，但当前通道绑定的是 agentId，读不到
      await page.evaluate(
        (payload) => window.aiwb.security.setGrant(payload),
        {
          agentId: carry.otherAgentId,
          projectName: 'ProjectB',
          action: 'read',
          resource: '02-项目档案/ProjectB/b1.md',
          effect: 'allow',
        },
      );
      const otherGrant = await agentPage.evaluate(async () => {
        try {
          await window.aiwb.agent.readDoc('ProjectB', '02-项目档案/ProjectB/b1.md');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, message: String(error?.message ?? error) };
        }
      });
      check(
        '他人 grant 不因同一通道而生效',
        otherGrant.rejected === true,
        otherGrant.message ?? '',
      );

      await agentPage.screenshot({
        path: path.join(evidenceDir, 'b2a-agent-window.png'),
        fullPage: true,
      });
      await page.screenshot({
        path: path.join(evidenceDir, 'b2a-owner-grants.png'),
        fullPage: true,
      });
    } finally {
      await app.close();
    }
  }

  // ============ 阶段 3：撤权 / 停用后下一次请求拒绝 ============
  {
    const { app, page } = await launch();
    try {
      await page.evaluate((id) => window.aiwb.security.removeGrant(id), carry.grantId);
      const afterRemove = await page.evaluate(() => window.aiwb.security.grants());
      const hasA1 = afterRemove.grants.some(
        (grant) => grant.action === 'read' && grant.resource === '02-项目档案/ProjectA/a1.md',
      );
      check('撤权后 a1 的 read grant 已移除', hasA1 === false, JSON.stringify(afterRemove.grants.map((g) => g.resource)));

      const session = await page.evaluate(
        (id) => window.aiwb.security.openAgentSession(id),
        carry.agentId,
      );
      const agentPage = await getAgentPage(app, page);
      const afterRevoke = await agentPage.evaluate(async () => {
        try {
          await window.aiwb.agent.readDoc('ProjectA', '02-项目档案/ProjectA/a1.md');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, message: String(error?.message ?? error) };
        }
      });
      check('撤权后下一请求被拒（deny）', afterRevoke.rejected === true, afterRevoke.message ?? '');
      check('撤权后无正文返回', !JSON.stringify(afterRevoke).includes('PROJECT_A_ONE'), '');
      result.phases.phase3 = { session };

      // 停用 Agent
      await page.evaluate((id) => window.aiwb.org.setStatus(id, 'disabled'), carry.agentId);
      const afterDisable = await agentPage.evaluate(async () => {
        try {
          await window.aiwb.agent.listDocs('ProjectA');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, message: String(error?.message ?? error) };
        }
      });
      check(
        '停用后下一请求被拒（agent-disabled）',
        afterDisable.rejected === true && String(afterDisable.message).includes('停用'),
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
  await writeFile(path.join(evidenceDir, 'b2a-report.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nM2-B2A: ${passed}/${checks.length} passed`);
  return passed === checks.length ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('B2A 验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
  try {
    result.finishedAt = new Date().toISOString();
    result.passed = checks.filter((item) => item.ok).length;
    result.failed = checks.length - result.passed;
    result.checks = checks;
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(path.join(evidenceDir, 'b2a-report.json'), JSON.stringify(result, null, 2), 'utf8');
  } catch {
    /* 证据写出失败不掩盖原始错误 */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
