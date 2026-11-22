/**
 * M2-B1-R2 真实 Electron 跨进程验证：旧 schema v2 库的模板删除状态兼容。
 *
 * 覆盖合同「必须验证」：
 *  - 旧 v2 无 marker 的空岗位/技能表：首个新进程启动后**不得补播**；
 *  - 旧 v2 部分删除：保留剩余条目，不补回被删的；
 *  - 旧 v2 保留用户自建项：自建项不受影响；
 *  - 带 R1 marker 已删空：继续保持为空；
 *  - 第二次启动/重开：结果持续保留；
 *  - 其他配置与任务数据在升级后保持。
 *
 * 做法：先直接构造合成旧 v2 库（schema_version=2、无 R1 marker、按用例预置内容），
 * 再用真实 Electron 新进程打开同一 dataRoot 并读取。
 *
 * 只使用临时合成档案与临时数据根；证据写入 docs/evidence-m2b1-r2/。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2b1-r2');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
  'base64',
);

const result = { startedAt: new Date().toISOString(), checks: [], cases: {}, consoleErrors: [] };
let tempRoot;
let archiveRoot;

async function makeArchive(root) {
  const files = {
    '00-入口/00-开始这里.md': '# 导航\n',
    '01-个人档案/profile.md': '# 档案\n',
    '01-个人档案/images/ok.png': PNG,
    '02-项目档案/ProjectA/00-项目入口.md': '# A\n',
    '02-项目档案/ProjectA/02-计划与当前状态/当前状态.md': '# A 状态\n',
    '99-fixture/sentinel.png': PNG,
    '90-历史归档/old.md': '# 历史\n',
  };
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(root, ...relPath.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function launch(dataRoot) {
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

/**
 * 构造旧版 B1 v2 库：schema_version=2，无 R1 marker，按用例预置内容。
 * 用当前应用建库以保证表结构完全一致，再擦除 marker 与内容。
 */
