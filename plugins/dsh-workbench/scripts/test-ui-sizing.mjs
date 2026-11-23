import fs from 'node:fs';
import { canvasBaselineEvidence } from './ui-baseline-evidence.mjs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// No Host, HTTP server, archive, model, or persisted database is used by this test.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '../..');
const require = createRequire(path.join(process.env.UI_TEST_DEPENDENCY_ROOT || repo, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright-core');
const evidence = process.env.UI_TEST_OUTPUT;
assert.ok(evidence, 'Set UI_TEST_OUTPUT to an isolated evidence directory');
fs.mkdirSync(evidence, { recursive: true });
const source = (name) => fs.readFileSync(path.join(root, 'src/client', name), 'utf8');
const candidateCss = source('interface.css');
const baselinePath = process.env.UI_BASELINE_CSS ? path.resolve(process.env.UI_BASELINE_CSS) : null;
const baselineCss = baselinePath ? fs.readFileSync(baselinePath, 'utf8') : null;
const canvasParity = canvasBaselineEvidence(candidateCss, baselineCss, baselinePath);
const result = await build({
  stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {Workbench} from './src/client/Workbench.jsx';
    import {createFixtureAdapter} from './src/preview/fixture.mjs';
    createRoot(document.getElementById('root')).render(<Workbench adapter={createFixtureAdapter()} preview={true}/>);`, loader: 'jsx', resolveDir: root },
  nodePaths: [path.join(process.env.UI_TEST_DEPENDENCY_ROOT || repo, 'node_modules')],
  bundle: true, write: false, outfile: 'app.js', platform: 'browser', format: 'iife',
  define: { __WORKBENCH_BUILT_AT__: JSON.stringify('2026-11-18T00:00:00Z') },
});
const context = await chromium.launchPersistentContext(path.join(evidence, 'edge-profile'), {
  executablePath: process.env.UI_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
});
const errors = [];
const measurements = [];
try {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', route => route.abort());
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.setContent('<html><head><meta charset="utf-8"></head><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>');
  await page.addStyleTag({ content: source('workbench.css') });
  for (const file of result.outputFiles.filter(file => file.path.endsWith('.css'))) await page.addStyleTag({ content: file.text });
  const style = await page.addStyleTag({ content: baselineCss ?? candidateCss });
  await page.addScriptTag({ content: result.outputFiles.find(file => file.path.endsWith('.js')).text });
  await page.getByRole('button', { name: /Agent 设置/ }).waitFor();
  const canvasSnapshot = () => page.locator('.graph-overview').evaluateAll(roots => roots.flatMap(root => [root, ...root.querySelectorAll('*')].map(e => {
    const rect = e.getBoundingClientRect(); const css = getComputedStyle(e);
    return { cls: e.className, width: rect.width, height: rect.height, font: css.font, padding: css.padding, border: css.border, background: css.backgroundColor };
  })));
  if (canvasParity.status === 'pending') {
  // The graph performs an initial ResizeObserver fit; wait for geometry to settle.
  let canvasBefore;
  let stable = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const next = await canvasSnapshot();
    if (JSON.stringify(next) === JSON.stringify(canvasBefore)) { stable = true; break; }
    canvasBefore = next;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  assert.ok(stable, 'Canvas geometry did not settle before comparison');
  assert.ok(canvasBefore.length > 0, 'Canvas must actually be mounted');
  await style.evaluate((element, text) => { element.textContent = text; }, source('interface.css'));
  assert.deepEqual(await canvasSnapshot(), canvasBefore, 'Non-canvas CSS must preserve canvas geometry and styles');
  canvasParity.status = 'passed';
  canvasParity.elementsCompared = canvasBefore.length;
  } else {
    await style.evaluate((element, text) => { element.textContent = text; }, candidateCss);
  }
  await page.getByRole('button', { name: /Agent 设置/ }).click();
  await page.getByRole('button', { name: '新增 Agent', exact: true }).click();
  const assistant = page.getByRole('button', { name: 'Agent 创建助手', exact: true });
  const assistantWidths = [];
  for (const width of [960, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    assistantWidths.push((await assistant.boundingBox()).width);
  }
  assert.equal(assistantWidths[0], assistantWidths[1], 'Action buttons should not stretch with their grid track');
  await page.getByRole('button', { name: '空白创建', exact: true }).click();
  const nameInput = page.getByLabel('名称', { exact: true });
  await page.getByText('岗位说明用于介绍工作，不改变权限。', {exact:true}).waitFor();
  await page.getByText('技能说明只介绍能力，不加载文件或脚本，也不授予权限。', {exact:true}).waitFor();
  await nameInput.fill('界面尺寸检查（合成草稿，不保存）');
  for (const width of [390, 640, 960, 1280, 1920, 2560, 3840]) {
    await page.setViewportSize({ width, height: 1000 });
    const metrics = await nameInput.evaluate(e => ({ width: e.getBoundingClientRect().width, height: e.getBoundingClientRect().height, fontSize: getComputedStyle(e).fontSize }));
    const overflow = await page.evaluate(() => ({ document: document.documentElement.scrollWidth > innerWidth, panels: [...document.querySelectorAll('.workspace-page, .agent-management-editor')].some(e => e.scrollWidth > e.clientWidth + 1) }));
    assert.equal(overflow.document, false, `Document overflow at ${width}`);
    assert.equal(overflow.panels, false, `Panel overflow at ${width}`);
    assert.equal(metrics.height, width <= 650 ? 44 : 40);
    assert.equal(metrics.fontSize, '14px');
    assert.ok(metrics.width <= (width <= 650 ? width : 480), `Form grew too wide at ${width}`);
    measurements.push({ viewport: width, ...metrics });
    await page.locator('.workspace-page').evaluate(e => { e.scrollTop = 0; });
    await page.screenshot({ path: path.join(evidence, `agent-form-${width}.png`), fullPage: true });
  }
  assert.equal(measurements[3].width, measurements[4].width);
  assert.equal(measurements[4].width, measurements[5].width);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.evaluate(() => { document.documentElement.style.zoom = '1.25'; });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: path.join(evidence, 'agent-form-zoom125.png'), fullPage: true });
  await page.evaluate(() => { document.documentElement.style.zoom = ''; });
  await page.getByText('业务卡、权限与指令', { exact: true }).click();
  assert.ok(await page.getByText('档案目录权限声明', { exact: true }).isVisible());
  await page.getByText('业务卡、权限与指令', { exact: true }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '新增 Agent', exact: true }).click();
  await page.getByRole('button', { name: '空白创建', exact: true }).click();
  assert.equal(await nameInput.inputValue(), '', 'Cancel must discard the fixture draft');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: /^待办/ }).click();
  for (const width of [640, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: path.join(evidence, `todo-${width}.png`), fullPage: true });
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const button = page.locator('.workspace-page .button').first();
  if (await button.isVisible()) {
    await button.hover();
    assert.equal(await button.evaluate(e => getComputedStyle(e).transform), 'none');
  }
  // Synthetic sizing contract for controls reused in wide settings/detail panels.
  // Keep editors fluid and canvas styles outside this opt-in surface.
  await page.setContent('<div class="workbench"><section class="wb-ui-surface" style="display:grid;gap:12px"><button class="button">保存设置</button><label>名称<input style="width:100%"></label><label>次数<input type="number" style="width:100%"></label><textarea style="width:100%">合成多行编辑器</textarea></section></div>');
  const controlStyle = await page.addStyleTag({ content: baselineCss ?? candidateCss });
  let controlBaseline = null;
  if (baselineCss) {
    await page.setViewportSize({ width: 3840, height: 900 });
    controlBaseline = await page.locator('input:not([type])').evaluate(e => e.getBoundingClientRect().width);
    await controlStyle.evaluate((e, css) => { e.textContent = css; }, candidateCss);
  }
  const controlSizing = [];
  for (const width of [390, 1280, 2560, 3840]) {
    await page.setViewportSize({ width, height: 900 });
    const m = await page.locator('.wb-ui-surface').evaluate(e => Object.fromEntries(['button','input:not([type])','input[type="number"]','textarea'].map(selector => [selector, e.querySelector(selector).getBoundingClientRect().width])));
    assert.ok(m.button < 200);
    assert.ok(m['input:not([type])'] <= 480);
    assert.ok(m['input[type="number"]'] <= 224);
    assert.ok(m.textarea > width - 40, 'Long editors remain fluid');
    controlSizing.push({viewport:width,...m});
  }
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ passed: true, runtime: 'Isolated Edge + installed React; synthetic in-memory fixture, not DSH Host', measurements, assistantWidths, canvasParity, controlBaseline, controlSizing, checks: ['No panel/document overflow 390–3840', 'Stable desktop control height and font size', 'Capped form width', 'Cancel and reopen', 'Permission disclosure retained', '125% CSS zoom (not OS DPI)', 'Reduced motion', ...(canvasParity.status === 'passed' ? ['Canvas geometry/style parity'] : [])], errors }, null, 2));
  console.log('UI sizing and interaction checks passed');
} finally { await context.close(); }
