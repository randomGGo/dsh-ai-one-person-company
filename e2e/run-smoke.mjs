/**
 * Electron 冒烟测试：真实启动构建产物，用真实协作档案做只读浏览检查。
 *
 * 不使用演示数据；断言只依赖档案中稳定存在的事实（项目目录、四类资料、禁止访问目录）。
 * 运行：npm run test:e2e
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const evidenceDir = path.join(root, 'docs', 'evidence');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const consoleErrors = [];
const pageErrors = [];
let exitCode = 1;
let electronApp;
let appInfoSnapshot = null;

try {
  // 宿主环境可能设置了 ELECTRON_RUN_AS_NODE=1（DSH 自身以 Electron 运行）；
  // 冒烟测试必须让 electron.exe 真正以 Electron 模式启动。
  const launchEnv = { ...process.env, AIWB_E2E: '1' };
  delete launchEnv.ELECTRON_RUN_AS_NODE;

  electronApp = await electron.launch({
    args: ['.'],
    cwd: root,
    env: launchEnv,
    timeout: 90000,
  });

  const page = await electronApp.firstWindow();
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  await page.waitForSelector('.app', { timeout: 90000 });
  check('主窗口加载完成（.app 出现）', true);
  check('窗口标题', (await page.title()) === 'AI一人公司', await page.title());

  const appInfo = await page.evaluate(() => window.aiwb.info());
  appInfoSnapshot = appInfo;
  check(
    '运行时版本信息可读取',
    appInfo.electron.startsWith('38.'),
    `electron ${appInfo.electron} / chrome ${appInfo.chrome} / node ${appInfo.node}`,
  );
  check('档案根目录为协作档案', appInfo.archiveRoot === 'F:\\AI\\AI协作档案', appInfo.archiveRoot);

  await mkdir(evidenceDir, { recursive: true });

  // ---------- 公司总览 ----------
  await page.waitForSelector('.metrics');
  const overviewTitle = await page.locator('.page-title').first().innerText();
  check('默认页为公司总览', overviewTitle === '公司总览', overviewTitle);

  const metrics = await page.locator('.metric-value').allTextContents();
  check('指标卡数量为 4', metrics.length === 4, JSON.stringify(metrics));
  const projectCount = Number(metrics[0]);
  check('纳管项目数 >= 10', Number.isFinite(projectCount) && projectCount >= 10, metrics[0]);
  check('已索引文档 >= 800', Number(metrics[1]) >= 800, metrics[1]);

  const projectCards = await page.locator('.project-card').count();
  check('总览展示项目卡', projectCards > 0, `${projectCards} 张`);

  const pendingItems = await page.locator('.decision-item').count();
  check('待决摘要有条目', pendingItems > 0, `${pendingItems} 条`);

  const dispatchDisabled = await page
    .locator('.dispatch input')
    .evaluate((element) => element.disabled);
  check('统一交办入口在 M1 为禁用状态', dispatchDisabled);

  const bodyText = await page.locator('body').innerText();
  check('总览标明只读与 M2 边界', bodyText.includes('只读') && bodyText.includes('M2'));
  check('不含演示数据声明', bodyText.includes('不含演示数据'));

  await page.screenshot({ path: path.join(evidenceDir, '01-overview.png'), fullPage: true });

  // ---------- 项目列表与详情 ----------
  await page.locator('.nav-item', { hasText: '项目' }).first().click();
  await page.waitForSelector('.project-table');
  const rows = await page.locator('.project-row').count();
  check('项目行数与总览项目数一致', rows === projectCount, `${rows} vs ${projectCount}`);

  await page.locator('.project-row').first().click();
  await page.waitForSelector('.detail-grid');
  const detailTitle = await page.locator('.page-title').first().innerText();
  check('项目详情可打开', detailTitle.length > 0, detailTitle);

  const sources = await page.locator('.source-table tr').count();
  check('项目详情展示状态来源', sources >= 3, `${sources} 条来源`);

  await page.screenshot({ path: path.join(evidenceDir, '02-project-detail.png'), fullPage: true });

  const openButtons = page.locator('.source-action button', { hasText: '打开' });
  if ((await openButtons.count()) > 0) {
    await openButtons.first().click();
    await page.waitForSelector('.markdown-body', { timeout: 30000 });
    check('从项目来源可直接打开档案原文', true);
  } else {
    check('从项目来源可直接打开档案原文', false, '没有可用的来源按钮');
  }

  // ---------- 档案知识 ----------
  await page.locator('.nav-item', { hasText: '档案知识' }).first().click();
  await page.waitForSelector('.archive-layout');
  const categories = await page.locator('.category-button').count();
  check('档案分类已渲染', categories >= 8, `${categories} 类`);

  const blockedCategory = page.locator('.category-button', { hasText: '敏感原始资料' });
  check('敏感目录在列表中存在并标注禁止访问', (await blockedCategory.count()) === 1);

  // 等结果确实属于当前查询（防止防抖 / 状态更新竞态导致读到上一轮结果）
  const waitForSearch = async (text) => {
    await page.locator('.search-box input').fill(text);
    await page.waitForFunction(
      (expected) => {
        const body = document.querySelector(`.list-body[data-query="${expected}"]`);
        return body?.getAttribute('data-search-state') === 'done';
      },
      text,
      { timeout: 30000 },
    );
  };

  await waitForSearch('并发');
  const hitCount = await page.locator('.hit-row').count();
  if (hitCount === 0) {
    const diag = await page.evaluate(async () => {
      const direct = await window.aiwb.search('并发');
      const body = document.querySelector('.list-body');
      return {
        directHits: direct.length,
        bodyQuery: body?.getAttribute('data-query') ?? null,
        bodyState: body?.getAttribute('data-search-state') ?? null,
        inputValue: document.querySelector('.search-box input')?.value ?? null,
        listText: document.querySelector('.archive-list')?.textContent?.slice(0, 200) ?? null,
      };
    });
    check('检索“并发”有结果', false, JSON.stringify(diag));
  } else {
    check('检索“并发”有结果', true, `${hitCount} 条`);
  }

  await page.locator('.hit-row').first().click();
  await page.waitForSelector('.markdown-body', { timeout: 30000 });
  const docMeta = await page.locator('.doc-meta').first().innerText();
  check('原文视图显示可追溯路径', docMeta.includes('.md'), docMeta.split('\n')[0]);

  const editableInDoc = await page
    .locator('.archive-doc input, .archive-doc textarea, .archive-doc select')
    .count();
  check('正文区域内没有可编辑控件', editableInDoc === 0, `${editableInDoc} 个`);

  // 换一篇确定含 [[wiki]] 引用的原文（AI工作台 项目入口），验证引用点击走程序解析
  await waitForSearch('项目入口');
  const entryHit = page.locator('.hit-row', { hasText: 'AI工作台' }).first();
  check('检索到 AI工作台 项目入口', (await entryHit.count()) > 0);
  await entryHit.click();
  await page.waitForSelector('.markdown-body', { timeout: 30000 });
  await page.waitForFunction(
    () => document.querySelectorAll('.md-link-wiki').length > 0,
    null,
    { timeout: 30000 },
  );

  const wikiLinks = page.locator('.md-link-wiki');
  const wikiCount = await wikiLinks.count();
  check('正文内含可点击的档案引用', wikiCount > 0, `${wikiCount} 个`);

  const before = await page.locator('.doc-meta').first().innerText();
  await wikiLinks.first().click();
  await page.waitForTimeout(800);
  const after = await page.locator('.doc-meta').first().innerText();
  const toastShown = (await page.locator('.toast').count()) > 0;
  check(
    '点击引用后要么打开目标原文要么给出提示，不直接导航',
    after !== before || toastShown,
    after !== before ? `已切换到：${after.split('\n')[0]}` : '显示了未定位提示',
  );
  check(
    '页面 URL 未离开本地界面',
    page.url().startsWith('file://') || page.url().startsWith('http://localhost'),
    page.url(),
  );

  await waitForSearch('并发');
  await page.locator('.hit-row').first().click();
  await page.waitForSelector('.markdown-body', { timeout: 30000 });

  await page.screenshot({ path: path.join(evidenceDir, '03-archive-search.png'), fullPage: true });

  await blockedCategory.click();
  await page.waitForSelector('.empty-title');
  const blockedText = await page.locator('.archive-list').innerText();
  check('禁止访问目录不显示内容', blockedText.includes('程序拒绝访问该目录'), blockedText);

  const archiveText = await page.locator('body').innerText();
  check('档案页不含敏感目录内容标记', !archiveText.includes('SECRET'));

  // ---------- 任务审批 / Agent 组织（诚实空态） ----------
  await page.locator('.nav-item', { hasText: '任务审批' }).first().click();
  await page.waitForSelector('.page-title');
  const tasksText = await page.locator('body').innerText();
  check('任务页明确标注 M2 未实现', tasksText.includes('M2 未实现') && tasksText.includes('暂无任务数据'));

  await page.locator('.nav-item', { hasText: 'Agent 组织' }).first().click();
  const agentsText = await page.locator('body').innerText();
  check('Agent 页不虚构组织', agentsText.includes('尚未创建任何 Agent'));

  await page.screenshot({ path: path.join(evidenceDir, '04-tasks-agents.png'), fullPage: true });

  // ---------- 控制台 ----------
  check('无渲染进程脚本错误', pageErrors.length === 0, pageErrors.join(' | '));
  check('无 console error（含 CSP 违规）', consoleErrors.length === 0, consoleErrors.join(' | '));

  exitCode = checks.some((item) => !item.ok) ? 1 : 0;
} catch (error) {
  check('冒烟测试执行完成', false, error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  if (electronApp) await electronApp.close().catch(() => {});

  const passed = checks.filter((item) => item.ok).length;
  const summary = {
    finishedAt: new Date().toISOString(),
    passed,
    failed: checks.length - passed,
    checks,
    runtime: appInfoSnapshot,
    consoleErrors,
    pageErrors,
  };
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    path.join(evidenceDir, 'e2e-report.json'),
    JSON.stringify(summary, null, 2),
    'utf8',
  );
  console.log(`\nE2E: ${passed}/${checks.length} passed`);
  process.exit(exitCode);
}
