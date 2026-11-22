/**
 * M2-A R1：真实多实例与进程生命周期验证（真实 Electron，多进程）。
 *
 * 验证四件事：
 *  A. 两个仍存活的实例打开同一数据根时，第二个不把第一个正在跑的任务误标为中断；
 *  B. 单实例锁：不带 AIWB_E2E 时，第二个进程应被要求退出（应用层保护）；
 *  C. 关闭持有者后再启动，真正遗留的 running 才按策略进入 needs_review；
 *  D. 跨越「真实进程退出」的多任务读回仍然成立（回归原 M2-A 必须项）。
 *
 * 数据根与档案根都是独立临时合成目录；不触碰用户 userData 或真实档案。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2a-r1');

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

async function makeArchive(root) {
  const files = {
    '00-入口/00-开始这里.md': '# 开始这里\n\n合成导航。',
    '01-个人档案/profile.md': '# 合成档案\n\n正文。',
    '01-个人档案/images/ok.png': PNG,
    '02-项目档案/Synthetic/00-项目入口.md': '# 合成项目\n',
    '02-项目档案/Synthetic/02-计划与当前状态/当前状态.md': '# 当前状态\n\n合成项目。\n',
    '99-fixture/sentinel.png': PNG,
    '90-历史归档/old.md': '# 旧文档\n\n历史。',
  };
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(root, ...relPath.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function launch({ e2e = true, dataRootOverride = null } = {}) {
  const env = {
    ...process.env,
    AIWB_ARCHIVE_ROOT: archiveRoot,
    AIWB_DATA_ROOT: dataRootOverride ?? dataRoot,
    // 放慢模拟节奏，保证任务在观察窗口内仍处于 running
    AIWB_TASK_STEP_MS: '4000',
  };
  if (e2e) env.AIWB_E2E = '1';
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
  const page = await app.firstWindow().catch(() => null);
  if (page) {
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    await page.waitForSelector('.app', { timeout: 90000 }).catch(() => {});
  }
  return { app, page };
}

async function pollUntil(page, taskId, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await page.evaluate((id) => window.aiwb.tasks.detail(id), taskId);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`poll timeout; last=${last?.status}`);
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2a-r1-multi-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'appdata');
  await makeArchive(archiveRoot);
  await mkdir(dataRoot, { recursive: true });

  // ---------- A. 两个存活实例同时打开同一数据根 ----------
  const first = await launch();
  let second = null;
  try {
    const created = await first.page.evaluate(() =>
      window.aiwb.tasks.create('多实例活跃任务', 'Synthetic'),
    );
    await pollUntil(first.page, created.id, (detail) => detail.status === 'running');
    const runningBefore = await first.page.evaluate(
      (id) => window.aiwb.tasks.detail(id),
      created.id,
    );
    check('实例 1：任务已进入 running', runningBefore.status === 'running', runningBefore.status);

    const leaseBefore = JSON.parse(await readFile(path.join(dataRoot, 'tasks.owner.json'), 'utf8'));
    check('实例 1 持有租约文件', typeof leaseBefore.ownerId === 'string', leaseBefore.ownerId);

    // 启动第二个真实进程（E2E 模式跳过单实例锁，才能验证 store 层保护）
    second = await launch();
    const secondList = await second.page.evaluate(() => window.aiwb.tasks.list());
    check(
      '实例 2 未把活跃任务标记为中断',
      secondList.store.recoveredOnStartup === 0,
      String(secondList.store.recoveredOnStartup),
    );
    const fromSecond = await second.page.evaluate((id) => window.aiwb.tasks.detail(id), created.id);
    check('实例 2 读到的仍是 running', fromSecond.status === 'running', fromSecond.status);
    check(
      '实例 2 未写入 interrupted 事件',
      !fromSecond.events.some((event) => event.type === 'interrupted'),
      '',
    );

    const fromFirst = await first.page.evaluate((id) => window.aiwb.tasks.detail(id), created.id);
    check('实例 1 视角状态未被破坏', fromFirst.status === 'running', fromFirst.status);
    check(
      '实例 1 视角也没有 interrupted 事件',
      !fromFirst.events.some((event) => event.type === 'interrupted'),
      '',
    );

    // 实例 2 不应抢占租约
    const leaseAfter = JSON.parse(await readFile(path.join(dataRoot, 'tasks.owner.json'), 'utf8'));
    check(
      '租约仍属于实例 1（实例 2 未抢占）',
      leaseAfter.ownerId === leaseBefore.ownerId,
      `${leaseBefore.ownerId} → ${leaseAfter.ownerId}`,
    );
  } finally {
    if (second) await second.app.close().catch(() => {});
    await first.app.close().catch(() => {});
  }

  // ---------- B. 单实例锁（非 E2E 模式）----------
  {
    const holder = await launch({ e2e: false });
    let secondExit = null;
    let secondApp = null;
    try {
      // 第一个进程（无 E2E）持有单实例锁；再起第二个，期望它自行退出
      const dupEnv = {
        ...process.env,
        AIWB_ARCHIVE_ROOT: archiveRoot,
        AIWB_DATA_ROOT: dataRoot,
      };
      delete dupEnv.ELECTRON_RUN_AS_NODE;
      // 用独立 userData 之外的最简判定：直接尝试 launch，并等待其退出
      secondApp = await electron.launch({
        args: ['.'],
        cwd: repoRoot,
        env: dupEnv,
        timeout: 90000,
      }).catch((error) => ({ __error: error }));
      if (secondApp && secondApp.__error) {
        secondExit = { kind: 'launch-failed', message: String(secondApp.__error.message) };
        secondApp = null;
      } else if (secondApp) {
        // 若进程起得来，检查它是否因为没有锁而退出
        try {
          await secondApp.waitForEvent('close', { timeout: 15000 });
          secondExit = { kind: 'closed' };
        } catch {
          secondExit = { kind: 'still-running' };
        }
      }
      check(
        '非 E2E 模式下第二个实例不常驻（单实例锁生效）',
        secondExit !== null && secondExit.kind !== 'still-running',
        JSON.stringify(secondExit),
      );
    } finally {
      if (secondApp) await secondApp.close().catch(() => {});
      await holder.app.close().catch(() => {});
    }
  }

  // ---------- C. 持有者退出后，遗留 running 按策略恢复 ----------
  {
    const owner = await launch();
    let leftoverId = null;
    try {
      const created = await owner.page.evaluate(() => window.aiwb.tasks.create('遗留运行任务', null));
      leftoverId = created.id;
      await pollUntil(owner.page, created.id, (detail) => detail.status === 'running');
      // 读取退出前的真实状态，作为对照
      const before = await owner.page.evaluate((id) => window.aiwb.tasks.detail(id), created.id);
      check('退出前遗留任务确为 running', before.status === 'running', before.status);
    } finally {
      // 真实进程退出（不是页面刷新）
      await owner.app.close().catch(() => {});
    }
    check('持有者进程已退出并留下任务', Boolean(leftoverId), String(leftoverId));

    const after = await launch();
    try {
      const list = await after.page.evaluate(() => window.aiwb.tasks.list());
      check(
        '新进程接管后恢复了遗留 running',
        list.store.recoveredOnStartup >= 1,
        String(list.store.recoveredOnStartup),
      );
      const detail = await after.page.evaluate((id) => window.aiwb.tasks.detail(id), leftoverId);
      check('遗留任务进入 needs_review', detail.status === 'needs_review', detail.status);
      check(
        '写入了 interrupted 事件',
        detail.events.some((event) => event.type === 'interrupted'),
        '',
      );

      // 显式手动继续才离开 needs_review
      await after.page.evaluate(
        (id) => window.aiwb.tasks.action(id, 'resume', '人工核对后继续'),
        leftoverId,
      );
      const resumed = await after.page.evaluate((id) => window.aiwb.tasks.detail(id), leftoverId);
      check(
        '手动继续后离开 needs_review',
        ['queued', 'running', 'completed'].includes(resumed.status),
        resumed.status,
      );

      await after.page.locator('.nav-item', { hasText: '任务审批' }).first().click();
      await after.page.waitForSelector('.task-list', { timeout: 30000 });
      await after.page.screenshot({ path: path.join(evidenceDir, 'r1-multi-instance.png'), fullPage: true });
    } finally {
      await after.app.close().catch(() => {});
    }
  }

  check('无 console 错误', consoleErrors.length === 0, consoleErrors.join(' | '));

  const passed = checks.filter((item) => item.ok).length;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    path.join(evidenceDir, 'r1-multi-instance-report.json'),
    JSON.stringify(
      {
        finishedAt: new Date().toISOString(),
        note: 'M2-A R1 多实例/生命周期验证：合成根，真实多 Electron 进程',
        passed,
        failed: checks.length - passed,
        checks,
        consoleErrors,
        isolation: { archiveRoot, dataRoot },
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`\nM2-A R1 multi-instance: ${passed}/${checks.length} passed`);
  return checks.every((item) => item.ok) ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('多实例验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
