/**
 * P1 修复的隔离 Electron 回归：合成档案根，真实构建产物，真实渲染进程。
 *
 * 断言四件事（对应 Codex 复查的两个 P1）：
 *  1. 正文引用策略禁止目录（99-fixture）的图片时，渲染层**不出现**可加载的 <img>，
 *     也不出现任何 file:// 资源 URL —— 修复前该图片 naturalWidth=1 可加载成功。
 *  2. 正文引用正常授权目录内的图片时，仍通过主进程返回 data: URL 成功显示。
 *  3. 渲染层不暴露任何可读取 file 的 API（preload 只提供 readResource，返回 data URL）。
 *  4. 页面无 console / page 错误，无外部 HTTP 请求。
 *
 * 只使用临时合成档案，不触碰真实档案与 99 目录；证据只写入 docs/evidence-p1/，
 * 不覆盖既有 docs/evidence/ 的真实档案截图。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { _electron as electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const evidenceDir = path.join(root, 'docs', 'evidence-p1');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
  'base64',
);

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const consoleErrors = [];
const pageErrors = [];
const httpRequests = [];
let exitCode = 1;
let electronApp;
let archiveRoot;

async function writeFixture(relPath, content) {
  const full = path.join(archiveRoot, ...relPath.split('/'));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
}

try {
  archiveRoot = await mkdtemp(path.join(os.tmpdir(), 'aiwb-p1-electron-'));

  // 普通文档引用策略禁止目录中的哨兵图片（Codex 原复现形态）
  await writeFixture(
    '01-个人档案/profile.md',
    '# 合成档案\n\n![哨兵](../99-fixture/sentinel.png)\n',
  );
  await writeFixture(
    '01-个人档案/profile-listed-only.md',
    '# 仅登记目录图片\n\n![仅登记](../90-历史归档/listed-only.png)\n',
  );
  // 正常授权图片，与被引用文档同级 images/
  await writeFixture('01-个人档案/profile-allowed.md', '# 正常图片\n\n![正常](./images/ok.png)\n');
  await writeFixture('01-个人档案/images/ok.png', PNG_1X1);
  await writeFixture('99-fixture/sentinel.png', PNG_1X1);
  await writeFixture('90-历史归档/listed-only.png', PNG_1X1);
  await writeFixture('.obsidian/hidden.png', PNG_1X1);
  await writeFixture('02-项目档案/Synthetic/00-项目入口.md', '# 合成项目\n');
  await writeFixture(
    '02-项目档案/Synthetic/02-计划与当前状态/当前状态.md',
    '# 当前状态\n\n合成夹具。\n',
  );

  const env = { ...process.env, AIWB_E2E: '1', AIWB_ARCHIVE_ROOT: archiveRoot };
  delete env.ELECTRON_RUN_AS_NODE;

  electronApp = await electron.launch({ args: ['.'], cwd: root, env, timeout: 90000 });
  const page = await electronApp.firstWindow();
  page.on('request', (request) => {
    if (/^https?:/i.test(request.url())) httpRequests.push(request.url());
  });
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  await page.waitForSelector('.app', { timeout: 90000 });
  const info = await page.evaluate(() => window.aiwb.info());
  check('使用隔离合成档案根', info.archiveRoot === archiveRoot, info.archiveRoot);

  // ---------- 1. 拒绝策略禁止目录的图片 ----------
  await page.locator('.nav-item', { hasText: '档案知识' }).first().click();
  await page.waitForSelector('.archive-layout');
  await page.locator('.category-button', { hasText: '个人资料' }).click();
  await page.locator('.doc-index-row', { hasText: '合成档案' }).first().click();
  await page.waitForSelector('.markdown-body');

  // 等「策略拒绝」提示出现（而不是无限等待 img）
  await page.waitForFunction(
    () => document.querySelector('.md-image-fallback')?.textContent?.includes('策略拒绝'),
    null,
    { timeout: 20000 },
  );

  const blockedImgCount = await page.locator('.markdown-body img').count();
  check('被禁止图片不产生 <img> 元素', blockedImgCount === 0, `${blockedImgCount} 个`);

  const blockedText = await page.locator('.md-image-fallback').first().innerText();
  check('显示策略拒绝说明', blockedText.includes('策略拒绝'), blockedText);

  const blockedState = await page.evaluate(() => ({
    fileUrls: [...document.querySelectorAll('*')]
      .map((element) => element.getAttribute?.('src') ?? '')
      .filter((src) => src.startsWith('file:')),
    images: document.querySelectorAll('.markdown-body img').length,
  }));
  check(
    'DOM 中不存在任何 file:// 资源 URL',
    blockedState.fileUrls.length === 0,
    JSON.stringify(blockedState.fileUrls),
  );

  // 直接调用 preload 的 readResource，确认主进程返回结构化拒绝
  const directBlocked = await page.evaluate(async () => {
    try {
      await window.aiwb.readResource('01-个人档案/profile.md', '../99-fixture/sentinel.png');
      return { rejected: false, message: '' };
    } catch (error) {
      return { rejected: true, message: String(error?.message ?? error) };
    }
  });
  check('IPC 拒绝 ../99-fixture/sentinel.png', directBlocked.rejected, directBlocked.message);

  const hiddenBlocked = await page.evaluate(async () => {
    try {
      await window.aiwb.readResource('01-个人档案/profile.md', '../.obsidian/hidden.png');
      return { rejected: false, message: '' };
    } catch (error) {
      return { rejected: true, message: String(error?.message ?? error) };
    }
  });
  check('IPC 拒绝隐藏缓存图片', hiddenBlocked.rejected, hiddenBlocked.message);

  await page.locator('.doc-index-row', { hasText: '仅登记目录图片' }).first().click();
  await page.waitForSelector('.markdown-body');
  await page.waitForFunction(
    () => {
      const message = document.querySelector('.md-image-fallback')?.textContent ?? '';
      return message.includes('策略拒绝') && message.includes('仅登记');
    },
    null,
    { timeout: 20000 },
  );
  const listedOnlyImgCount = await page.locator('.markdown-body img').count();
  check('仅登记目录图片不产生 <img> 元素', listedOnlyImgCount === 0, `${listedOnlyImgCount} 个`);
  const listedOnlyBlocked = await page.evaluate(async () => {
    try {
      await window.aiwb.readResource(
        '01-个人档案/profile-listed-only.md',
        '../90-历史归档/listed-only.png',
      );
      return { rejected: false, message: '' };
    } catch (error) {
      return { rejected: true, message: String(error?.message ?? error) };
    }
  });
  check('IPC 拒绝仅登记目录图片', listedOnlyBlocked.rejected, listedOnlyBlocked.message);

  await page.screenshot({ path: path.join(evidenceDir, 'p1-image-blocked.png'), fullPage: true });

  // ---------- 2. 正常授权图片仍成功 ----------
  await page.locator('.doc-index-row', { hasText: '正常图片' }).first().click();
  await page.waitForSelector('.markdown-body img', { timeout: 20000 });
  await page.waitForFunction(
    () => {
      const image = document.querySelector('.markdown-body img');
      return image?.complete && image.naturalWidth > 0;
    },
    null,
    { timeout: 20000 },
  );
  const allowedImage = await page
    .locator('.markdown-body img')
    .first()
    .evaluate((element) => ({
      srcPrefix: (element.getAttribute('src') ?? '').slice(0, 22),
      naturalWidth: element.naturalWidth,
      naturalHeight: element.naturalHeight,
    }));
  check(
    '正常授权图片仍可显示',
    allowedImage.naturalWidth > 0 && allowedImage.naturalHeight > 0,
    JSON.stringify(allowedImage),
  );
  check(
    '正常图片使用 data: URL 而非 file:',
    allowedImage.srcPrefix.startsWith('data:image/png'),
    allowedImage.srcPrefix,
  );

  const sourceLabel = await page.locator('.md-figure-source').first().innerText();
  check('图片旁标注主进程确认的来源路径', sourceLabel === '01-个人档案/images/ok.png', sourceLabel);

  await page.screenshot({ path: path.join(evidenceDir, 'p1-image-allowed.png'), fullPage: true });

  // ---------- 3. 渲染层没有任意 file 读取入口 ----------
  const apiSurface = await page.evaluate(() => ({
    keys: Object.keys(window.aiwb).sort(),
    hasNodeRequire: typeof window.require,
    hasProcess: typeof window.process,
  }));
  check(
    'preload API 不包含通用文件读取方法',
    apiSurface.keys.every((key) => !/^(readFile|openPath|openFile|resolvePath)$/.test(key)),
    apiSurface.keys.join(','),
  );
  check('渲染层无 Node require', apiSurface.hasNodeRequire === 'undefined', String(apiSurface.hasNodeRequire));
  check('渲染层无 process 对象', apiSurface.hasProcess === 'undefined', String(apiSurface.hasProcess));

  // 项目页仍可用（确认重构没有破坏索引）
  await page.locator('.nav-item', { hasText: '项目' }).first().click();
  await page.waitForSelector('.project-table');
  const projectRows = await page.locator('.project-row').count();
  check('合成项目仍可浏览', projectRows === 1, `${projectRows} 行`);

  // ---------- 4. 无 console / page 错误、无外部请求 ----------
  check('无外部 HTTP 请求', httpRequests.length === 0, httpRequests.join(' | '));
  check('无 console 错误', consoleErrors.length === 0, consoleErrors.join(' | '));
  check('无页面脚本错误', pageErrors.length === 0, pageErrors.join(' | '));

  exitCode = checks.some((item) => !item.ok) ? 1 : 0;
} catch (error) {
  check('隔离 Electron 回归执行完成', false, error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  if (electronApp) await electronApp.close().catch(() => {});
  if (archiveRoot) await rm(archiveRoot, { recursive: true, force: true });

  const passed = checks.filter((item) => item.ok).length;
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    path.join(evidenceDir, 'p1-electron-report.json'),
    JSON.stringify(
      {
        finishedAt: new Date().toISOString(),
        note: '合成档案根（临时目录）上的 P1 回归；不使用真实档案，不覆盖 docs/evidence。',
        passed,
        failed: checks.length - passed,
        checks,
        consoleErrors,
        pageErrors,
        httpRequests,
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`\nP1 Electron regression: ${passed}/${checks.length} passed`);
  process.exit(exitCode);
}
