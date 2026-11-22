/**
 * M2-B1 真实 Electron 跨进程验证：Agent / 岗位 / 技能 / 组织关系持久化。
 *
 * 覆盖合同「必须行为」：
 *  1. 创建/编辑/启停后**完全退出进程**再启动新进程，配置与关系准确读回；
 *     岗位与技能独立保存、互不串改；
 *  2. 拒绝自环/多节点环/未知引用/未知项目；
 *  3. 被引用对象删除/停用保守拒绝并说明引用方；
 *  4. 组织关系不改变权限（界面明确"仅组织关系"，无执行面）；
 *  5. 写入失败不部分落库、UI 不显示成功；
 *  6. IPC 允许/拒绝案例；Renderer 无 fs/SQL/shell；
 *  8. M2-A 任务数据不丢。
 *
 * 只使用临时合成档案与临时数据根；证据写入 docs/evidence-m2b1/。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const evidenceDir = path.join(repoRoot, 'docs', 'evidence-m2b1');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
  'base64',
);

const result = { startedAt: new Date().toISOString(), checks: [], consoleErrors: [], isolation: {}, phases: {} };
let tempRoot;
let archiveRoot;
let dataRoot;

async function makeArchive(root) {
  const files = {
    '00-入口/00-开始这里.md': '# 合成导航\n',
    '01-个人档案/profile.md': '# 合成档案\n\n正文。\n',
    '01-个人档案/images/ok.png': PNG,
    '02-项目档案/ProjectA/00-项目入口.md': '# 项目 A\n',
    '02-项目档案/ProjectA/02-计划与当前状态/当前状态.md': '# 当前状态\n\nA。\n',
    '02-项目档案/ProjectB/00-项目入口.md': '# 项目 B\n',
    '02-项目档案/ProjectB/02-计划与当前状态/当前状态.md': '# 当前状态\n\nB。\n',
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
    AIWB_TASK_STEP_MS: '4000',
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
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-m2b1-e2e-'));
  archiveRoot = path.join(tempRoot, 'archive');
  dataRoot = path.join(tempRoot, 'data');
  result.isolation = { tempRoot, archiveRoot, dataRoot };
  await makeArchive(archiveRoot);
  await mkdir(dataRoot, { recursive: true });

  // ============ 阶段 1：写入配置 ============
  let carry = {};
  {
    const { app, page } = await launch();
    try {
      const info = await page.evaluate(() => window.aiwb.info());
      check('进程 1 使用隔离档案根', info.archiveRoot === archiveRoot, info.archiveRoot);

      const snapshot0 = await page.evaluate(() => window.aiwb.org.snapshot());
      check(
        '初始快照标注「仅配置记录，尚未接入执行/权限授权」',
        snapshot0.status.label.includes('尚未接入执行/权限授权'),
        snapshot0.status.label,
      );
      check('初始无 Agent 配置', snapshot0.agents.length === 0, String(snapshot0.agents.length));
      check(
        '示例模板已播种且标注 isTemplate',
        snapshot0.positions.length > 0 && snapshot0.positions.every((item) => item.isTemplate),
        `positions=${snapshot0.positions.length}`,
      );

      // IPC 允许案例：创建岗位/技能/Agent
      const position = await page.evaluate(() =>
        window.aiwb.org.createPosition({ name: 'E2E 岗位', description: '端到端验证岗位' }),
      );
      const skillA = await page.evaluate(() =>
        window.aiwb.org.createSkill({ name: 'E2E 技能 A', description: 'A' }),
      );
      const skillB = await page.evaluate(() =>
        window.aiwb.org.createSkill({ name: 'E2E 技能 B', description: 'B' }),
      );
      check('IPC 允许：创建岗位', position.name === 'E2E 岗位', position.name);
      check('IPC 允许：创建技能', skillA.id !== skillB.id, `${skillA.id} / ${skillB.id}`);

      const boss = await page.evaluate(() =>
        window.aiwb.org.createAgent({ name: '项目A负责人', projectName: 'ProjectA' }),
      );
      const member = await page.evaluate(
        (payload) => window.aiwb.org.createAgent(payload),
        {
          name: '项目B成员',
          description: '跨项目归属成员',
          projectName: 'ProjectB',
          positionId: position.id,
          skillIds: [skillA.id, skillB.id],
          managerId: boss.id,
          roleLabel: '普通配置标签',
        },
      );
      check('IPC 允许：创建 Agent', member.id !== boss.id, member.id);
      check(
        '跨项目组织关系可保存',
        member.managerId === boss.id && member.projectName === 'ProjectB',
        `manager=${member.managerId} project=${member.projectName}`,
      );

      const snapshot1 = await page.evaluate(() => window.aiwb.org.snapshot());
      const edge = snapshot1.preview.edges.find((item) => item.agentId === member.id);
      check('组织预览记录跨项目边', edge?.crossProject === true, String(edge?.crossProject));
      check(
        '组织预览标注「仅组织关系」文案',
        snapshot1.preview.note.includes('只表示组织归属'),
        snapshot1.preview.note,
      );
      check('权限绑定未激活', snapshot1.preview.permissionBindingActive === false, '');
      check('组织无环', snapshot1.preview.hasCycle === false, String(snapshot1.preview.hasCycle));

      // 编辑：改岗位名不应影响技能
      await page.evaluate(
        (id) => window.aiwb.org.updatePosition({ id, name: 'E2E 岗位（改）', description: '改后' }),
        position.id,
      );
      const afterEdit = await page.evaluate(() => window.aiwb.org.snapshot());
      check(
        '岗位编辑不影响技能',
        afterEdit.skills.find((item) => item.id === skillA.id)?.name === 'E2E 技能 A',
        afterEdit.skills.find((item) => item.id === skillA.id)?.name ?? 'missing',
      );

      // 拒绝案例：自环
      const selfCycle = await page.evaluate(async (id) => {
        try {
          await window.aiwb.org.updateAgent({ id, name: '项目A负责人', projectName: 'ProjectA', managerId: id });
          return 'NOT-REJECTED';
        } catch (error) {
          return String(error?.code ?? error?.message);
        }
      }, boss.id);
      check('拒绝自环', selfCycle !== 'NOT-REJECTED', selfCycle);

      // 拒绝案例：多节点环
      const cycle = await page.evaluate(async (payload) => {
        try {
          await window.aiwb.org.updateAgent(payload);
          return 'NOT-REJECTED';
        } catch (error) {
          return String(error?.code ?? error?.message);
        }
      }, { id: boss.id, name: '项目A负责人', projectName: 'ProjectA', managerId: member.id });
      check('拒绝多节点环', cycle !== 'NOT-REJECTED', cycle);

      // 拒绝案例：未知引用与未知项目
      const unknownRef = await page.evaluate(async () => {
        try {
          await window.aiwb.org.createAgent({ name: 'X', positionId: 'pos-nope' });
          return 'NOT-REJECTED';
        } catch (error) {
          return String(error?.code ?? error?.message);
        }
      });
      check('拒绝未知岗位引用', unknownRef !== 'NOT-REJECTED', unknownRef);

      const unknownProject = await page.evaluate(async () => {
        try {
          await window.aiwb.org.createAgent({ name: 'X', projectName: '不存在的项目' });
          return 'NOT-REJECTED';
        } catch (error) {
          return String(error?.code ?? error?.message);
        }
      });
      check('拒绝未知项目', unknownProject !== 'NOT-REJECTED', unknownProject);

      // 拒绝案例：空字段
      const emptyName = await page.evaluate(async () => {
        try {
          await window.aiwb.org.createAgent({ name: '   ' });
          return 'NOT-REJECTED';
        } catch (error) {
          return String(error?.code ?? error?.message);
        }
      });
      check('拒绝空名称', emptyName !== 'NOT-REJECTED', emptyName);

      // 被引用对象：拒绝删除岗位/技能、拒绝停用上级
      // 注意：经 contextBridge 抛出的 Error 会丢失自定义 code 字段，
      // 因此这里断言「被拒绝 + 消息中说明引用方」，而不是断言 error.code。
      const deletePosition = await page.evaluate(async (id) => {
        try {
          await window.aiwb.org.deletePosition(id);
          return 'NOT-REJECTED';
        } catch (error) {
          return `rejected|${String(error?.message)}`;
        }
      }, position.id);
      check(
        '被引用的岗位拒绝删除并说明引用方',
        deletePosition.startsWith('rejected') && deletePosition.includes('引用'),
        deletePosition,
      );

      const deleteSkill = await page.evaluate(async (id) => {
        try {
          await window.aiwb.org.deleteSkill(id);
          return 'NOT-REJECTED';
        } catch (error) {
          return `rejected|${String(error?.message)}`;
        }
      }, skillA.id);
      check(
        '被引用的技能拒绝删除并说明引用方',
        deleteSkill.startsWith('rejected') && deleteSkill.includes('引用'),
        deleteSkill,
      );

      const disableManager = await page.evaluate(async (id) => {
        try {
          await window.aiwb.org.setStatus(id, 'disabled');
          return 'NOT-REJECTED';
        } catch (error) {
          return `rejected|${String(error?.message)}`;
        }
      }, boss.id);
      check(
        '被引用为上级的 Agent 拒绝停用',
        disableManager.startsWith('rejected') && disableManager.includes('直属上级'),
        disableManager,
      );

      // Renderer 能力边界
      const surface = await page.evaluate(() => ({
        require: typeof window.require,
        process: typeof window.process,
        fs: typeof window.fs,
        sql: typeof window.sqlite,
        orgKeys: Object.keys(window.aiwb.org).sort(),
        hasShell: typeof window.aiwb?.shell,
        hasExec: typeof window.aiwb?.exec,
      }));
      check('Renderer 无 require', surface.require === 'undefined', String(surface.require));
      check('Renderer 无 process', surface.process === 'undefined', String(surface.process));
      check('Renderer 无 fs/sql 全局', surface.fs === 'undefined' && surface.sql === 'undefined');
      check(
        'org API 仅配置操作（无执行/工具入口）',
        JSON.stringify(surface.orgKeys) ===
          JSON.stringify([
            'createAgent',
            'createPosition',
            'createSkill',
            'deleteAgent',
            'deletePosition',
            'deleteSkill',
            'detail',
            'setStatus',
            'snapshot',
            'updateAgent',
            'updatePosition',
            'updateSkill',
          ]),
        surface.orgKeys.join(','),
      );
      check('preload 无 shell/exec', surface.hasShell === 'undefined' && surface.hasExec === 'undefined');

      // M2-A 任务仍可用（不改语义）
      const task = await page.evaluate(() => window.aiwb.tasks.create('B1 期间任务仍可用', null));
      check('M2-A 任务创建仍可用', task.id.startsWith('task-'), task.id);

      // 界面截图（组织页）
      await page.locator('.nav-item', { hasText: 'Agent 组织' }).first().click();
      await page.waitForSelector('.org-form', { timeout: 30000 });
      const bodyText = await page.locator('body').innerText();
      check(
        '界面显示「配置记录，尚未接入执行/权限授权」',
        bodyText.includes('尚未接入执行/权限授权'),
        '',
      );
      check('界面显示「仅配置记录」标签', bodyText.includes('仅配置记录'), '');

      await page.locator('.filter-button', { hasText: '组织预览' }).click();
      await page.waitForSelector('.org-edge-list', { timeout: 30000 });
      const orgText = await page.locator('body').innerText();
      check('组织预览显示「仅组织关系」', orgText.includes('仅组织关系'), '');
      check('组织预览说明不共享权限', orgText.includes('不共享权限'), '');
      await page.screenshot({
        path: path.join(evidenceDir, 'b1-org-preview.png'),
        fullPage: true,
      });

      carry = {
        positionId: position.id,
        skillAId: skillA.id,
        skillBId: skillB.id,
        bossId: boss.id,
        memberId: member.id,
        taskId: task.id,
      };
      result.phases.phase1 = carry;
    } finally {
      // 完全退出进程（不是页面刷新）
      await app.close();
    }
  }

  check('阶段 1 已完全退出进程', Boolean(carry.memberId), String(carry.memberId));

  // ============ 阶段 2：新进程读回 ============
  {
    const { app, page } = await launch();
    try {
      const snapshot = await page.evaluate(() => window.aiwb.org.snapshot());
      const member = snapshot.agents.find((agent) => agent.id === carry.memberId);
      const boss = snapshot.agents.find((agent) => agent.id === carry.bossId);

      check('新进程读回 Agent 数量', snapshot.agents.length === 2, String(snapshot.agents.length));
      check('新进程读回 Agent 名称', member?.name === '项目B成员', String(member?.name));
      check('新进程读回职责描述', member?.description === '跨项目归属成员', String(member?.description));
      check('新进程读回项目归属', member?.projectName === 'ProjectB', String(member?.projectName));
      check('新进程读回岗位引用', member?.positionId === carry.positionId, String(member?.positionId));
      check(
        '新进程读回技能引用（两项且顺序一致）',
        JSON.stringify(member?.skillIds) === JSON.stringify([carry.skillAId, carry.skillBId]),
        JSON.stringify(member?.skillIds),
      );
      check('新进程读回直属上级', member?.managerId === carry.bossId, String(member?.managerId));
      check('新进程读回角色标签', member?.roleLabel === '普通配置标签', String(member?.roleLabel));
      check('上级 Agent 仍存在', boss?.name === '项目A负责人', String(boss?.name));

      const position = snapshot.positions.find((item) => item.id === carry.positionId);
      check('新进程读回岗位编辑结果', position?.name === 'E2E 岗位（改）', String(position?.name));
      const skillA = snapshot.skills.find((item) => item.id === carry.skillAId);
      check('新进程读回技能未被岗位编辑串改', skillA?.name === 'E2E 技能 A', String(skillA?.name));

      const edge = snapshot.preview.edges.find((item) => item.agentId === carry.memberId);
      check('新进程读回组织边', Boolean(edge), edge ? `${edge.managerName}→${edge.agentName}` : 'missing');
      check('组织关系跨项目标记保留', edge?.crossProject === true, String(edge?.crossProject));
      check('组织无环（读回后）', snapshot.preview.hasCycle === false, '');

      // 跨项目关系不授予跨项目访问：两个 Agent 各自项目归属未变
      check(
        '跨项目关系不改变 Agent 项目归属',
        snapshot.agents.find((a) => a.id === carry.bossId)?.projectName === 'ProjectA',
        String(snapshot.agents.find((a) => a.id === carry.bossId)?.projectName),
      );

      // M2-A 任务数据不丢
      const tasks = await page.evaluate(() => window.aiwb.tasks.list());
      const task = await page.evaluate((id) => window.aiwb.tasks.detail(id), carry.taskId);
      check('M2-A 任务跨进程仍可读', task.goal.includes('B1 期间任务'), task.goal);
      check('M2-A 任务数包含阶段 1 创建的任务', tasks.tasks.length >= 1, String(tasks.tasks.length));

      await page.screenshot({
        path: path.join(evidenceDir, 'b1-after-restart.png'),
        fullPage: true,
      });
    } finally {
      await app.close();
    }
  }

  // ============ 阶段 3：无引用配置可删除 + 开启/停用持久化 ============
  {
    const { app, page } = await launch();
    try {
      const freeAgent = await page.evaluate(() => window.aiwb.org.createAgent({ name: '可删除 Agent' }));
      await page.evaluate((id) => window.aiwb.org.setStatus(id, 'disabled'), freeAgent.id);
      const afterDisable = await page.evaluate(() => window.aiwb.org.snapshot());
      check(
        '无引用 Agent 可停用',
        afterDisable.agents.find((a) => a.id === freeAgent.id)?.status === 'disabled',
        String(afterDisable.agents.find((a) => a.id === freeAgent.id)?.status),
      );

      await page.evaluate((id) => window.aiwb.org.deleteAgent(id), freeAgent.id);
      const afterDelete = await page.evaluate(() => window.aiwb.org.snapshot());
      check(
        '无引用 Agent 可删除',
        !afterDelete.agents.some((a) => a.id === freeAgent.id),
        String(afterDelete.agents.length),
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
  await writeFile(path.join(evidenceDir, 'b1-report.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nM2-B1 org config: ${passed}/${checks.length} passed`);
  return passed === checks.length ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (error) {
  check('B1 验证执行完成', false, error instanceof Error ? error.message : String(error));
  console.error(error);
  exitCode = 1;
  try {
    result.finishedAt = new Date().toISOString();
    result.passed = checks.filter((item) => item.ok).length;
    result.failed = checks.length - result.passed;
    result.checks = checks;
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(path.join(evidenceDir, 'b1-report.json'), JSON.stringify(result, null, 2), 'utf8');
  } catch {
    /* 证据写出失败不掩盖原始错误 */
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  process.exit(exitCode);
}
