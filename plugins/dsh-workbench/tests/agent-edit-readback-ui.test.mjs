import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const styles = ['workbench.css', 'interface.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
const source = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { Workbench } from './Workbench.jsx';",
  "import { createFixtureAdapter } from '../preview/fixture.mjs';",
  "import { normalizeAgentProfile } from '../shared/agent-profile.mjs';",
  "const adapter = createFixtureAdapter();",
  "const read = adapter.getWorkspace;",
  "window.readFixtureWorkspace = read;",
  "const save = adapter.updateAgent;",
  "if (window.testModelDraft) {",
  "  adapter.persistentPreview = true;",
  "  adapter.listDshAgentModels = async () => ({ available: true, default: null, groups: [{ id: 'test', name: '合成供应方', models: [{ id: 'model', name: '合成 DSH 模型' }] }] });",
  "  adapter.getDshAgentModel = async () => ({ selection: null });",
  "  window.modelWrites = [];",
  "  adapter.setDshAgentModel = input => new Promise(resolve => { window.modelWrites.push(input); window.finishModelSave = () => resolve({ selection: input.selection }); });",
  "  adapter.listLocalTextModels = async () => ({ providerId: 'synthetic', defaultModelId: null, modelIds: ['synthetic-local'] });",
  "  adapter.getAgentLocalTextModel = async () => ({ modelId: null });",
  "}",
  "let revision = 'a'.repeat(64);",
  "let grants = [{ path: 'fixture-docs', archiveBindingId: 'fixture-binding', operations: ['read'] }];",
  "window.saveOtherWindow = (path) => { revision = 'b'.repeat(64); grants = path ? [{ ...grants[0], path }] : []; };",
  "window.renameInOtherWindow = async () => { await save({ id: 'fixture-agent-2', name: '合成新名称' }); revision = 'b'.repeat(64); };",
  "let previous;",
  "window.editWrites = [];",
  "let savedPermissionGrants = [];",
  "window.permissionLocationReads = [];",
  "adapter.getArchiveLocation = async () => window.testPermissionDraft",
  "  ? new Promise(resolve => window.permissionLocationReads.push(resolve)) : null;",
  "adapter.getWorkspace = async () => {",
  "  if (window.testPresetExport) {",
  "    const result = await read();",
  "    const agent = result.agents.find(item => item.id === 'fixture-agent-2');",
  "    Object.assign(agent, { skillIds: ['local-test-skill'], archiveGrants: structuredClone(grants) });",
  "    return { ...result, organizationCatalog: { positions: [], skills: [{ id: 'local-test-skill', name: '合成技能' }] } };",
  "  }",
  "  if (window.testModelDraft) return { ...await read(), dshAgentModelsCapability: true, localTextExecutionCapability: true };",
  "  if (window.agentRead === 'offline') throw new Error('fixture read unavailable');",
  "  if (window.testPermissionDraft) {",
  "    const result = await read();",
  "    result.agents.find(item => item.id === 'fixture-agent-2').archiveGrants = structuredClone(savedPermissionGrants);",
  "    return { ...result, projectPilotCapability: true, archiveWorkspaceCapability: true };",
  "  }",
  "  if (window.testConflict) {",
  "    const result = await read();",
  "    const agent = result.agents.find(item => item.id === 'fixture-agent-2');",
  "    Object.assign(agent, { editRevision: revision, archiveGrants: structuredClone(grants) });",
  "    return result;",
  "  }",
  "  if (window.agentRead === 'before') return previous;",
  "  if (window.agentRead === 'permission-mismatch') {",
  "    const result = await read();",
  "    const agent = result.agents.find(item => item.id === window.editWrites[0]);",
  "    agent.archiveGrants = [{ path: 'fixture-other-directory', archiveBindingId: 'fixture-binding', operations: ['read'] }];",
  "    return result;",
  "  }",
  "  return read();",
  "};",
  "adapter.updateAgent = async input => {",
  "  if (window.testModelDraft) { window.editWrites.push(input.id); return save(input); }",
  "  if (window.testPermissionDraft) {",
  "    window.editWrites.push(input);",
  "    savedPermissionGrants = normalizeAgentProfile(input).archiveGrants;",
  "    return { ...await save(input), archiveGrants: savedPermissionGrants };",
  "  }",
  "  if (window.testConflict) {",
  "    window.editWrites.push(input);",
  "    if (input.expectedEditRevision !== revision) throw new Error('agent-edit-conflict');",
  "    const result = await save(input);",
  "    if (input.archiveGrants) grants = structuredClone(input.archiveGrants); revision = 'c'.repeat(64);",
  "    return { ...result, archiveGrants: grants, editRevision: revision };",
  "  }",
  "  window.editWrites.push(input.id);",
  "  previous = await read();",
  "  const result = await save(input);",
  "  return new Promise(resolve => { window.finishEditReply = () => resolve(result); });",
  "};",
  "createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);",
].join('\n');

