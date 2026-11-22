/**
 * M2-B1-R1 真实 Electron 验证：四项返工在真实 IPC / UI 路径下成立。
 *
 *  1. 并发直属关系更新：真实 IPC 同时发起两个 updateAgent，至少一方被拒，最终无环；
 *  2. 组织预览：三层结构下 UI 只显示顶层根 A；
 *  3. 示例模板：UI 删除全部模板后**重启新进程**，模板数仍为 0；
 *  4. 畸形 skillIds：真实 IPC 拒绝，且 Agent 技能关系与 UI 状态不变。
 *
 * 只使用临时合成档案与临时数据根；证据写入 docs/evidence-m2b1-r1/。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2b1-r1');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
  'base64',
);

const result = { startedAt: new Date().toISOString(), checks: [], consoleErrors: [], phases: {} };
let tempRoot;
let archiveRoot;
let dataRoot;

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

async function run() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2b1-r1-e2e-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'data');
  result.isolation = { tempRoot, archiveRoot, dataRoot };
  await makeArchive(archiveRoot);
  await mkdir(dataRoot, { recursive: true });

  // ============ 阶段 1：四项修复（进程 1） ============
  let carry = {};
  {
    const { app, page } = await launch();
    try {
      // --- 问题 2：三层结构根节点 ---
      const roots = await page.evaluate(async () => {
        const a = await window.aiwb.org.createAgent({ name: 'A-root' });
        const b = await window.aiwb.org.createAgent({ name: 'B-middle', managerId: a.id });
        const c = await window.aiwb.org.createAgent({ name: 'C-leaf', managerId: b.id });
        const snapshot = await window.aiwb.org.snapshot();
        return {
          rootNames: snapshot.preview.roots.map((r) => r.name),
          edgeCount: snapshot.preview.edges.length,
          hasCycle: snapshot.preview.hasCycle,
          aId: a.id,
          bId: b.id,
          cId: c.id,
        };
      });
      check(
        '三层结构根只有 A（原缺陷：只返回叶节点 C）',
        JSON.stringify(roots.rootNames) === JSON.stringify(['A-root']),
        JSON.stringify(roots.rootNames),
      );
      check('三层结构边数为 2', roots.edgeCount === 2, String(roots.edgeCount));
      check('三层结构无假环', roots.hasCycle === false, String(roots.hasCycle));

      // UI 层核对：组织预览里顶层只列 A
      await page.locator('.nav-item', { hasText: 'Agent 组织' }).first().click();
      await page.waitForSelector('.org-form', { timeout: 30000 });
      await page.locator('.filter-button', { hasText: '组织预览' }).click();
      await page.waitForSelector('.org-edge-list', { timeout: 30000 });
      const orgText = await page.locator('.org-edge-list').innerText();
      // Chip 与名称在 DOM 里是两个节点，innerText 会换行，因此按 li 元素逐项取文本
      const rootItems = await page.locator('.org-root').allInnerTexts();
      const rootText = rootItems.join(' | ');
      check(
        'UI 组织预览的顶层项是 A-root 而非叶节点',
        rootItems.length === 1 && rootText.includes('A-root') && !rootText.includes('C-leaf'),
        rootText.replace(/\s+/g, ' ').trim(),
      );
      check(
        'UI 组织预览显示完整两条连线',
        orgText.includes('A-root → B-middle') && orgText.includes('B-middle → C-leaf'),
        '',
      );
      await page.screenshot({ path: path.join(evidenceDir, 'r1-roots.png'), fullPage: true });

      // --- 问题 1：并发直属关系 ---
      const concurrent = await page.evaluate(async (ids) => {
        const results = await Promise.allSettled([
          window.aiwb.org.updateAgent({ id: ids.x, name: 'X-concurrent', managerId: ids.y }),
          window.aiwb.org.updateAgent({ id: ids.y, name: 'Y-concurrent', managerId: ids.x }),
        ]);
        const snapshot = await window.aiwb.org.snapshot();
        const agents = snapshot.agents;
        const x = agents.find((a) => a.id === ids.x);
        const y = agents.find((a) => a.id === ids.y);
        return {
          states: results.map((r) => r.status),
          hasCycle: snapshot.preview.hasCycle,
          xManager: x.managerId,
          yManager: y.managerId,
          xName: x.name,
          yName: y.name,
        };
      }, await page.evaluate(async () => {
        const x = await window.aiwb.org.createAgent({ name: 'X' });
        const y = await window.aiwb.org.createAgent({ name: 'Y' });
        return { x: x.id, y: y.id };
      }));

      check(
        '并发互设上级：至少一方被拒绝',
        concurrent.states.filter((s) => s === 'rejected').length >= 1,
        JSON.stringify(concurrent.states),
      );
      check('并发后组织图无环', concurrent.hasCycle === false, String(concurrent.hasCycle));
      check(
        '失败一方的状态未被部分修改',
        (concurrent.xManager === null) !== (concurrent.yManager === null) ||
          (concurrent.xManager === null && concurrent.yManager === null),
        `x=${concurrent.xManager} y=${concurrent.yManager}`,
      );

      // --- 问题 4：畸形 skillIds 经真实 IPC ---
      const skillHold = await page.evaluate(async () => {
        const skill = await window.aiwb.org.createSkill({ name: '保留技能' });
        const agent = await window.aiwb.org.createAgent({ name: 'skill-holder', skillIds: [skill.id] });
        const before = (await window.aiwb.org.snapshot()).agents.find((a) => a.id === agent.id);

        let rejected = false;
        let message = '';
        try {
          // 直接走 preload 的真实路径
          await window.aiwb.org.updateAgent({
            id: agent.id,
            name: agent.name,
            skillIds: 'invalid-non-array',
          });
        } catch (error) {
          rejected = true;
          message = String(error?.message ?? error);
        }

        const after = (await window.aiwb.org.snapshot()).agents.find((a) => a.id === agent.id);

        // 显式 [] 应清空
        const cleared = await window.aiwb.org.updateAgent({
          id: agent.id,
          name: agent.name,
          skillIds: [],
        });

        return {
          rejected,
          message,
          beforeSkills: before.skillIds,
          afterSkills: after.skillIds,
          clearedSkills: cleared.skillIds,
          skillId: skill.id,
          agentId: agent.id,
        };
      });

      check('真实 IPC 拒绝畸形 skillIds', skillHold.rejected, skillHold.message);
      check(
        '拒绝后既有技能关系不变',
        JSON.stringify(skillHold.afterSkills) === JSON.stringify([skillHold.skillId]),
        JSON.stringify(skillHold.afterSkills),
      );
      check('显式空数组仍能清空', skillHold.clearedSkills.length === 0, String(skillHold.clearedSkills.length));

      // --- 问题 3：删光模板 ---
      // 只统计**模板**（isTemplate），不要和用户自建内容混算：
      // 阶段 1 为验证问题 4 建过一个非模板技能「保留技能」，它应当保留。
      const templates = await page.evaluate(async () => {
        const before = await window.aiwb.org.snapshot();
        const templatePositions = before.positions.filter((p) => p.isTemplate);
        const templateSkills = before.skills.filter((s) => s.isTemplate);
        for (const p of templatePositions) await window.aiwb.org.deletePosition(p.id);
        for (const s of templateSkills) await window.aiwb.org.deleteSkill(s.id);
        const after = await window.aiwb.org.snapshot();
        return {
          beforePositions: templatePositions.length,
          beforeSkills: templateSkills.length,
          afterTemplatePositions: after.positions.filter((p) => p.isTemplate).length,
          afterTemplateSkills: after.skills.filter((s) => s.isTemplate).length,
          afterUserPositions: after.positions.filter((p) => !p.isTemplate).length,
          afterUserSkills: after.skills.filter((s) => !s.isTemplate).length,
        };
      });
      check(
        '删除前存在示例模板',
        templates.beforePositions > 0 && templates.beforeSkills > 0,
        `pos=${templates.beforePositions} skill=${templates.beforeSkills}`,
      );
      check(
        '删光后模板数为 0',
        templates.afterTemplatePositions === 0 && templates.afterTemplateSkills === 0,
        `pos=${templates.afterTemplatePositions} skill=${templates.afterTemplateSkills}`,
      );
      check(
        '用户自建内容不受模板删除影响',
        templates.afterUserSkills === 1,
        `userPositions=${templates.afterUserPositions} userSkills=${templates.afterUserSkills}`,
      );

      carry = {
        aId: roots.aId,
        bId: roots.bId,
        cId: roots.cId,
        agentId: skillHold.agentId,
      };
      result.phases.phase1 = { roots, concurrent, skillHold, templates };
    } finally {
      await app.close();
    }
  }

  // ============ 阶段 2：重启后模板仍为 0（问题 3 关键） ============
  {
    const { app, page } = await launch();
    try {
      const snapshot = await page.evaluate(() => window.aiwb.org.snapshot());
      const afterTemplatePositions = snapshot.positions.filter((p) => p.isTemplate).length;
      const afterTemplateSkills = snapshot.skills.filter((s) => s.isTemplate).length;
      check(
        '重启后示例模板仍为 0（原缺陷：重新播种 3/3）',
        afterTemplatePositions === 0 && afterTemplateSkills === 0,
        `templatePos=${afterTemplatePositions} templateSkill=${afterTemplateSkills}`,
      );

      // 其他用户数据保留
      check(
        '重启后 Agent 配置保留',
        snapshot.agents.length > 0 && snapshot.agents.some((a) => a.id === carry.aId),
        String(snapshot.agents.length),
      );
      // 阶段 1 还创建了 X、Y、skill-holder，它们都无上级，因此都是合法根。
      // 这里断言的是「三层链的根是 A，且 A 一定在根集合里、C 一定不在」。
      const rootNames = snapshot.preview.roots.map((r) => r.name);
      check(
        '重启后三层链的根仍为 A（A 在根集合、C 不在）',
        rootNames.includes('A-root') && !rootNames.includes('C-leaf'),
        JSON.stringify(rootNames),
      );
      check('重启后组织无环', snapshot.preview.hasCycle === false, String(snapshot.preview.hasCycle));

      // UI 也应在重启后显示 0 模板
      await page.locator('.nav-item', { hasText: 'Agent 组织' }).first().click();
      await page.waitForSelector('.org-form', { timeout: 30000 });
      await page.locator('.filter-button', { hasText: '岗位' }).click();
      await page.waitForTimeout(400);
      const toolsText = await page.locator('.toolbar-count').innerText();
      check('重启后 UI 岗位计数为 0', toolsText.includes('岗位 0'), toolsText);

      await page.screenshot({ path: path.join(evidenceDir, 'r1-after-restart.png'), fullPage: true });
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
  console.log(`\nM2-B1-R1: ${passed}/${checks.length} passed`);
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
    /* 证据写出失败不掩盖原始错误 */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