function makeLegacyV2(dataRoot, setup) {
  const dbPath = path.join(dataRoot, 'tasks.sqlite3');
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    db.prepare("DELETE FROM meta WHERE key = 'org_sample_templates_seeded'").run();
    db.exec('DELETE FROM agents; DELETE FROM agent_skills; DELETE FROM positions; DELETE FROM skills;');

    const at = new Date().toISOString();
    for (let i = 0; i < (setup.positions ?? 0); i += 1) {
      db.prepare(
        'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(`legacy-pos-${i}`, `示例·旧岗位${i}`, '旧版示例', at, at);
    }
    for (let i = 0; i < (setup.skills ?? 0); i += 1) {
      db.prepare(
        'INSERT INTO skills (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(`legacy-skill-${i}`, `示例·旧技能${i}`, '旧版示例', at, at);
    }
    if (setup.userPosition) {
      db.prepare(
        'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
      ).run('user-pos-1', '用户自建岗位', '用户创建', at, at);
    }
    if (setup.keepMarker) {
      db.prepare("INSERT INTO meta (key, value) VALUES ('org_sample_templates_seeded', '1')").run();
    }
    if (setup.task) {
      db.prepare(
        `INSERT INTO tasks (id, goal, project_name, project_rel_dir, status, mode, simulated,
                            created_at, updated_at, started_at, finished_at, failure_reason,
                            pause_reason, resume_from_step)
         VALUES (?, ?, NULL, NULL, 'queued', 'simulated', 1, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
      ).run('legacy-task-1', '旧版既有任务', at, at);
    }
  } finally {
    db.close();
  }
}

async function readSnapshot(dataRoot) {
  const { app, page } = await launch(dataRoot);
  try {
    const snapshot = await page.evaluate(() => window.aiwb.org.snapshot());
    const tasks = await page.evaluate(() => window.aiwb.tasks.list());
    return { snapshot, tasks };
  } finally {
    await app.close();
  }
}

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2b1-r2-e2e-'));
  archiveRoot = path.join(tempRoot, 'archive');
  await makeArchive(archiveRoot);
  await mkdir(path.join(tempRoot, 'seed'), { recursive: true });

  // 先用真实应用建一个标准 v2 库做模板
  const templateDir = path.join(tempRoot, 'template-data');
  await mkdir(templateDir, { recursive: true });
  {
    const { app } = await launch(templateDir);
    await app.close();
  }

  const { copyFile, cp } = await import('node:fs/promises');

  async function caseDir(name) {
    const dir = path.join(tempRoot, `case-${name}`);
    await mkdir(dir, { recursive: true });
    await copyFile(path.join(templateDir, 'tasks.sqlite3'), path.join(dir, 'tasks.sqlite3'));
    return dir;
  }

  // ============ 用例 1：旧 v2 空表无 marker ============
  {
    const dir = await caseDir('empty');
    makeLegacyV2(dir, {});
    const first = await readSnapshot(dir);
    const p1 = first.snapshot.positions.filter((p) => p.isTemplate).length;
    const s1 = first.snapshot.skills.filter((s) => s.isTemplate).length;
    check(
      '旧 v2 空表：首次新进程启动不补播（原缺陷：3/3）',
      p1 === 0 && s1 === 0,
      `templatePositions=${p1} templateSkills=${s1}`,
    );

    const second = await readSnapshot(dir);
    const p2 = second.snapshot.positions.filter((p) => p.isTemplate).length;
    const s2 = second.snapshot.skills.filter((s) => s.isTemplate).length;
    check('旧 v2 空表：第二个进程仍为 0', p2 === 0 && s2 === 0, `templatePositions=${p2} templateSkills=${s2}`);
  }

  // ============ 用例 2：旧 v2 部分删除 ============
  {
    const dir = await caseDir('partial');
    makeLegacyV2(dir, { positions: 1, skills: 2 });
    const out = await readSnapshot(dir);
    check(
      '旧 v2 部分删除：保留剩余条目且不补回',
      out.snapshot.positions.length === 1 && out.snapshot.skills.length === 2,
      `pos=${out.snapshot.positions.length} skill=${out.snapshot.skills.length}`,
    );
    check(
      '旧 v2 部分删除：保留的是原来那条',
      out.snapshot.positions[0]?.name === '示例·旧岗位0',
      String(out.snapshot.positions[0]?.name),
    );
  }

  // ============ 用例 3：旧 v2 保留用户自建项 ============
  {
    const dir = await caseDir('user');
    makeLegacyV2(dir, { userPosition: true });
    const out = await readSnapshot(dir);
    check(
      '旧 v2 用户自建岗位保留且不补模板',
      out.snapshot.positions.length === 1 && out.snapshot.positions[0].name === '用户自建岗位',
      JSON.stringify(out.snapshot.positions.map((p) => p.name)),
    );
    check(
      '旧 v2 用户自建项未被标记为模板',
      out.snapshot.positions[0]?.isTemplate === false,
      String(out.snapshot.positions[0]?.isTemplate),
    );
  }

  // ============ 用例 4：带 R1 marker 已删空 ============
  {
    const dir = await caseDir('marker');
    makeLegacyV2(dir, { keepMarker: true });
    const out = await readSnapshot(dir);
    check(
      '带 R1 marker 已删空：保持为空',
      out.snapshot.positions.length === 0 && out.snapshot.skills.length === 0,
      `pos=${out.snapshot.positions.length} skill=${out.snapshot.skills.length}`,
    );
  }

  // ============ 用例 5：旧 v2 同时含任务与用户配置 ============
  {
    const dir = await caseDir('withdata');
    makeLegacyV2(dir, { userPosition: true, task: true });
    const out = await readSnapshot(dir);
    check(
      '旧 v2 升级后任务数据保留',
      out.tasks.tasks.some((t) => t.goal === '旧版既有任务'),
      JSON.stringify(out.tasks.tasks.map((t) => t.goal)),
    );
    check(
      '旧 v2 升级后用户配置保留',
      out.snapshot.positions.some((p) => p.name === '用户自建岗位'),
      '',
    );
    check(
      '旧 v2 升级后仍不补播模板',
      out.snapshot.positions.filter((p) => p.isTemplate).length === 0,
      String(out.snapshot.positions.filter((p) => p.isTemplate).length),
    );
  }

  // ============ 用例 6：真正新建库仍播种，删空后重开保持 ============
  {
    const freshDir = path.join(tempRoot, 'fresh-data');
    await mkdir(freshDir, { recursive: true });
    const firstRun = await launch(freshDir);
    let agentId = null;
    try {
      const snapshot = await firstRun.page.evaluate(() => window.aiwb.org.snapshot());
      const tplP = snapshot.positions.filter((p) => p.isTemplate).length;
      const tplS = snapshot.skills.filter((s) => s.isTemplate).length;
      check('全新库首次启动会播种示例模板', tplP > 0 && tplS > 0, `pos=${tplP} skill=${tplS}`);

      // 删光模板
      await firstRun.page.evaluate(async () => {
        const snap = await window.aiwb.org.snapshot();
        for (const p of snap.positions) await window.aiwb.org.deletePosition(p.id);
        for (const s of snap.skills) await window.aiwb.org.deleteSkill(s.id);
        await window.aiwb.org.createAgent({ name: '删模板后用户 Agent' });
      });
      const afterDelete = await firstRun.page.evaluate(() => window.aiwb.org.snapshot());
      check(
        '全新库删光模板后为 0',
        afterDelete.positions.length === 0 && afterDelete.skills.length === 0,
        `pos=${afterDelete.positions.length}`,
      );
      agentId = afterDelete.agents[0]?.id ?? null;
    } finally {
      await firstRun.app.close();
    }

    const secondRun = await launch(freshDir);
    try {
      const snap = await secondRun.page.evaluate(() => window.aiwb.org.snapshot());
      check(
        '全新库删光模板后重启仍为 0',
        snap.positions.length === 0 && snap.skills.length === 0,
        `pos=${snap.positions.length} skill=${snap.skills.length}`,
      );
      check(
        '重启后用户 Agent 保留',
        snap.agents.some((a) => a.id === agentId),
        JSON.stringify(snap.agents.map((a) => a.name)),
      );
      await secondRun.page.locator('.nav-item', { hasText: 'Agent 组织' }).first().click();
      await secondRun.page.waitForSelector('.org-form', { timeout: 30000 });
      await secondRun.page.screenshot({
        path: path.join(evidenceDir, 'r2-after-restart.png'),
        fullPage: true,
      });
    } finally {
      await secondRun.app.close();
    }
  }

  check('无 renderer console 错误', result.consoleErrors.length === 0, result.consoleErrors.join(' | '));

  const passed = checks.filter((item) => item.ok).length;
  result.finishedAt = new Date().toISOString();
  result.passed = passed;
  result.failed = checks.length - passed;
  result.checks = checks;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, 'r2-report.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nM2-B1-R2 legacy compat: ${passed}/${checks.length} passed`);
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
    result.passed = checks.filter((item) => item.ok).length;
    result.failed = checks.length - result.passed;
    result.checks = checks;
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(path.join(evidenceDir, 'r2-report.json'), JSON.stringify(result, null, 2), 'utf8');
  } catch {
    /* 证据写出失败不掩盖原始错误 */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