async function withAgentEditor(options, test) {
  const bundle = (await build({ stdin: { contents: source, resolveDir: fileURLToPath(client), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 640 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(2500);
    await page.route('**/*', route => route.abort());
    if (options.clock) await page.clock.install();
    const html = '<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>';
    if (options.secureContext) {
      const url = 'https://workbench.fixture/';
      await page.route(url, route => route.fulfill({ body: html, contentType: 'text/html' }));
      await page.goto(url);
    } else await page.setContent(html);
    await page.addStyleTag({ content: styles });
    if (options.conflict) await page.evaluate(() => { window.testConflict = true; });
    if (options.permissionDraft) await page.evaluate(() => { window.testPermissionDraft = true; });
    if (options.modelDraft) await page.evaluate(() => { window.testModelDraft = true; });
    if (options.presetExport) await page.evaluate(() => { window.testPresetExport = true; });
    await page.addScriptTag({ content: bundle });
    if (options.inline) { await test({ page }); return; }
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: 'Agent 设置' }).press('Enter');
    const edit = page.getByRole('button', { name: '继续配置成员：资料整理员' });
    await edit.press('Enter');
    const form = page.locator('.agent-management-editor');
    const name = form.getByRole('textbox', { name: '名称', exact: true });
    const submit = form.getByRole('button', { name: '保存', exact: true });
    await test({ page, form, name, submit });
  } finally { await browser.close(); }
}

it('lets a new member take responsibility for a card from the basic profile', () =>
  withAgentEditor({ inline: true, secureContext: true }, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 680 });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: 'Agent 设置' }).click();
    await page.getByRole('button', { name: '新增 Agent', exact: true }).click();
    await page.getByRole('button', { name: '空白创建', exact: true }).click();
    const form = page.getByRole('region', { name: '新增 Agent', exact: true });
    const sections = form.locator('details > summary');
    const cards = sections.filter({ hasText: /^负责的业务卡/u });
    const permissions = sections.filter({ hasText: /^权限设置/u });
    const instructions = sections.filter({ hasText: /^指令与配置包$/u });
    expect((await sections.allTextContents()).slice(0, 2)).toEqual([
      expect.stringMatching(/^负责的业务卡/u), expect.stringMatching(/^权限设置/u),
    ]);
    await form.getByRole('textbox', { name: '名称', exact: true }).fill('合成新成员');
    await cards.press('Enter');
    await form.getByRole('searchbox', { name: '查找业务卡片' }).fill('开源发布核对');
    await form.getByRole('checkbox', { name: /^开源发布核对/u }).check();
    expect(await cards.textContent()).toContain('已选 1 张');
    expect(await permissions.evaluate(node => node.parentElement.open)).toBe(false);
    expect(await instructions.evaluate(node => node.parentElement.open)).toBe(false);
    await form.getByRole('button', { name: '保存', exact: true }).click();
    await form.waitFor({ state: 'hidden' });
    await page.getByText('成员已保存。', { exact: true }).waitFor();
    const profile = await page.evaluate(async () => (await window.readFixtureWorkspace()).agents.find(agent => agent.name === '合成新成员'));
    expect(profile.cardIds).toEqual(['fixture-card-4']);
  }));

