/**
 * M2-A 跨进程持久恢复验证（真实 Electron，两次独立进程）。
 *
 * 这个脚本不能靠「页面刷新」或「同进程状态」证明持久化，因此分两阶段跑：
 *   PHASE=write  进程 1：创建任务、推进到中途、留检查点与成果、写标记文件后退出
 *   PHASE=verify 进程 2：全新进程启动，读取同一任务，核对状态/事件顺序/检查点/成果
 *
 * 数据根与档案根都用独立临时合成目录（AIWB_DATA_ROOT / AIWB_ARCHIVE_ROOT），
 * 绝不触碰用户生产数据库（%APPDATA%\ai-workbench）或真实档案。
 *
 * 用法：node e2e/m2a-boot.mjs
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

let tempRoot;
let archiveRoot;
let dataRoot;
const phase = process.argv[2] ?? 'all';

async function makeArchive(root) {
  const files = {
    '00-入口/00-开始这里.md': '# 开始这里\n\n合成导航。',
    '01-个人档案/profile.md': '# 合成档案\n\n普通正文。',
    '01-个人档案/images/ok.png': Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
      'base64',
    ),
    '02-项目档案/Synthetic/00-项目入口.md': '# 合成项目\n',
    '02-项目档案/Synthetic/02-计划与当前状态/当前状态.md':
      '---\nupdated: 2026-10-26\n---\n# 当前状态\n\n合成夹具项目。\n',
    '99-fixture/sentinel.png': Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
      'base64',
    ),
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
    // 放慢模拟节奏：4 步默认约 1.4 秒会跑完，无法制造「退出时仍在运行」的场景
    AIWB_TASK_STEP_MS: '1500',
    ...extraEnv,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 90000 });
  return { app, page };
}

const consoleErrors = [];

/**
 * 显式轮询：Playwright 的 waitForFunction 对 async 谓词返回 Promise 的处理不可靠，
 * 这里改为在 Node 侧循环读取，直到条件满足或超时。
 */
