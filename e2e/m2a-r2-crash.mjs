/**
 * M2-A R2：真实 Electron 强杀 owner 后的崩溃恢复验证（增强版）。
 *
 * 这是 R2 必须通过的验收条件。原复查探针 forced-owner-restart-confirmed.mjs
 * 在 5/9 失败，原因：taskkill 之后心跳仍是「刚刚」，旧逻辑
 * `fresh OR alivePid` 把死 owner 误判为 live → recovered=0、status=running、
 * lease 仍指向已死 PID。
 *
 * 本脚本严格按合同要求执行：
 *   - 真实 Electron 建立合成任务并使其 running；
 *   - 读取 lease 里的真实 owner PID；
 *   - taskkill /PID <owner> /T /F（不走 close）；
 *   - 确认 owner 已退出；
 *   - 在 15s TTL 内启动新 Electron 对同一临时 dataRoot 打开；
 *   - 断言新进程取得 owner、recovered>=1、status=needs_review、
 *     interrupted 事件落库、未自动推进（stepsDone 不变）；
 *   - 仅显式 resume 后才推进；
 *   - 另测：仍活跃 owner 不会被误恢复。
 *
 * 只使用临时合成档案与临时数据根；不触碰真实 userData / 档案 / 旧 evidence。
 * 证据写入 docs/evidence-m2a-r2/。
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2a-r2');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
  'base64',
);

const result = {
  startedAt: new Date().toISOString(),
  checks: [],
  processes: {},
  isolation: {},
  consoleErrors: [],
};

let tempRoot;
let archiveRoot;
let dataRoot;

async function makeArchive(root) {
  const files = {
    '00-入口/00-开始这里.md': '# 合成导航\n',
    '01-个人档案/profile.md': '# 合成档案\n',
    '01-个人档案/images/ok.png': PNG,
    '02-项目档案/Synthetic/00-项目入口.md': '# 合成项目\n',
    '02-项目档案/Synthetic/02-计划与当前状态/当前状态.md': '# 当前状态\n\n合成项目。\n',
    '99-fixture/sentinel.png': PNG,
    '90-历史归档/old.md': '# 历史\n',
  };
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(root, ...relPath.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function launch({ env: extraEnv = {} } = {}) {
  const env = {
    ...process.env,
    AIWB_ARCHIVE_ROOT: archiveRoot,
    AIWB_DATA_ROOT: dataRoot,
    AIWB_TASK_STEP_MS: '4000',
    AIWB_E2E: '1',
    ...extraEnv,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
  const page = await app.firstWindow();
  page.on('console', (message) => {
    if (message.type() === 'error') result.consoleErrors.push(message.text());
  });
  await page.waitForSelector('.app', { timeout: 90000 });
  return { app, page, launcherPid: app.process().pid };
}

async function pollRunning(page, taskId, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  let detail = null;
  while (Date.now() < until) {
    detail = await page.evaluate((id) => window.aiwb.tasks.detail(id), taskId);
    if (detail.status === 'running') return detail;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`task never reached running: ${detail?.status}`);
}

function isProcessGone(pid) {
  try {
    const listing = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
    });
    return !listing.includes(String(pid));
  } catch {
    return true;
  }
}

async function waitGone(pid, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (isProcessGone(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2a-r2-crash-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'data');
  result.isolation = { tempRoot, archiveRoot, dataRoot };
  await makeArchive(archiveRoot);
  await mkdir(dataRoot, { recursive: true });

  // ============ A. 强杀 owner 后 15s TTL 内重开 ============
  {
    const owner = await launch();
    let taskId = null;
    let leasePid = null;
    try {
      const created = await owner.page.evaluate(() =>
        window.aiwb.tasks.create('R2 强杀恢复验证任务', 'Synthetic'),
      );
      taskId = created.id;
      const running = await pollRunning(owner.page, taskId);
      check('强杀前任务处于 running', running.status === 'running', running.status);

      const leasePath = path.join(dataRoot, 'tasks.owner.json');
      const lease = JSON.parse(await readFile(leasePath, 'utf8'));
      leasePid = lease.pid;
      result.processes.owner = {
        launcherPid: owner.launcherPid,
        leasePid,
        taskId,
        initialStepsDone: running.stepsDone,
        lease,
      };
      check(
        '租约指向真实 Electron owner PID',
        Number.isInteger(leasePid) && leasePid > 0,
        `lease pid ${leasePid}; launcher pid ${owner.launcherPid}`,
      );

      const killedAt = Date.now();
      let killOut = '';
      let killCode = 0;
      try {
        killOut = execFileSync('taskkill', ['/PID', String(leasePid), '/T', '/F'], {
          encoding: 'utf8',
        });
      } catch (error) {
        killCode = error.status ?? -1;
        killOut = `${error.stdout ?? ''}${error.stderr ?? ''}`;
      }
      const gone = await waitGone(leasePid);
      result.processes.kill = {
        method: 'taskkill /PID <lease owner> /T /F',
        leasePid,
        exitCode: killCode,
        stdout: killOut.trim(),
        ownerGone: gone,
        at: new Date().toISOString(),
        elapsedMs: Date.now() - killedAt,
      };
      check('owner 进程已被硬杀且确认退出', gone, JSON.stringify({ code: killCode, gone }));

      // 关键：确认心跳仍新鲜（这是旧逻辑误判的前提）
      const leaseAfterKill = JSON.parse(await readFile(leasePath, 'utf8'));
      const heartbeatAgeMs = Date.now() - Date.parse(leaseAfterKill.heartbeatAt);
      result.processes.kill.heartbeatAgeMs = heartbeatAgeMs;
      check(
        '强杀后租约心跳仍在 15s TTL 内（构成原缺陷前提）',
        heartbeatAgeMs >= 0 && heartbeatAgeMs < 15000,
        `${heartbeatAgeMs} ms`,
      );
    } finally {
      try {
        await owner.app.close();
      } catch {
        /* 已被杀 */
      }
    }

    // 立即重开（仍在 TTL 内）
    const restartAt = Date.now();
    const restarted = await launch();
    try {
      const restartMs = Date.now() - restartAt;
      check('新进程在 15s TTL 内打开同一数据根', restartMs < 15000, `${restartMs} ms`);

      const list = await restarted.page.evaluate(() => window.aiwb.tasks.list());
      const task = await restarted.page.evaluate((id) => window.aiwb.tasks.detail(id), taskId);
      const newLease = JSON.parse(await readFile(path.join(dataRoot, 'tasks.owner.json'), 'utf8'));
      result.processes.restart = {
        launcherPid: restarted.launcherPid,
        elapsedMs: restartMs,
        store: list.store,
        taskStatus: task.status,
        stepsDone: task.stepsDone,
        events: task.events.map((event) => event.type),
        newLease,
      };

      check(
        '启动恢复计数 >= 1',
        list.store.recoveredOnStartup >= 1,
        `recoveredOnStartup=${list.store.recoveredOnStartup}`,
      );
      check('任务转为 needs_review', task.status === 'needs_review', task.status);
      check(
        'interrupted 事件已落库',
        task.events.some((event) => event.type === 'interrupted'),
        task.events.map((event) => event.type).join(','),
      );
      check(
        '租约已移交新进程（不再是已死 PID）',
        newLease.pid !== leasePid,
        `old=${leasePid}; new=${newLease.pid}`,
      );

      // 不得自动推进
      const stepsAtRecovery = task.stepsDone;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const afterWait = await restarted.page.evaluate((id) => window.aiwb.tasks.detail(id), taskId);
      check(
        '恢复后未自动推进（stepsDone 不变）',
        afterWait.stepsDone === stepsAtRecovery && afterWait.status === 'needs_review',
        `steps ${stepsAtRecovery} → ${afterWait.stepsDone}; status=${afterWait.status}`,
      );

      // UI 层也不得伪报完成或自动跑
      await restarted.page.locator('.nav-item', { hasText: '任务审批' }).first().click();
      await restarted.page.waitForSelector('.task-list', { timeout: 30000 });
      const listText = await restarted.page.locator('.task-list').innerText();
      check('任务页显示「需核对」', listText.includes('需核对'), listText.split('\n')[0] ?? '');

      await restarted.page.screenshot({
        path: path.join(evidenceDir, 'r2-crash-needs-review.png'),
        fullPage: true,
      });

      // 仅显式 resume 后才推进
      await restarted.page.evaluate(
        (id) => window.aiwb.tasks.action(id, 'resume', '人工核对后继续'),
        taskId,
      );
      const resumed = await restarted.page.evaluate((id) => window.aiwb.tasks.detail(id), taskId);
      check(
        '显式 resume 后才离开 needs_review',
        ['queued', 'running', 'completed'].includes(resumed.status),
        resumed.status,
      );
    } finally {
      await restarted.app.close();
    }
  }

  // ============ B. 活跃 owner 不被误恢复 ============
  {
    // 清理上一轮的租约，从干净状态开始
    await rm(path.join(dataRoot, 'tasks.owner.json'), { force: true });

    const live = await launch();
    let second = null;
    try {
      const created = await live.page.evaluate(() => window.aiwb.tasks.create('活跃 owner 保护', null));
      await pollRunning(live.page, created.id);

      second = await launch();
      const list = await second.page.evaluate(() => window.aiwb.tasks.list());
      const task = await second.page.evaluate((id) => window.aiwb.tasks.detail(id), created.id);
      check(
        '活跃 owner 存在时，第二实例 recovered=0',
        list.store.recoveredOnStartup === 0,
        String(list.store.recoveredOnStartup),
      );
      check('活跃 owner 的任务仍为 running', task.status === 'running', task.status);
      check(
        '活跃 owner 未被写入 interrupted',
        !task.events.some((event) => event.type === 'interrupted'),
        '',
      );

      const fromOwner = await live.page.evaluate((id) => window.aiwb.tasks.detail(id), created.id);
      check('原 owner 视角状态未被破坏', fromOwner.status === 'running', fromOwner.status);
    } finally {
      if (second) await second.app.close().catch(() => {});
      await live.app.close().catch(() => {});
    }
  }

  check('无 renderer console 错误', result.consoleErrors.length === 0, result.consoleErrors.join(' | '));

  const passed = checks.filter((item) => item.ok).length;
  result.finishedAt = new Date().toISOString();
  result.passed = passed;
  result.failed = checks.length - passed;
  result.checks = checks;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    path.join(evidenceDir, 'r2-crash-report.json'),
    JSON.stringify(result, null, 2),
    'utf8',
  );
  console.log(`\nM2-A R2 crash recovery: ${passed}/${checks.length} passed`);
  return passed === checks.length ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('强杀恢复验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
  // 出错也要落证据
  try {
    result.finishedAt = new Date().toISOString();
    result.passed = checks.filter((item) => item.ok).length;
    result.failed = checks.length - result.passed;
    result.checks = checks;
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(
      path.join(evidenceDir, 'r2-crash-report.json'),
      JSON.stringify(result, null, 2),
      'utf8',
    );
  } catch {
    /* 证据写出失败不应掩盖原始错误 */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