it('previews the exact Agent package, cancels without downloading, and rejects an outdated preview', () =>
  withAgentEditor({ presetExport: true }, async ({ page, form, name }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    const downloads = [];
    page.on('download', download => downloads.push(download));
    await form.getByText(/^指令与配置包$/u).click();
    const instructions = form.getByRole('textbox', { name: /^指令 \/ 说明 Markdown/ });
    await instructions.fill('仅填入合成测试指令。\n保留原始换行。');
    await form.getByRole('textbox', { name: '交付内容' }).fill('合成核对清单');

    const openPreview = form.getByRole('button', { name: '预览导出 Agent 配置包' });
    const preview = form.getByRole('region', { name: 'Agent 配置包导出预览' });
    await openPreview.press('Enter');
    const heading = preview.getByRole('heading', { name: '确认导出内容' });
    await expect.poll(() => heading.evaluate(el => el === document.activeElement)).toBe(true);
    await preview.getByText('合成技能', { exact: true }).waitFor();
    await heading.press('Escape');
    await preview.waitFor({ state: 'hidden' });
    await expect.poll(() => openPreview.evaluate(el => el === document.activeElement)).toBe(true);

    await openPreview.press('Enter');
    await name.fill('合成配置接手人');
    const confirm = preview.getByRole('button', { name: '确认下载配置包' });
    await confirm.click();
    await form.getByRole('alert').getByText('拟导出的配置已变化，请重新预览后再下载。').waitFor();
    expect(downloads).toHaveLength(0);

    await openPreview.press('Enter');
    await preview.getByText('合成配置接手人', { exact: true }).waitFor();
    await preview.getByText('查看拟导出的完整指令', { exact: true }).click();
    const shownInstructions = await preview.locator('pre').textContent();
    const downloaded = page.waitForEvent('download', { timeout: 3500 });
    await confirm.press('Enter');
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe('agent-preset.json');
    const chunks = [];
    for await (const chunk of await file.createReadStream()) chunks.push(chunk);
    expect(JSON.parse(Buffer.concat(chunks).toString('utf8'))).toEqual({
      schemaVersion: 1, type: 'agent-preset', profile: {
        name: '合成配置接手人', description: '核对资料完整性', instructions: shownInstructions,
        deliverables: '合成核对清单', skills: ['合成技能'],
      },
    });
    expect(shownInstructions).toBe('仅填入合成测试指令。\n保留原始换行。');
    expect(downloads).toHaveLength(1);
    expect(await page.evaluate(() => window.editWrites)).toEqual([]);
    await preview.waitFor({ state: 'hidden' });
  }), 20_000);

it('rejects a stale card Agent edit and merges only the draft fields the user changed', () =>
  withAgentEditor({ conflict: true, inline: true }, async ({ page }) => {
    await page.getByRole('button', { name: '卡片列表', exact: true }).click();
    await page.getByRole('button', { name: '资料归档核对', exact: true }).click();
    await page.getByRole('button', { name: '编辑卡片资料', exact: true }).click();
    const card = page.getByRole('complementary', { name: '业务卡片详情', exact: true });
    await card.locator('summary').filter({ hasText: /^Agent 配置/ }).click();
    await card.getByRole('button', { name: '编辑当前负责 Agent：资料整理员' }).click();
    const editor = card.getByRole('group', { name: /的名称与职责$/u });
    const name = editor.getByRole('textbox', { name: '名称', exact: true });
    const duty = editor.getByRole('textbox', { name: '职责说明', exact: true });
    const save = editor.getByRole('button', { name: '保存 Agent 信息', exact: true });
    await duty.fill('卡片编辑中的合成职责');
    await page.evaluate(() => window.renameInOtherWindow());
    await save.click();
    await editor.getByRole('alert').getByText('你的草稿仍然保留', { exact: false }).waitFor();
    expect(await duty.inputValue()).toBe('卡片编辑中的合成职责');
    expect(await save.isDisabled()).toBe(true);
    await editor.getByRole('button', { name: '核对当前配置' }).click();
    await editor.getByText('当前保存的名称 · 合成新名称', { exact: true }).waitFor();
    expect(await name.inputValue()).toBe('资料整理员');
    await editor.getByRole('button', { name: '以当前版本继续编辑' }).click();
    expect(await name.inputValue()).toBe('合成新名称');
    expect(await name.evaluate((input) => input === document.activeElement)).toBe(true);
    expect(await duty.inputValue()).toBe('卡片编辑中的合成职责');
    expect(await page.evaluate(() => window.editWrites.length)).toBe(1);
    await save.click();
    await editor.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.editWrites)).toEqual([
      { id: 'fixture-agent-2', name: '资料整理员', description: '卡片编辑中的合成职责', expectedEditRevision: 'a'.repeat(64) },
      { id: 'fixture-agent-2', name: '合成新名称', description: '卡片编辑中的合成职责', expectedEditRevision: 'b'.repeat(64) },
    ]);
  }), 20_000);