async function pollUntil(page, taskId, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await page.evaluate((id) => window.aiwb.tasks.detail(id), taskId);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`poll timeout; last status=${last?.status} stepsDone=${last?.stepsDone}`);
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2a-boot-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'appdata');
  await makeArchive(archiveRoot);
  await mkdir(dataRoot, { recursive: true });

  const stateFile = path.join(tempRoot, 'carry.json');

  // ============================ PHASE 1：写入进程 ============================
  {
    const { app, page } = await launch();
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    try {
      const info = await page.evaluate(() => window.aiwb.info());
      check('进程 1 运行在隔离档案根', info.archiveRoot === archiveRoot, info.archiveRoot);

      const list0 = await page.evaluate(() => window.aiwb.tasks.list());
      check('进程 1 数据库位于隔离数据根', list0.store.databasePath.startsWith(dataRoot), list0.store.databasePath);
      check('默认并发上限为 1', list0.concurrency.limit === 1, String(list0.concurrency.limit));
      check('进程 1 初始无任务', list0.tasks.length === 0, `${list0.tasks.length} 条`);

      // 创建任务（带项目归属）
      const created = await page.evaluate(() =>
        window.aiwb.tasks.create('跨进程持久恢复验证任务', 'Synthetic'),
      );
      check('任务创建成功', created.id.startsWith('task-'), created.id);
      check('项目归属已记录', created.projectName === 'Synthetic', String(created.projectName));
      check('任务标注模拟', created.simulated === true && created.mode === 'simulated');

      // 等自动推进至少一步（拿到检查点）再暂停
      await pollUntil(page, created.id, (detail) => detail.stepsDone >= 1 && detail.checkpointCount >= 1);
      await page.evaluate((taskId) => window.aiwb.tasks.action(taskId, 'pause', '跨进程验证暂停'), created.id);

      const paused = await page.evaluate((taskId) => window.aiwb.tasks.detail(taskId), created.id);
      check('任务已暂停', paused.status === 'paused', paused.status);
      check('暂停时已有检查点', paused.checkpointCount >= 1, String(paused.checkpointCount));
      check('暂停时步骤已有进度', paused.stepsDone >= 1, String(paused.stepsDone));
      check('暂停时事件已记录', paused.events.length >= 3, String(paused.events.length));

      // 加一条成果引用
      const withArtifact = await page.evaluate(
        (taskId) => window.aiwb.tasks.addArtifact(taskId, '跨进程成果', '这是模拟成果文本，不是文件路径'),
        created.id,
      );
      check('成果引用已保存', withArtifact.artifacts.length === 1, String(withArtifact.artifacts.length));

      // 再创建第二个任务并取消：验证取消状态跨进程不复活
      const cancelled = await page.evaluate(() => window.aiwb.tasks.create('取消后不应复活', null));
      await page.evaluate((taskId) => window.aiwb.tasks.action(taskId, 'cancel', '验证取消'), cancelled.id);
      const cancelledDetail = await page.evaluate((taskId) => window.aiwb.tasks.detail(taskId), cancelled.id);
      check('第二任务已取消', cancelledDetail.status === 'cancelled', cancelledDetail.status);

      const dbStat = await stat(list0.store.databasePath);
      check('数据库文件已落盘', dbStat.size > 0, `${dbStat.size} 字节`);

      // 截图前必须真正切到任务页，否则截图只拍到总览页、不能作为任务证据
      await page.locator('.nav-item', { hasText: '任务审批' }).first().click();
      await page.waitForSelector('.task-list', { timeout: 30000 });
      await page.locator('.task-row', { hasText: '跨进程持久恢复验证任务' }).first().click();
      await page.waitForSelector('.task-detail', { timeout: 30000 });
      const phase1Visible = await page.locator('.task-detail').innerText();
      check(
        '进程 1 截图页确为任务详情',
        phase1Visible.includes('跨进程持久恢复验证任务'),
        phase1Visible.split('\n')[0] ?? '',
      );
      await page.screenshot({ path: path.join(evidenceDir, 'm2a-phase1-before-quit.png'), fullPage: true });

      // 顺序很关键：中断场景必须放在所有耗时操作之后，建完立刻退出。
      // 否则 1500ms/步 × 4 步的模拟任务会在截图那几秒里跑完，退出时就不再有运行中状态。
      const interrupted = await page.evaluate(() => window.aiwb.tasks.create('中断后需核对', null));
      await pollUntil(
        page,
        interrupted.id,
        (detail) => detail.status === 'running',
        8000,
      );
      const interruptedNow = await page.evaluate(
        (taskId) => window.aiwb.tasks.detail(taskId),
        interrupted.id,
      );
      check(
        '退出前中断任务确实处于 running',
        interruptedNow.status === 'running',
        interruptedNow.status,
      );

      await writeFile(
        stateFile,
        JSON.stringify(
          {
            taskId: created.id,
            cancelledId: cancelled.id,
            interruptedId: interrupted.id,
            eventSeqs: paused.events.map((event) => event.seq),
            checkpointCount: paused.checkpointCount,
            stepsDone: paused.stepsDone,
            artifactLabel: '跨进程成果',
            databasePath: list0.store.databasePath,
            dataRoot,
            archiveRoot,
          },
          null,
          2,
        ),
        'utf8',
      );
    } finally {
      // 完全退出进程（不是页面刷新）
      await app.close();
    }
  }

  const carried = JSON.parse(await readFile(stateFile, 'utf8'));
  check('进程 1 已完全退出并留下状态', Boolean(carried.taskId), carried.taskId);

  // ============================ PHASE 2：验证进程 ============================
  {
    const { app, page } = await launch();
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    try {
      const list = await page.evaluate(() => window.aiwb.tasks.list());
      check('进程 2 使用同一数据库', list.store.databasePath === carried.databasePath, list.store.databasePath);
      check('进程 2 读到 3 个任务', list.tasks.length === 3, `${list.tasks.length} 条`);
      check(
        '进程 2 报告启动时发现中断任务',
        list.store.recoveredOnStartup === 1,
        String(list.store.recoveredOnStartup),
      );

      const paused = await page.evaluate((taskId) => window.aiwb.tasks.detail(taskId), carried.taskId);
      check('暂停任务跨进程仍为 paused（未自动复活）', paused.status === 'paused', paused.status);
      check('暂停原因保留', paused.pauseReason === '跨进程验证暂停', String(paused.pauseReason));
      check(
        '事件序号与进程 1 一致（顺序未变）',
        JSON.stringify(paused.events.slice(0, carried.eventSeqs.length).map((event) => event.seq)) ===
          JSON.stringify(carried.eventSeqs),
        `${paused.events.length} 条事件`,
      );
      check(
        '检查点数量不少于进程 1',
        paused.checkpointCount >= carried.checkpointCount,
        `${paused.checkpointCount} >= ${carried.checkpointCount}`,
      );
      check('步骤进度保留', paused.stepsDone === carried.stepsDone, `${paused.stepsDone}`);
      check('成果引用跨进程可读', paused.artifacts.length === 1, String(paused.artifacts.length));
      check(
        '成果内容一致',
        paused.artifacts[0]?.contentRef === '这是模拟成果文本，不是文件路径',
        String(paused.artifacts[0]?.contentRef),
      );

      const cancelled = await page.evaluate((taskId) => window.aiwb.tasks.detail(taskId), carried.cancelledId);
      check('取消任务跨进程仍为 cancelled（未自动复活）', cancelled.status === 'cancelled', cancelled.status);

      const interrupted = await page.evaluate(
        (taskId) => window.aiwb.tasks.detail(taskId),
        carried.interruptedId,
      );
      check('中断的运行任务改为 needs_review', interrupted.status === 'needs_review', interrupted.status);
      check(
        '中断事件已记录',
        interrupted.events.some((event) => event.type === 'interrupted'),
        interrupted.status,
      );

      // 手动继续：显式用户操作后才离开 needs_review
      await page.evaluate((taskId) => window.aiwb.tasks.action(taskId, 'resume', '人工核对后继续'), carried.interruptedId);
      const resumed = await page.evaluate(
        (taskId) => window.aiwb.tasks.detail(taskId),
        carried.interruptedId,
      );
      check(
        '手动继续后离开 needs_review',
        resumed.status === 'queued' || resumed.status === 'running' || resumed.status === 'completed',
        resumed.status,
      );

      await page.screenshot({ path: path.join(evidenceDir, 'm2a-phase2-after-restart.png'), fullPage: true });

      // 重启进程里也要真正打开任务页再截图
      await page.locator('.nav-item', { hasText: '任务审批' }).first().click();
      await page.waitForSelector('.task-list', { timeout: 30000 });
      await page.locator('.task-row', { hasText: '跨进程持久恢复验证任务' }).first().click();
      await page.waitForSelector('.task-detail', { timeout: 30000 });
      const shown = await page.locator('.task-list').innerText();
      check('进程 2 任务页显示全部 3 个任务', (await page.locator('.task-row').count()) === 3, '');
      check(
        '进程 2 任务页显示「已暂停」状态',
        shown.includes('已暂停'),
        shown.split('\n').slice(0, 3).join(' / '),
      );
      await page.screenshot({ path: path.join(evidenceDir, 'm2a-phase2-after-restart.png'), fullPage: true });
    } finally {
      await app.close();
    }
  }

  // 汇总结果
  const passed = checks.filter((item) => item.ok).length;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    path.join(evidenceDir, 'm2a-boot-report.json'),
    JSON.stringify(
      {
        finishedAt: new Date().toISOString(),
        note: 'M2-A 跨进程持久恢复：两个独立 Electron 进程，合成档案根 + 独立临时数据根',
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
  console.log(`\nM2-A boot persistence: ${passed}/${checks.length} passed`);
  return checks.every((item) => item.ok) ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('跨进程验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  process.exit(exitCode);
}
