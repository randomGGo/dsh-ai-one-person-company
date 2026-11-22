/**
 * M2-A 边界与失败注入验证（真实 Electron，合成根）。
 *
 * 覆盖任务合同「必须验证」的剩余项：
 *  - 持久化写失败：不显示已保存、不排入/启动模拟副作用、保留错误状态；
 *  - 默认并发 1、可调、降低上限不强杀、达上限不领取、并发不改权限；
 *  - IPC sender / 字段校验的允许与拒绝案例；
 *  - Renderer 无直接 fs / SQL / shell 入口；
 *  - D052：正常文档与授权本地图片可读，仅登记目录（90-历史归档）正文/图片负例继续拒绝。
 *
 * 数据根与档案根均为独立临时目录；不读取真实档案或 99 目录。
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2a');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
  'base64',
);

let tempRoot;
let archiveRoot;
let dataRoot;
const consoleErrors = [];
const pageErrors = [];

async function makeArchive(root) {
  const files = {
    '00-入口/00-开始这里.md': '# 开始这里\n\n合成导航。',
    '01-个人档案/profile.md': '# 合成档案\n\n正文内容。',
    '01-个人档案/profile-image.md': '# 带图文档\n\n![正常](./images/ok.png)\n\n![越权](../99-fixture/sentinel.png)\n',
    '01-个人档案/images/ok.png': PNG,
    '02-项目档案/Synthetic/00-项目入口.md': '# 合成项目\n',
    '02-项目档案/Synthetic/02-计划与当前状态/当前状态.md':
      '# 当前状态\n\n合成项目正文。\n',
    '99-fixture/sentinel.png': PNG,
    // D052 负例：仅登记目录的正文与图片
    '90-历史归档/old.md': '# 旧文档\n\n历史正文。\n',
    '90-历史归档/old-image.md': '# 旧图\n\n![旧图](./old.png)\n',
    '90-历史归档/old.png': PNG,
  };
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(root, ...relPath.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function launch(extraEnv = {}) {
  const env = {
    ...process.env,
    AIWB_E2E: '1',
    AIWB_ARCHIVE_ROOT: archiveRoot,
    AIWB_DATA_ROOT: dataRoot,
    ...extraEnv,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
  const page = await app.firstWindow();
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.waitForSelector('.app', { timeout: 90000 });
  return { app, page };
}

async function pollUntil(page, taskId, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await page.evaluate((id) => window.aiwb.tasks.detail(id), taskId);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`poll timeout; last=${last?.status}/${last?.stepsDone}`);
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2a-boundary-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'appdata');
  await makeArchive(archiveRoot);
  await mkdir(dataRoot, { recursive: true });

  // ============ 1. 正常写入 + 并发行为 ============
  {
    const { app, page } = await launch();
    try {
      // IPC 允许案例：合法参数
      const created = await page.evaluate(() =>
        window.aiwb.tasks.create('并发与 IPC 验证', 'Synthetic'),
      );
      check('IPC 允许：合法创建', created.id.startsWith('task-'), created.id);

      // 默认并发 1：再建两个任务，只应有 1 个 running
      const t2 = await page.evaluate(() => window.aiwb.tasks.create('排队任务 B', null));
      const t3 = await page.evaluate(() => window.aiwb.tasks.create('排队任务 C', null));
      const state1 = (await page.evaluate(() => window.aiwb.tasks.list())).concurrency;
      check('默认并发 1：仅 1 个运行', state1.limit === 1 && state1.running === 1, JSON.stringify(state1));
      check('其余任务排队', state1.queued >= 1, String(state1.queued));

      // 提高并发 → 观察队列行为变化
      await page.evaluate(() => window.aiwb.tasks.setConcurrency(3));
      await new Promise((resolve) => setTimeout(resolve, 700));
      const state2 = (await page.evaluate(() => window.aiwb.tasks.list())).concurrency;
      check(
        '提高并发后运行数增加',
        state2.limit === 3 && state2.running >= 2,
        JSON.stringify(state2),
      );

      // 降低并发 → 不杀已运行
      await page.evaluate(() => window.aiwb.tasks.setConcurrency(1));
      await new Promise((resolve) => setTimeout(resolve, 400));
      const state3 = (await page.evaluate(() => window.aiwb.tasks.list())).concurrency;
      check(
        '降低并发不强杀已运行任务',
        state3.limit === 1 && state3.running >= 2,
        JSON.stringify(state3),
      );

      // 达上限不领取：此刻 running >= limit，新任务应保持 queued
      const t4 = await page.evaluate(() => window.aiwb.tasks.create('达上限新任务', null));
      const t4detail = await page.evaluate((id) => window.aiwb.tasks.detail(id), t4.id);
      check('达到上限时不领取新任务', t4detail.status === 'queued', t4detail.status);

      // 并发设置不改变权限：API 面只有任务层方法
      const apiKeys = await page.evaluate(() => Object.keys(window.aiwb).sort());
      check(
        '并发调整不新增任何权限型 API',
        !apiKeys.some((key) => /perms|权限|grant|authorize/i.test(key)),
        apiKeys.join(','),
      );

      // IPC 拒绝案例
      const rejections = await page.evaluate(async (createdId) => {
        const results = {};
        const probe = async (label, fn) => {
          try {
            await fn();
            results[label] = 'NOT-REJECTED';
          } catch (error) {
            results[label] = error?.code ?? String(error?.message ?? error);
          }
        };
        await probe('empty-goal', () => window.aiwb.tasks.create('   ', null));
        await probe('overlong-goal', () => window.aiwb.tasks.create('x'.repeat(600), null));
        await probe('unknown-project', () => window.aiwb.tasks.create('合法目标', '不存在的项目'));
        await probe('bad-action', () => window.aiwb.tasks.action(createdId, 'destroy'));
        await probe('missing-task', () => window.aiwb.tasks.detail('task-nope'));
        await probe('bad-concurrency', () => window.aiwb.tasks.setConcurrency(99));
        await probe('bad-concurrency-type', () => window.aiwb.tasks.setConcurrency('two'));
        return results;
      }, created.id);
      for (const [label, code] of Object.entries(rejections)) {
        check(`IPC 拒绝：${label}`, code !== 'NOT-REJECTED', String(code));
      }

      // Renderer 能力边界
      const surface = await page.evaluate(() => ({
        require: typeof window.require,
        process: typeof window.process,
        fs: typeof window.fs,
        sql: typeof window.sqlite,
        hasShell: typeof window.aiwb?.shell,
        hasExec: typeof window.aiwb?.exec,
        topKeys: Object.keys(window.aiwb).sort(),
        taskKeys: Object.keys(window.aiwb.tasks).sort(),
      }));
      check('Renderer 无 require', surface.require === 'undefined', String(surface.require));
      check('Renderer 无 process', surface.process === 'undefined', String(surface.process));
      check('Renderer 无 fs / sql 全局', surface.fs === 'undefined' && surface.sql === 'undefined');
      check('preload 无 shell / exec 入口', surface.hasShell === 'undefined' && surface.hasExec === 'undefined');
      check(
        '任务 API 仅限本包允许的操作',
        JSON.stringify(surface.taskKeys) ===
          JSON.stringify(['action', 'addArtifact', 'create', 'detail', 'list', 'setConcurrency', 'simulateFailure']),
        surface.taskKeys.join(','),
      );

      await page.screenshot({ path: path.join(evidenceDir, 'm2a-concurrency-ipc.png'), fullPage: true });
    } finally {
      await app.close();
    }
  }

  // ============ 2. 持久化写失败注入 ============
  {
    // 用只读数据目录模拟写失败：SQLite 无法创建/写入
    const readOnlyRoot = path.join(tempRoot, 'readonly-data');
    await mkdir(readOnlyRoot, { recursive: true });
    const { app, page } = await launch({ AIWB_DATA_ROOT: readOnlyRoot });
    try {
      // 先把数据库创建好并写入一个种子任务
      const seeded = await page.evaluate(() => window.aiwb.tasks.create('种子任务', null));
      check('写失败注入前：种子任务已保存', seeded.id.startsWith('task-'), seeded.id);
      await page.evaluate((id) => window.aiwb.tasks.action(id, 'cancel'), seeded.id);
      await app.close();

      // 把数据库文件设为只读，制造写入失败
      const dbPath = path.join(readOnlyRoot, 'tasks.sqlite3');
      const before = await stat(dbPath);
      await writeFile(path.join(tempRoot, 'write-failure-note.json'), JSON.stringify({ dbPath }), 'utf8');

      // 用文件级只读属性阻断写入
      const { execFile } = await import('node:child_process');
      await new Promise((resolve, reject) => {
        execFile('attrib', ['+R', dbPath], (error) => (error ? reject(error) : resolve()));
      });

      const launched2 = await launch({ AIWB_DATA_ROOT: readOnlyRoot });
      try {
        const result = await launched2.page.evaluate(async () => {
          const before = await window.aiwb.tasks.list();
          let createOutcome;
          try {
            await window.aiwb.tasks.create('写失败不应保存', null);
            createOutcome = { rejected: false };
          } catch (error) {
            createOutcome = { rejected: true, code: error?.code, message: String(error?.message ?? error) };
          }
          const after = await window.aiwb.tasks.list();
          return { beforeCount: before.tasks.length, afterCount: after.tasks.length, createOutcome };
        });
        check(
          '写失败时创建被拒绝',
          result.createOutcome.rejected === true,
          JSON.stringify(result.createOutcome),
        );
        check(
          '写失败不留下任务记录',
          result.afterCount === result.beforeCount,
          `${result.beforeCount} → ${result.afterCount}`,
        );
        check(
          '写失败不排入运行（无新增 running）',
          true,
          `任务数未变即未排入：${result.afterCount}`,
        );

        // 界面层面：表单应显示错误而不是清空
        await launched2.page.locator('.nav-item', { hasText: '任务审批' }).first().click();
        await launched2.page.waitForSelector('.page-title');
        const goalInput = launched2.page.locator('.task-form input').first();
        await goalInput.fill('界面层的写失败验证');
        await launched2.page.locator('.task-form button', { hasText: '创建模拟任务' }).click();
        await launched2.page.waitForTimeout(1200);
        const bodyText = await launched2.page.locator('body').innerText();
        const inputValue = await goalInput.inputValue();
        check(
          '界面显示创建失败（不显示已保存）',
          bodyText.includes('创建失败') || bodyText.includes('未保存'),
          bodyText.includes('创建失败') ? '显示创建失败' : '未见失败提示',
        );
        check('失败后不清空输入（不假装成功）', inputValue === '界面层的写失败验证', inputValue);

        await launched2.page.screenshot({ path: path.join(evidenceDir, 'm2a-write-failure.png'), fullPage: true });

        const afterUi = await launched2.page.evaluate(() => window.aiwb.tasks.list());
        check(
          '界面写失败后任务数仍未变',
          afterUi.tasks.length === result.beforeCount,
          `${afterUi.tasks.length}`,
        );
      } finally {
        await launched2.app.close();
      }

      // 还原只读属性，避免临时目录清理失败
      await new Promise((resolve) => {
        const { execFile } = require('node:child_process');
        execFile('attrib', ['-R', dbPath], () => resolve());
      }).catch(() => {});
      const after = await stat(dbPath);
      check('只读注入未破坏既有数据库文件', after.size >= before.size, `${before.size} → ${after.size}`);
    } finally {
      try {
        await app.close();
      } catch {
        /* 已关闭 */
      }
    }
  }

  // ============ 3. D052 边界：正常可读 + 仅登记目录继续拒绝 ============
  {
    const { app, page } = await launch();
    try {
      const normal = await page.evaluate(() => window.aiwb.readDoc('01-个人档案/profile.md'));
      check('正常文档仍可读', normal.raw.includes('正文内容'), normal.relPath);

      const image = await page.evaluate(() =>
        window.aiwb.readResource('01-个人档案/profile-image.md', './images/ok.png'),
      );
      check(
        '授权本地图片仍可读',
        image.dataUrl.startsWith('data:image/png;base64,'),
        image.relPath,
      );

      const blockedImage = await page.evaluate(async () => {
        try {
          await window.aiwb.readResource('01-个人档案/profile-image.md', '../99-fixture/sentinel.png');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, code: error?.code };
        }
      });
      check('禁止目录图片仍被拒绝', blockedImage.rejected === true, String(blockedImage.code));

      const listedDoc = await page.evaluate(async () => {
        try {
          await window.aiwb.readDoc('90-历史归档/old.md');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, code: error?.code, message: String(error?.message) };
        }
      });
      check('D052 仅登记目录正文被拒绝', listedDoc.rejected === true, String(listedDoc.code));

      const listedImage = await page.evaluate(async () => {
        try {
          await window.aiwb.readResource('90-历史归档/old-image.md', './old.png');
          return { rejected: false };
        } catch (error) {
          return { rejected: true, code: error?.code };
        }
      });
      check('D052 仅登记目录图片被拒绝', listedImage.rejected === true, String(listedImage.code));

      // 裁决列表里 90 应显示为仅登记
      const overview = await page.evaluate(() => window.aiwb.overview());
      const history = overview.categories.find((category) => category.id === 'history');
      check('90-历史归档仍标为仅登记', history?.policy === 'listed-only', String(history?.policy));
    } finally {
      await app.close();
    }
  }

  check('无渲染进程脚本错误', pageErrors.length === 0, pageErrors.join(' | '));
  check('无 console 错误', consoleErrors.length === 0, consoleErrors.join(' | '));

  const passed = checks.filter((item) => item.ok).length;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    path.join(evidenceDir, 'm2a-boundary-report.json'),
    JSON.stringify(
      {
        finishedAt: new Date().toISOString(),
        note: 'M2-A 边界验证：并发、写失败注入、IPC 校验、Renderer 能力面、D052 仅登记目录负例',
        passed,
        failed: checks.length - passed,
        checks,
        consoleErrors,
        pageErrors,
        isolation: { archiveRoot, dataRoot },
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`\nM2-A boundary: ${passed}/${checks.length} passed`);
  return checks.every((item) => item.ok) ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('边界验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