it('protects both model drafts when saving or leaving the Agent editor', () =>
  withAgentEditor({ modelDraft: true }, async ({ page, form, name, submit }) => {
    const nav = page.getByRole('navigation', { name: '工作台主导航' });
    const todo = nav.getByRole('button', { name: /^任务/ });
    const trigger = form.getByRole('button', { name: /^此 Agent 使用：/ });
    const project = form.getByRole('combobox', { name: '项目', exact: true });
    const localModel = form.getByRole('combobox', { name: '模型', exact: true });
    const cancel = form.getByRole('button', { name: '取消', exact: true });
    const goToModels = form.getByRole('button', { name: '转到模型设置', exact: true });
    const modelSettings = form.getByRole('region', { name: '模型设置', exact: true });
    const memberHeading = form.getByRole('heading', { name: '编辑 Agent', exact: true });
    const chooseDshModel = async () => {
      await trigger.press('Enter');
      await page.getByRole('option', { name: '合成 DSH 模型', exact: true }).click();
    };
    expect(await modelSettings.isVisible()).toBe(false);
    const dutyBox = await form.getByRole('textbox', { name: '职责', exact: true }).boundingBox();
    const deliverablesBox = await form.getByRole('textbox', { name: '交付内容', exact: true }).boundingBox();
    expect(deliverablesBox.y).toBeCloseTo(dutyBox.y);
    expect(deliverablesBox.x).toBeGreaterThan(dutyBox.x);
    await goToModels.press('Enter');
    await modelSettings.getByRole('heading', { name: '模型设置', exact: true }).and(page.locator(':focus')).waitFor();
    const modelButtonBox = await trigger.boundingBox();
    expect(modelButtonBox.y).toBeGreaterThanOrEqual(0);
    expect(modelButtonBox.y + modelButtonBox.height).toBeLessThanOrEqual(page.viewportSize().height);
    await chooseDshModel();
    await expect.poll(() => submit.isDisabled()).toBe(true);
    await modelSettings.getByRole('button', { name: '返回成员资料', exact: true }).press('Enter');
    await memberHeading.and(page.locator(':focus')).waitFor();
    expect(await trigger.textContent()).toContain('合成 DSH 模型');
    const nameBox = await name.boundingBox();
    const projectBox = await project.boundingBox();
    expect(projectBox.y).toBeCloseTo(nameBox.y);
    expect(projectBox.x).toBeGreaterThan(nameBox.x);
    await todo.press('Enter');
    const navigationNotice = page.getByRole('status').filter({ hasText: '先在模型设置中保存或放弃模型更改' });
    await navigationNotice.waitFor();
    await cancel.press('Enter');
    const confirmation = form.getByRole('group', { name: '放弃成员草稿' });
    await confirmation.getByRole('button', { name: '继续编辑', exact: true }).press('Enter');
    expect(await trigger.textContent()).toContain('合成 DSH 模型');
    await name.fill('资料整理员 模型草稿测试');
    await localModel.selectOption('synthetic-local');
    await form.getByRole('button', { name: '放弃模型更改', exact: true }).press('Enter');
    await trigger.and(page.locator(':focus')).waitFor();
    expect(await submit.isDisabled()).toBe(true);
    await form.getByRole('button', { name: '放弃本机模型更改', exact: true }).press('Enter');
    await localModel.and(page.locator(':focus')).waitFor();
    await navigationNotice.waitFor({ state: 'hidden' });
    expect(await submit.isEnabled()).toBe(true);
    expect(await name.inputValue()).toBe('资料整理员 模型草稿测试');
    expect(await page.evaluate(() => window.editWrites)).toEqual([]);

    await chooseDshModel();
    await form.getByRole('button', { name: '保存模型偏好', exact: true }).press('Enter');
    await form.getByRole('status').filter({ hasText: '正在保存模型偏好' }).waitFor();
    expect(await submit.isDisabled()).toBe(true);
    await cancel.press('Enter');
    await confirmation.getByText(/已提交的保存仍可能完成/).waitFor();
    await confirmation.getByRole('button', { name: '继续编辑', exact: true }).press('Enter');
    await page.evaluate(() => window.finishModelSave());
    await form.getByRole('status').filter({ hasText: 'DSH 模型偏好已保存' }).waitFor();
    expect(await submit.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.modelWrites)).toEqual([
      { agentId: 'fixture-agent-2', expectedSelection: null, selection: { provider: 'test', model: 'model' } },
    ]);
    await submit.press('Enter');
    await form.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '继续配置成员：资料整理员 模型草稿测试' }).waitFor();
    expect(await page.evaluate(() => window.editWrites)).toEqual(['fixture-agent-2']);
  }), 20_000);

it('saves an incomplete role profile, returns to the same list member, and resumes without starting work', () =>
  withAgentEditor({ modelDraft: true }, async ({ page, form, name, submit }) => {
    const initialCount = await page.locator('.agent-management-card').count();
    const roleDescription = form.getByRole('textbox', { name: '职责', exact: true });
    await name.fill('资料整理员 首用草稿');
    await roleDescription.fill('负责归档并整理交付。');
    await submit.press('Enter');
    await form.waitFor({ state: 'hidden' });

    const resumed = page.getByRole('button', { name: '继续配置成员：资料整理员 首用草稿' });
    await resumed.waitFor();
    expect(await page.locator('.agent-management-card').count()).toBe(initialCount);
    const member = page.locator('.agent-management-card').filter({ has: resumed });
    expect(await member.innerText()).toContain('负责归档并整理交付。');
    await resumed.press('Enter');

    const reopened = page.locator('.agent-management-editor');
    expect(await reopened.getByRole('textbox', { name: '名称', exact: true }).inputValue()).toBe('资料整理员 首用草稿');
    expect(await reopened.getByRole('textbox', { name: '职责', exact: true }).inputValue()).toBe('负责归档并整理交付。');
    await reopened.getByRole('button', { name: '转到模型设置', exact: true }).press('Enter');
    await expect.poll(() => reopened.locator('.agent-model-connection-status').count()).toBe(1);
    const modelStatus = await reopened.locator('.agent-model-connection-status').innerText();
    expect(modelStatus).toContain('此 Agent 已选择：跟随 DSH 默认');
    expect(modelStatus).toContain('工作台暂无连接检查记录');
    expect(await page.evaluate(() => window.editWrites)).toEqual(['fixture-agent-2']);
    expect(await page.evaluate(() => window.modelWrites ?? [])).toEqual([]);
  }), 20_000);

it('recovers the Agent archive lookup and validates incomplete permission rows before saving', () =>
  withAgentEditor({ permissionDraft: true, clock: true }, async ({ page, form, name, submit }) => {
    const disclosure = form.locator('.agent-permission-disclosure > summary');
    expect(await disclosure.innerText()).toContain('正在检查档案位置');
    const permissionShortcut = form.getByRole('button', { name: '查看权限设置', exact: true });
    expect(await permissionShortcut.getAttribute('aria-controls')).toBe(await disclosure.locator('..').getAttribute('id'));
    await permissionShortcut.press('Enter');
    await disclosure.and(page.locator(':focus')).waitFor();
    const permissions = form.getByRole('group', { name: '档案目录权限声明' });
    const addDirectory = permissions.getByRole('button', { name: '添加档案目录' });
    await permissions.getByRole('status').filter({ hasText: '正在检查档案位置' }).waitFor();
    expect(await addDirectory.isDisabled()).toBe(true);
    await name.fill('资料整理员 合成权限草稿');
    await page.waitForFunction(() => window.permissionLocationReads.length === 1);
    await page.clock.fastForward(15_100);
    await permissions.getByText('档案位置读取超时。可在此处重试。', { exact: true }).waitFor();
    expect(await disclosure.innerText()).toContain('档案位置需核对');
    expect(await disclosure.innerText()).not.toContain('权限草稿未保存');
    const retry = permissions.getByRole('button', { name: '重新检查档案位置' });
    await retry.press('Enter');
    await page.waitForFunction(() => window.permissionLocationReads.length === 2);
    await page.evaluate(() => window.permissionLocationReads[0](null));
    await permissions.getByRole('status').filter({ hasText: '正在检查档案位置' }).waitFor();
    expect(await retry.getAttribute('aria-disabled')).toBe('true');
    await page.evaluate(() => window.permissionLocationReads[1]({
      root: 'fixture-archive', bindingId: 'fixture-binding', identityValid: true,
    }));
    await expect.poll(() => addDirectory.isEnabled()).toBe(true);
    await retry.and(page.locator(':focus')).waitFor();
    await permissions.getByRole('status').filter({ hasText: '已连接协作档案' }).waitFor();
    const archiveSettings = permissions.getByRole('button', { name: '打开协作档案设置', exact: true });
    expect(await archiveSettings.isDisabled()).toBe(true);
    expect(await form.getByRole('button', { name: '打开协作档案设置', exact: true }).count()).toBe(1);
    expect(await name.inputValue()).toBe('资料整理员 合成权限草稿');
    await addDirectory.press('Enter');
    const path = permissions.getByRole('textbox', { name: '档案子目录' });
    const read = permissions.getByRole('checkbox', { name: '读取', exact: true });

    await disclosure.press('Enter');
    expect(await disclosure.innerText()).toContain('权限草稿未保存 · 有未完成项');
    await submit.press('Enter');
    await path.and(page.locator(':focus')).waitFor();
    await permissions.getByText('请填写档案子目录。', { exact: true }).waitFor();
    expect(await path.getAttribute('aria-invalid')).toBe('true');
    expect(await page.evaluate(() => window.editWrites.length)).toBe(0);

    await path.fill('合成目录');
    await submit.press('Enter');
    await read.and(page.locator(':focus')).waitFor();
    await permissions.getByText('请至少选择一项操作，或移除此目录。', { exact: true }).waitFor();
    expect(await read.evaluate(el => document.getElementById(el.getAttribute('aria-describedby')).textContent)).toContain('至少选择一项操作');
    await read.press('Space');
    await path.fill('F:\\合成目录');
    await submit.press('Enter');
    await path.and(page.locator(':focus')).waitFor();
    await permissions.getByText('请填写有效的相对目录，例如「02-项目档案/项目名」。', { exact: true }).waitFor();
    expect(await permissions.getByText('暂无完整的读取声明。', { exact: true }).isVisible()).toBe(true);
    expect(await page.evaluate(() => window.editWrites.length)).toBe(0);

    await path.fill('02-项目档案/合成项目');
    expect(await disclosure.innerText()).toContain('1 条读取声明匹配当前档案 · 权限草稿未保存');
    const changes = permissions.getByRole('region', { name: '本次目录声明变更' });
    await changes.getByText('已保存 无声明 → 草稿 读取', { exact: true }).waitFor();
    await submit.press('Enter');
    await form.waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.editWrites.map(edit => edit.archiveGrants))).toEqual([
      [{ path: '02-项目档案/合成项目', archiveBindingId: 'fixture-binding', operations: ['read'] }],
    ]);
    await page.getByRole('button', { name: '继续配置成员：资料整理员 合成权限草稿' }).press('Enter');
    expect(await disclosure.innerText()).toContain('1 条目录声明');
    expect(await disclosure.innerText()).not.toContain('权限草稿未保存');
    await disclosure.press('Enter');
    expect(await archiveSettings.isEnabled()).toBe(true);
    expect(await changes.count()).toBe(0);
    const writeDeclaration = permissions.getByRole('checkbox', { name: '修改', exact: true });
    await writeDeclaration.press('Space');
    await changes.getByText('已保存 读取 → 草稿 读取、修改', { exact: true }).waitFor();
    await writeDeclaration.press('Space');
    expect(await changes.count()).toBe(0);
    await permissions.getByRole('button', { name: '移除目录：02-项目档案/合成项目', exact: true }).press('Enter');
    await changes.getByText('已保存 读取 → 草稿 无声明', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.editWrites.length)).toBe(1);
  }), 11_000);

it('keeps an Agent draft until the current configuration confirms a delayed edit', () => withAgentEditor({ clock: true }, async ({ page, form, name, submit }) => {
    await name.fill('资料整理员 合成更新');
    await submit.press('Enter');
    await page.waitForFunction(() => typeof window.finishEditReply === 'function');
    expect(await submit.evaluate(button => button === document.activeElement)).toBe(true);
    expect(await submit.getAttribute('aria-disabled')).toBe('true');
    await page.keyboard.press('Enter');
    expect(await page.evaluate(() => window.editWrites.length)).toBe(1);
    await page.clock.fastForward(15_100);
    const verify = form.getByRole('button', { name: '核对保存结果', exact: true });
    await verify.waitFor();
    await expect.poll(() => verify.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await submit.isDisabled()).toBe(true);
    expect(await name.inputValue()).toBe('资料整理员 合成更新');
    await page.getByRole('button', { name: '继续配置成员：内容观察员' }).press('Enter');
    await page.getByText('请先核对当前 Agent 的保存结果。', { exact: true }).waitFor();
    expect(await name.inputValue()).toBe('资料整理员 合成更新');

    await page.evaluate(() => { window.agentRead = 'offline'; });
    await verify.press('Enter');
    await form.getByText('暂时无法读取该 Agent 的当前配置。可在原处重试。', { exact: true }).waitFor();
    expect(await verify.evaluate(el => el === document.activeElement)).toBe(true);

    await page.evaluate(() => { window.agentRead = 'before'; });
    await verify.press('Enter');
    await form.getByText('当前配置与提交内容仍有差异。已保留草稿，可继续核对。', { exact: true }).waitFor();
    expect(await submit.isDisabled()).toBe(true);
    expect(await name.inputValue()).toBe('资料整理员 合成更新');

    await page.evaluate(() => { window.agentRead = 'permission-mismatch'; });
    await verify.press('Enter');
    await form.getByText('当前配置与提交内容仍有差异。已保留草稿，可继续核对。', { exact: true }).waitFor();
    expect(await submit.isDisabled()).toBe(true);

    await page.evaluate(() => { window.agentRead = undefined; });
    await verify.press('Enter');
    const updated = page.getByRole('button', { name: '继续配置成员：资料整理员 合成更新' });
    await updated.waitFor();
    await expect.poll(() => updated.evaluate(el => el === document.activeElement)).toBe(true);
    await page.evaluate(() => window.finishEditReply());
    expect(await form.count()).toBe(0);
    expect(await page.evaluate(() => window.editWrites.length)).toBe(1);
}), 20_000);

it.each([
  ['retains the other window’s revocation', null, null, null],
  ['accepts the current value for an overlapping field', '采用当前字段值', 'other-window', 'other-window'],
  ['restores an explicitly selected draft value', '保留我的字段值', 'other-window', 'my-draft'],
])('%s while keeping an independent edit in the Agent draft', (_scenario, resolution, freshPath, expectedPath) => withAgentEditor({ conflict: true }, async ({ page, form, name, submit }) => {
  const permission = form.locator('.agent-permission-disclosure');
  await permission.locator('summary').press('Enter');
  const path = permission.getByPlaceholder('例如：02-项目档案/项目名');
  expect(await path.inputValue()).toBe('fixture-docs');
  await name.fill('资料整理员 草稿');
  if (resolution) await path.fill('my-draft');
  await page.evaluate(path => window.saveOtherWindow(path), freshPath);
  await submit.press('Enter');

  const readCurrent = form.getByRole('button', { name: '读取当前配置', exact: true });
  await readCurrent.waitFor();
  const feedbackWidth = await form.locator('.agent-edit-save-feedback').evaluate(el => el.getBoundingClientRect().width);
  const actionsWidth = await form.locator('.agent-desktop-draft-actions').evaluate(el => el.getBoundingClientRect().width);
  expect(feedbackWidth).toBeCloseTo(actionsWidth, 0);
  await expect.poll(() => readCurrent.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await submit.isDisabled()).toBe(true);
  expect(await name.inputValue()).toBe('资料整理员 草稿');
  expect(await path.inputValue()).toBe(resolution ? 'my-draft' : 'fixture-docs');

  if (!resolution) {
    await page.evaluate(() => { window.agentRead = 'offline'; });
    await readCurrent.press('Enter');
    await form.getByText('暂时无法读取可编辑的当前配置。草稿已保留，可以重试。', { exact: true }).waitFor();
    await page.evaluate(() => { window.agentRead = undefined; });
  }
  await readCurrent.press('Enter');
  if (resolution) {
    await form.getByText(/以下字段被双方修改：档案目录权限/).waitFor();
    await form.getByRole('button', { name: resolution, exact: true }).press('Enter');
  }
  await expect.poll(() => name.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await name.inputValue()).toBe('资料整理员 草稿');
  if (expectedPath) expect(await path.inputValue()).toBe(expectedPath);
  else expect(await path.count()).toBe(0);
  expect(await page.evaluate(() => window.editWrites.length)).toBe(1);

  await submit.press('Enter');
  const updated = page.getByRole('button', { name: '继续配置成员：资料整理员 草稿' });
  await updated.waitFor();
  expect(await page.evaluate(() => window.editWrites.map(({ expectedEditRevision, archiveGrants }) => [expectedEditRevision, archiveGrants.map(grant => grant.path)]))).toEqual([
    ['a'.repeat(64), [resolution ? 'my-draft' : 'fixture-docs']],
    ['b'.repeat(64), expectedPath ? [expectedPath] : []],
  ]);
}), 20_000);
