import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reads the editable organization catalog on entering Agent settings, with a scoped retry', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      const skill = { id: 'fixture-skill', name: '合成停用技能', description: '完整技能说明',
        isTemplate: false, catalog: { status: 'disabled', sourceKind: 'manual', applicability: '合成场景' } };
      const positions = [
        { id: 'fixture-position-1', name: '合成项目管理', description: '计划与交付' },
        { id: 'fixture-position-2', name: '合成质量复核', description: '独立复核' },
      ];
      const organizationCatalog = { positions, skills: [skill], samplePositions: [], sampleSkills: [] };
      window.overviewReads = [];
      window.catalogReads = 0;
      window.skillWrites = [];
      window.rejectNextSkillSave = true;
      window.skillSaveAttempts = 0;
      const adapter = {
        scopedOrganizationCatalog: true,
        getWorkspaceOverview: async (revision, includeCatalog = true) => {
          window.overviewReads.push(includeCatalog);
          return { cards: [], agents: [], handoffs: [], overviewHandoffs: [], todoOverviewCapability: true,
            ...(includeCatalog ? { organizationCatalog } : {}) };
        },
        async getOrganizationCatalog() {
          window.catalogReads += 1;
          if (window.catalogReads === 1) throw new Error('合成目录暂不可用');
          return new Promise(resolve => { window.finishCatalog = () => resolve(organizationCatalog); });
        },
        async getWorkspace() { throw new Error('Unexpected full workspace read'); },
        async updateSkill(input) {
          window.skillSaveAttempts += 1;
          if (window.rejectNextSkillSave) {
            window.rejectNextSkillSave = false;
            return new Promise((resolve, reject) => {
              window.rejectPendingSkillSave = () => reject(new Error('合成保存失败'));
            });
          }
          window.skillWrites.push(input);
          const saved = { ...skill, ...input };
          organizationCatalog.skills = [saved];
          return saved;
        },
      };
      createRoot(document.getElementById('root')).render(React.createElement(Workbench, { adapter }));
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser',
    format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    await page.clock.install();
    await page.addScriptTag({ content: bundle });
    const navigation = page.getByRole('navigation', { name: '工作台主导航' });
    const reads = () => page.evaluate(() => window.overviewReads);
    await expect.poll(reads).toEqual([false]);
    await navigation.getByRole('button', { name: /^任务/u }).click();
    expect(await reads()).toEqual([false]);
    expect(await page.evaluate(() => window.catalogReads)).toBe(0);
    const management = navigation.locator('.workbench-management > summary');
    await management.press('Enter');
    const agentSettings = navigation.getByRole('button', { name: /Agent 设置/ });
    await agentSettings.press('Enter');
    const readStatus = page.getByRole('status').filter({ hasText: '岗位与技能目录读取失败' });
    await readStatus.waitFor();
    await page.getByText('查看读取错误', { exact: true }).press('Enter');
    await page.getByText('合成目录暂不可用', { exact: true }).waitFor();
    const retry = page.getByRole('button', { name: '重新读取', exact: true });
    await retry.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在读取岗位与技能目录' }).waitFor();
    await expect.poll(() => retry.getAttribute('aria-disabled')).toBe('true');
    await retry.and(page.locator(':focus')).waitFor();
    await page.waitForFunction(() => typeof window.finishCatalog === 'function');
    await page.clock.fastForward(5001);
    await page.getByRole('status').filter({ hasText: '本机读取耗时较长' }).waitFor();
    await retry.press('Enter');
    expect(await page.evaluate(() => window.catalogReads)).toBe(2);
    await page.evaluate(() => window.finishCatalog());
    await management.and(page.locator(':focus')).waitFor();
    await page.getByText('岗位与技能配置', { exact: true }).click();
    const position = page.getByRole('button', { name: '编辑岗位 合成项目管理', exact: true });
    expect(await page.getByRole('button', { name: '编辑岗位 合成质量复核', exact: true }).count()).toBe(1);
    await position.press('Enter');
    const positionEditor = page.getByRole('group', { name: '编辑岗位草稿' });
    await expect.poll(() => positionEditor.getByLabel('名称', { exact: true }).evaluate(node => node === document.activeElement)).toBe(true);
    await positionEditor.getByRole('button', { name: '放弃草稿' }).press('Enter');
    await expect.poll(() => position.evaluate(node => node === document.activeElement)).toBe(true);
    const skillButton = page.getByRole('button', { name: '编辑技能 合成停用技能' });
    await skillButton.press('Enter');
    const editor = page.getByRole('group', { name: '编辑技能草稿' });
    await expect.poll(() => editor.getByLabel('名称', { exact: true }).evaluate(node => node === document.activeElement)).toBe(true);
    expect(await editor.getByLabel('工作说明').inputValue()).toBe('完整技能说明');
    expect(await editor.getByLabel('目录状态').inputValue()).toBe('disabled');
    await editor.getByLabel('工作说明').fill('已编辑合成技能');
    const save = editor.getByRole('button', { name: '保存配置', exact: true });
    await save.press('Enter');
    await editor.getByRole('status').filter({ hasText: '正在保存配置' }).waitFor();
    expect(await save.getAttribute('aria-disabled')).toBe('true');
    await save.press('Enter');
    expect(await page.evaluate(() => window.skillSaveAttempts)).toBe(1);
    await page.evaluate(() => window.rejectPendingSkillSave());
    await editor.getByRole('alert').filter({ hasText: '合成保存失败' }).waitFor();
    expect(await editor.getByLabel('工作说明').inputValue()).toBe('已编辑合成技能');
    await expect.poll(() => save.evaluate(node => node === document.activeElement)).toBe(true);
    await save.press('Enter');
    await page.getByText('技能配置已保存；未授予权限', { exact: true }).waitFor();
    await expect.poll(() => skillButton.evaluate(node => node === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => window.skillWrites)).toMatchObject([{ id: 'fixture-skill', description: '已编辑合成技能' }]);
    expect(await reads()).toEqual([false]);
    expect(await page.evaluate(() => window.catalogReads)).toBe(2);
  } finally {
    await browser.close();
  }
}, 30_000);

it('reads the controlled patrol only while open and recovers without treating an outage as empty', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      let patrolReads = 0;
      window.patrolReads = () => patrolReads;
      window.patrolWrites = 0;
      const card = { id: 'synthetic-card', title: '合成巡查卡', projectName: '合成项目', metrics: [] };
      const planCard = { ...card, id: 'synthetic-plan-card', projectName: '合成计划项目' };
      const lifecycleCard = { ...card, id: 'synthetic-lifecycle-card', projectName: '合成生命周期项目' };
      const archivedGrant = { grantId: 'synthetic-archived-grant', projectName: '仅有授权记录的项目', status: 'expired',
        expiresAt: '2026-11-22T18:30:00.000Z', patrols: 1, maxPatrols: 3, dispatches: 0, maxDispatches: 1, modelRequests: 1, maxModelRequests: 2 };
      const activeGrant = (grantId, projectName) => ({ ...archivedGrant, grantId, projectName, status: 'active', expiresAt: '2099-11-22T18:30:00.000Z' });
      const task = { id: 'synthetic-patrol-task', requestId: 'synthetic-request', cardId: 'synthetic-retired-card',
        goal: '合成巡查任务：核对归档回执', createdAt: '2026-11-21T10:00:00.000Z', execution: { status: 'completed' },
        snapshot: { card: { title: '合成历史卡' }, agent: { name: '合成巡查员' } } };
      const overview = { cards: [card, planCard, lifecycleCard], agents: [], handoffs: [], overviewHandoffs: [task],
        ceoControlledPatrolCapability: true, todoOverviewCapability: true, taskDetailScopeCapability: true };
      const adapter = {
        sharedBridge: true,
        getWorkspaceOverview: async () => window.movePatrolCards ? { ...overview,
          cards: overview.cards.map(item => item === card || item === planCard
            ? { ...item, projectName: item.projectName + '（已调整）' } : item),
        } : overview,
        getWorkspaceDetail: async cardId => ({ ...overview, detailCardId: cardId, handoffs: cardId === task.cardId ? [task] : [] }),
        getHandoff: async id => id === task.id ? task : null,
        listCardLinks: async () => ({ links: [] }),
        getCeoControlledPatrolState: async () => {
          const attempt = ++patrolReads;
          if (window.failAfterPatrolReceipt) throw new Error('合成：已签发，暂时无法读回巡查记录');
          if (attempt === 1) await new Promise((resolve, reject) => { window.finishFirstPatrolRead = () => reject(new Error('合成记录读取失败')); });
          if (attempt === 4) await new Promise(resolve => { window.finishLatePatrolRead = resolve; });
          return { grants: attempt < 5 ? [archivedGrant, activeGrant('synthetic-plan-grant', planCard.projectName),
            activeGrant('synthetic-lifecycle-grant', lifecycleCard.projectName)] : [],
            occurrences: attempt < 5 || window.showPatrolHistory ? [{ occurrenceId: 'synthetic-occurrence', status: 'outcome_unknown',
            projectName: '读回状态 ' + attempt, handoffId: 'synthetic-missing-task' }, { occurrenceId: 'synthetic-completed', status: 'completed',
            projectName: '仅有历史记录的项目', handoffId: task.id, triggerSource: 'plugin-lifecycle', scheduledAt: '2026-11-21T10:00:00.000Z' }] : [], lifecyclePatrol: {
            enabled: false, running: false, intervalMinutes: 60, grantId: 'synthetic-lifecycle-grant',
            lastCheckAt: '2026-11-22T18:00:00.000Z', stoppedAt: '2026-11-22T18:30:00.000Z',
          } };
        },
      };
      for (const name of ['previewCeoControlledPatrolGrant', 'issueCeoControlledPatrolGrant', 'revokeCeoControlledPatrolGrant',
        'createCeoControlledSchedule', 'disableCeoSchedule', 'configureCeoLifecyclePatrol'])
        adapter[name] = async () => { window.patrolWrites += 1; throw new Error('Unexpected write'); };
      const previewResult = (digest, input) => ({ previewDigest: digest, cardId: input.cardId,
        projectName: window.previewOtherProject ? '合成另一项目' : card.projectName,
        modelRoute: { provider: 'fixture', model: 'fixture' } });
      adapter.previewCeoControlledPatrolGrant = async (input) => {
        if (!window.allowPatrolGrantFixture) throw new Error('Unexpected preview');
        window.patrolPreviews = (window.patrolPreviews ?? 0) + 1;
        if (window.patrolPreviews === 1) return new Promise(resolve => { window.finishLatePatrolPreview = () => resolve(previewResult('old', input)); });
        return previewResult('current', input);
      };
      adapter.issueCeoControlledPatrolGrant = async (input) => {
        if (!window.allowPatrolGrantFixture) throw new Error('Unexpected issue');
        (window.patrolIssueInputs ??= []).push(input);
        window.failAfterPatrolReceipt = true;
        return { grantId: 'synthetic-issued-grant' };
      };
      createRoot(document.getElementById('root')).render(React.createElement(Workbench, { adapter }));
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser',
    format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', timezoneId: 'Asia/Hong_Kong' });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.abort());
    await page.clock.install();
    await page.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    await page.addStyleTag({ content: ['workbench.css', 'interface.css', 'CeoControlledPatrolPanel.css']
      .map(file => readFileSync(new URL('../src/client/' + file, import.meta.url), 'utf8')).join('\n') });
    await page.addScriptTag({ content: bundle });
    const summary = page.getByText('CEO受控巡查与恢复', { exact: true });
    const panel = page.getByRole('region', { name: 'CEO 受控巡查', exact: true });
    const recovery = page.getByRole('region', { name: '受控巡查待核对事项' });
    const project = panel.locator('label').filter({ hasText: /^项目(?!任务卡)/u }).locator('select');
    const interval = panel.locator('.ceo-lifecycle-settings label').filter({ hasText: /^运行间隔/u }).locator('select');
    const reads = () => page.evaluate(() => window.patrolReads());
    await summary.waitFor();
    expect(await reads()).toBe(0);
    await summary.click();
    await panel.getByRole('status').filter({ hasText: '正在读取巡查记录' }).waitFor();
    expect(await panel.getByText('此项目暂无授权或任务记录。', { exact: true }).count()).toBe(0);
    await page.waitForFunction(() => typeof window.finishFirstPatrolRead === 'function');
    await page.evaluate(() => window.finishFirstPatrolRead());
    await panel.getByRole('alert').filter({ hasText: '巡查记录读取失败' }).waitFor();
    const refresh = panel.getByRole('button', { name: '刷新巡查记录', exact: true });
    await refresh.press('Enter');
    await recovery.getByText('读回状态 2', { exact: true }).waitFor();
    expect(await reads()).toBe(2);
    for (const iso of ['2026-11-22T18:00:00.000Z', '2026-11-22T18:30:00.000Z']) {
      const stamp = panel.locator(`time[datetime="${iso}"]`);
      expect(await stamp.getAttribute('title')).toBe(iso);
      expect(await stamp.textContent()).toBe(await page.evaluate(value => new Date(value).toLocaleString(), iso));
    }
    expect(await recovery.getByRole('button', { name: '继续启动已排队任务' }).count()).toBe(0);
    const grantForm = panel.getByRole('region', { name: '签发受控巡查授权', exact: true });
    const grantHint = grantForm.getByRole('status');
    const previewGrant = grantForm.getByRole('button', { name: '预览授权范围', exact: true });
    await grantHint.filter({ hasText: '请选择要授权的项目' }).waitFor();
    await project.selectOption('合成项目');
    const card = panel.getByRole('combobox', { name: '项目任务卡', exact: true });
    await card.selectOption('synthetic-card');
    await grantHint.filter({ hasText: '请选择将来的授权到期时间' }).waitFor();
    const expiry = grantForm.getByLabel('授权到期时间', { exact: true });
    await expiry.fill('2099-12-01T12:00');
    await grantHint.filter({ hasText: '授权到期时间不能超过 30 天' }).waitFor();
    expect(await previewGrant.isDisabled()).toBe(true);
    const validExpiry = await page.evaluate(() => {
      const deadline = new Date(Date.now() + 86_400_000);
      return new Date(deadline.getTime() - deadline.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    });
    await expiry.fill(validExpiry);
    const patrolLimit = panel.getByRole('spinbutton', { name: '最多巡查次数', exact: true });
    await patrolLimit.fill('3');
    await grantHint.filter({ hasText: '最多派发次数请输入 0–1000 的整数' }).waitFor();
    await grantForm.getByRole('spinbutton', { name: '最多派发次数', exact: true }).fill('0');
    await grantForm.getByRole('spinbutton', { name: '最多模型请求次数', exact: true }).fill('2');
    expect(await previewGrant.isEnabled()).toBe(true);
    const schedule = panel.getByRole('region', { name: '受控计划', exact: true });
    const scheduleProject = schedule.getByRole('combobox', { name: '计划项目', exact: true });
    const scheduleGrant = schedule.getByRole('combobox', { name: '授权', exact: true });
    await schedule.getByRole('status').filter({ hasText: '此项目暂无有效授权' }).waitFor();
    await scheduleProject.selectOption('合成计划项目');
    await scheduleGrant.selectOption('synthetic-plan-grant');
    const createSchedule = schedule.getByRole('button', { name: '创建并启用受控计划', exact: true });
    await schedule.getByRole('combobox', { name: '频率', exact: true }).selectOption('daily');
    await schedule.getByLabel('每日时间', { exact: true }).fill('08:15');
    const zone = schedule.getByLabel('时区', { exact: true });
    await zone.fill('Invalid/Zone');
    await schedule.getByRole('status').filter({ hasText: '请输入有效时区' }).waitFor();
    expect(await createSchedule.isDisabled()).toBe(true);
    expect(await createSchedule.evaluate(node => document.getElementById(node.getAttribute('aria-describedby'))?.textContent)).toContain('请输入有效时区');
    await zone.fill('Asia/Hong_Kong');
    await schedule.getByRole('status').filter({ hasText: '最多计划次数请输入' }).waitFor();
    await schedule.getByRole('combobox', { name: '频率', exact: true }).selectOption('interval');
    await schedule.getByRole('spinbutton', { name: '间隔秒数', exact: true }).fill('59');
    await schedule.getByRole('status').filter({ hasText: '间隔秒数请输入 60–604800 的整数' }).waitFor();
    await schedule.getByRole('spinbutton', { name: '间隔秒数', exact: true }).fill('900');
    await schedule.getByRole('spinbutton', { name: '最多计划次数', exact: true }).fill('2');
    await panel.getByText('生命周期设置', { exact: true }).click();
    const lifecycleProject = panel.getByRole('combobox', { name: '生命周期项目', exact: true });
    const lifecycleGrant = panel.getByRole('combobox', { name: '生命周期巡查授权', exact: true });
    expect(await lifecycleProject.inputValue()).toBe('合成生命周期项目');
    expect(await lifecycleGrant.inputValue()).toBe('synthetic-lifecycle-grant');
    await lifecycleProject.selectOption('合成计划项目');
    await lifecycleProject.selectOption('合成生命周期项目');
    await lifecycleGrant.selectOption('synthetic-lifecycle-grant');
    await interval.selectOption('30');
    expect(await scheduleProject.inputValue()).toBe('合成计划项目');
    expect(await scheduleGrant.inputValue()).toBe('synthetic-plan-grant');
    expect(await schedule.getByRole('button', { name: '创建并启用受控计划' }).isEnabled()).toBe(true);
    const records = panel.getByRole('region', { name: '授权与任务记录', exact: true });
    const recordProject = records.getByRole('combobox', { name: '记录项目', exact: true });
    await records.getByText('此项目暂无授权或任务记录。', { exact: true }).waitFor();
    await recordProject.selectOption('仅有授权记录的项目');
    await records.getByText(/^已过期 · 到期/u).waitFor();
    await records.getByRole('status').filter({ hasText: '1 项授权 · 0 条任务记录' }).waitFor();
    await recordProject.selectOption('读回状态 2');
    await records.getByText('synthetic-missing-task', { exact: true }).waitFor();
    expect(await records.getByRole('button', { name: /^查看关联任务/ }).count()).toBe(0);
    await recordProject.selectOption('仅有历史记录的项目');
    await records.getByText('已完成', { exact: true }).waitFor();
    await records.getByText('合成巡查任务：核对归档回执', { exact: true }).waitFor();
    await records.getByRole('status').filter({ hasText: '0 项授权 · 1 条任务记录' }).waitFor();
    expect(await records.getByText('此项目暂无授权或任务记录。', { exact: true }).count()).toBe(0);
    expect(await records.getByRole('alert').count()).toBe(0);
    expect(await project.inputValue()).toBe('合成项目');
    expect(await card.inputValue()).toBe('synthetic-card');
    expect(await patrolLimit.inputValue()).toBe('3');
    expect(await lifecycleProject.inputValue()).toBe('合成生命周期项目');
    expect(await lifecycleGrant.inputValue()).toBe('synthetic-lifecycle-grant');
    expect(await interval.inputValue()).toBe('30');
    expect(await reads()).toBe(2);
    await summary.click();
    await page.getByRole('button', { name: '刷新工作台', exact: true }).click();
    await page.getByText('已从 DSH 刷新工作台数据', { exact: true }).waitFor();
    expect(await reads()).toBe(2);
    await summary.click();
    await recovery.getByText('读回状态 3', { exact: true }).waitFor();
    expect(await reads()).toBe(3);
    expect(await project.inputValue()).toBe('合成项目');
    expect(await interval.inputValue()).toBe('30');
    expect(await recordProject.inputValue()).toBe('仅有历史记录的项目');
    await refresh.press('Enter');
    await page.waitForFunction(() => typeof window.finishLatePatrolRead === 'function');
    expect(await refresh.getAttribute('aria-disabled')).toBe('true');
    await page.clock.fastForward(15_100);
    await panel.getByRole('alert').filter({ hasText: '巡查记录读取超时' }).waitFor();
    expect(await recovery.getByText('读回状态 3', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByRole('button', { name: '关闭并保存生命周期巡查' }).isEnabled()).toBe(true);
    expect(await panel.getByRole('button', { name: '创建并启用受控计划' }).isDisabled()).toBe(true);
    await refresh.press('Enter');
    await records.getByText('此项目暂无授权或任务记录。', { exact: true }).waitFor();
    await schedule.getByRole('status').filter({ hasText: '原选计划授权已不可用' }).waitFor();
    await panel.getByRole('status').filter({ hasText: '原选生命周期授权已不可用' }).waitFor();
    expect(await schedule.getByRole('spinbutton', { name: '间隔秒数', exact: true }).inputValue()).toBe('900');
    expect(await recordProject.inputValue()).toBe('仅有历史记录的项目');
    expect(await refresh.evaluate(node => document.activeElement === node)).toBe(true);
    await recordProject.focus();
    await recordProject.selectOption('');
    expect(await project.inputValue()).toBe('合成项目');
    await page.evaluate(() => window.finishLatePatrolRead());
    expect(await recovery.count()).toBe(0);
    expect(await interval.inputValue()).toBe('30');
    expect(await recordProject.evaluate(node => document.activeElement === node)).toBe(true);
    await page.evaluate(() => { window.showPatrolHistory = true; });
    await refresh.press('Enter');
    await recordProject.selectOption('仅有历史记录的项目');
    const linkedTask = records.getByRole('button', { name: /^查看关联任务：合成巡查任务：核对归档回执 · 任务编号末尾 /u });
    await linkedTask.press('Enter');
    await page.getByRole('heading', { name: '合成巡查任务：核对归档回执', exact: true }).waitFor();
    await page.getByRole('button', { name: '返回巡查记录', exact: true }).press('Enter');
    await expect.poll(() => linkedTask.evaluate(node => document.activeElement === node)).toBe(true);
    expect(await recordProject.inputValue()).toBe('仅有历史记录的项目');
    expect(await card.inputValue()).toBe('synthetic-card');
    expect(await patrolLimit.inputValue()).toBe('3');
    expect(await page.evaluate(() => window.patrolWrites)).toBe(0);
    await page.evaluate(() => { window.allowPatrolGrantFixture = true; });
    const beforePreview = await reads();
    await previewGrant.press('Enter');
    await page.waitForFunction(() => window.finishLatePatrolPreview);
    await page.clock.fastForward(15_100);
    await grantForm.getByRole('alert').filter({ hasText: '授权预览读取超时' }).waitFor();
    expect(await reads()).toBe(beforePreview);
    await previewGrant.press('Enter');
    await grantForm.getByRole('status').filter({ hasText: '已生成本次授权预览' }).waitFor();
    expect(await reads()).toBe(beforePreview);
    await page.evaluate(() => window.finishLatePatrolPreview());
    await grantForm.getByRole('button', { name: '签发授权（不启动计划）' }).press('Enter');
    const receipt = grantForm.getByRole('status').filter({ hasText: '授权已签发' });
    await receipt.waitFor();
    await receipt.and(page.locator(':focus')).waitFor();
    await panel.getByRole('alert').filter({ hasText: '巡查记录读取失败' }).waitFor();
    expect(await reads()).toBe(beforePreview + 1);
    expect(await page.evaluate(() => window.patrolIssueInputs.map(input => input.expectedPreviewDigest))).toEqual(['current']);
    await page.evaluate(() => { window.failAfterPatrolReceipt = false; });
    await refresh.press('Enter');
    await expect.poll(() => previewGrant.isEnabled()).toBe(true);
    expect(await receipt.isVisible()).toBe(true);
    await page.evaluate(() => { window.previewOtherProject = true; });
    await previewGrant.press('Enter');
    await grantForm.getByRole('alert').filter({ hasText: '宿主返回的项目或任务卡与当前选择不一致' }).waitFor();
    expect(await grantForm.getByRole('button', { name: '签发授权（不启动计划）' }).count()).toBe(0);
    await page.evaluate(() => { window.previewOtherProject = false; });
    await previewGrant.press('Enter');
    await grantForm.getByText('本次冻结预览', { exact: true }).waitFor();
    await page.evaluate(() => { window.movePatrolCards = true; });
    await page.getByRole('button', { name: '刷新工作台', exact: true }).click();
    await grantHint.filter({ hasText: '原选授权项目已不可用' }).waitFor();
    await schedule.getByRole('status').filter({ hasText: '原选计划项目已不可用' }).waitFor();
    expect(await grantForm.getByText('本次冻结预览', { exact: true }).count()).toBe(0);
    expect(await grantForm.getByRole('button', { name: '签发授权（不启动计划）' }).count()).toBe(0);
    expect(await project.inputValue()).toBe('');
    expect(await scheduleProject.inputValue()).toBe('');
    expect(await createSchedule.isDisabled()).toBe(true);
    expect(await expiry.inputValue()).toBe(validExpiry);
    expect(await patrolLimit.inputValue()).toBe('3');
    await project.selectOption('合成项目（已调整）');
    await card.selectOption('synthetic-card');
    expect(await previewGrant.isEnabled()).toBe(true);
    expect(await grantForm.getByRole('button', { name: '签发授权（不启动计划）' }).count()).toBe(0);
    expect(await page.evaluate(() => window.patrolIssueInputs.length)).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);

it('slows parked-only reads while still checking expiry, window focus and resumed work', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      const state = { status: 'interrupted', expiresAt: null, generation: 0 };
      window.reads = [];
      window.intervals = [];
      window.clockTicks = 0;
      const setInterval = window.setInterval.bind(window);
      window.setInterval = (fn, ms) => {
        window.intervals.push(ms);
        return setInterval(ms === 1000 ? (...args) => { window.clockTicks++; fn(...args); } : fn, ms);
      };
      window.setWorkbenchVisibility = visibilityState => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: visibilityState });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      window.changeRemoteWorkspace = patch => Object.assign(state, patch, { generation: state.generation + 1 });
      const adapter = {
        getWorkspaceOverview: async (previousRevision) => {
          const expiresAt = state.expiresAt > Date.now() ? state.expiresAt : null;
          const workspaceRevision = state.generation + ':' + expiresAt;
          window.reads.push({ previousRevision: previousRevision ?? null, workspaceRevision });
          if (workspaceRevision === previousRevision) return { unchanged: true };
          const execution = { status: state.status, sessionId: 'synthetic-session', requestId: 'synthetic-request',
            slotPark: state.status === 'interrupted' ? { status: 'parked', updatedAt: '2026-11-21T00:00:00Z' } : null };
          return { cards: [], agents: [], handoffs: [], todoOverviewCapability: true,
            overviewHandoffs: [{ id: 'parked-task', goal: '合成让槽任务', snapshot: {}, execution }],
            workspaceRevision, workspaceAuthorizationExpiresAt: expiresAt };
        },
      };
      createRoot(document.getElementById('root')).render(React.createElement(Workbench, { adapter }));
    ` }, define: { 'process.env.NODE_ENV': '"test"' },
    bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.abort());
    await page.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    const start = Date.parse('2026-11-21T00:00:00Z');
    await page.clock.install({ time: start - 1000 });
    await page.clock.pauseAt(start);
    await page.addScriptTag({ content: bundle });
    const reads = () => page.evaluate(() => window.reads);
    const readCount = async () => (await reads()).length;
    await expect.poll(() => page.evaluate(() => window.intervals.includes(15_000))).toBe(true);
    expect(await readCount()).toBe(1);

    await page.clock.runFor(60_000);
    expect(await readCount()).toBe(5);
    expect(await page.evaluate(() => window.clockTicks)).toBe(0);
    expect((await reads()).slice(1).map(({ previousRevision }) => previousRevision)).toEqual(Array(4).fill('0:null'));

    await page.evaluate(() => {
      window.changeRemoteWorkspace({ expiresAt: Date.now() + 4500 });
      window.dispatchEvent(new Event('focus'));
    });
    await expect.poll(readCount).toBe(6);
    const granted = (await reads()).at(-1).workspaceRevision;
    expect(granted).toBe('1:' + (start + 64_500));
    await page.clock.runFor(4499);
    expect(await readCount()).toBe(6);
    await page.clock.runFor(1);
    expect((await reads()).at(-1)).toEqual({ previousRevision: granted, workspaceRevision: '1:null' });

    await page.evaluate(() => window.changeRemoteWorkspace({ status: 'running' }));
    await page.clock.runFor(10_500);
    await expect.poll(() => page.evaluate(() => window.intervals.includes(3000))).toBe(true);
    expect((await reads()).at(-1)).toEqual({ previousRevision: '1:null', workspaceRevision: '2:null' });
    await page.clock.runFor(3000);
    expect((await reads()).at(-1)).toEqual({ previousRevision: '2:null', workspaceRevision: '2:null' });
    expect(await readCount()).toBe(9);

    const version = page.getByLabel(/^当前版本 .+，版本与执行说明$/);
    const time = page.locator('.workbench-build-meta time').first();
    await version.click();
    await page.clock.runFor(1);
    const openedAt = await time.getAttribute('datetime');
    await page.clock.runFor(1000);
    expect(await time.getAttribute('datetime')).not.toBe(openedAt);
    const clockTicks = () => page.evaluate(() => window.clockTicks);
    const beforeHidden = await clockTicks();
    expect(beforeHidden).toBeGreaterThan(0);
    await page.evaluate(() => {
      window.setWorkbenchVisibility('hidden');
      window.changeRemoteWorkspace({ status: 'interrupted', expiresAt: Date.now() + 64_000 });
      window.dispatchEvent(new Event('focus'));
    });
    await page.clock.runFor(60_000);
    expect(await readCount()).toBe(9);
    expect(await clockTicks()).toBe(beforeHidden);
    await page.evaluate(() => window.setWorkbenchVisibility('visible'));
    await expect.poll(readCount).toBe(10);
    const rechecked = (await reads()).at(-1);
    expect(rechecked.previousRevision).toBe('2:null');
    expect(rechecked.workspaceRevision).toMatch(/^3:\d+$/);

    await page.evaluate(() => window.setWorkbenchVisibility('hidden'));
    await page.clock.runFor(4000);
    expect(await readCount()).toBe(10);
    await page.evaluate(() => window.setWorkbenchVisibility('visible'));
    await expect.poll(readCount).toBe(11);
    expect((await reads()).at(-1)).toEqual({ previousRevision: rechecked.workspaceRevision, workspaceRevision: '3:null' });
    const resumedAt = await time.getAttribute('datetime');
    await page.clock.runFor(1000);
    expect(await time.getAttribute('datetime')).not.toBe(resumedAt);
    await version.click();
    await page.clock.runFor(1);
    const closedTicks = await clockTicks();
    await page.clock.runFor(3000);
    expect(await clockTicks()).toBe(closedTicks);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);

it.each([false, true])('opens one task history with individual body scope %s, keeps cross-card links and polls the current card', async (bodyScope) => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      const agent = { id: 'agent', name: '合成执行者', status: 'enabled', projectName: null };
      const cards = ['A', 'B', 'C', 'D'].map(id => ({ id, title: '合成卡片 ' + id, projectName: id === 'D' ? '长历史合成项目' : '合成项目',
        responsibleAgentId: agent.id, metrics: id === 'A' ? [{ id: 'metric-a', name: '合成播放量', value: '12', unit: '次', period: '合成期间', source: 'manual', sourceLabel: 'fixture', updatedAt: '2026-11-20T00:00:00Z' }] : [] }));
      const task = (id, goal, card, status = 'completed', offset = 0) => {
        const description = '冻结说明 ' + id + (id === 'a-one' ? ' ' + 'LongSyntheticFileWithoutSpaces'.repeat(4) : '');
        const sessionId = 'session-' + id, requestId = 'execution-' + id;
        return { id, requestId: 'creation-' + id, goal, cardId: card?.id ?? null, agentId: agent.id,
          createdAt: '2026-11-20T00:00:00Z', snapshot: { card: card && { ...card, description }, agent },
          execution: { status, sessionId, requestId, startedAt: '2026-11-20T00:00:00Z',
            completedAt: status === 'completed' ? new Date(Date.UTC(2026, 10, 20, 0, 0, 10 + offset)).toISOString() : null,
            telemetry: { sessionId, requestId, requestStartedAt: new Date(Date.UTC(2026, 10, 20, 0, 0, offset)).toISOString() },
            result: status === 'completed' ? { summary: '结果 ' + id } : null } };
      };
      const query = (id, turnNumber) => {
        const item = task(id, '合成追问第 ' + turnNumber + ' 轮', cards[2]);
        return { ...item, snapshot: { ...item.snapshot, purpose: 'query', queryThread: { threadId: 'query-thread', turnNumber } } };
      };
      const handoffs = [task('a-one', '卡片 A 主任务', cards[0]), task('a-two', '卡片 A 同卡历史\\n第二行保留完整验收要求', cards[0]),
        task('b-one', '卡片 B 关联任务', cards[1], 'completed', 5), task('b-active', '卡片 B 活动任务', cards[1], 'running'),
        task('old', '已归档的合成任务', null, 'pending'), query('query-one', 1), query('query-two', 2),
        ...Array.from({ length: 65 }, (_, index) => ({
          ...task('history-' + index, '长列表历史 ' + index, cards[3]),
          createdAt: new Date(Date.UTC(2026, 10, 20, 0, 0, index)).toISOString(),
        }))];
      const fullHistoryEntry = (id, summary) => {
        const item = handoffs.find(task => task.id === id);
        return { handoff: { ...item, execution: { ...item.execution, result: { summary } }, agentSessionUsage: { employeeId: item.agentId, taskId: item.id,
          sessionId: item.execution.sessionId, requestId: item.execution.requestId, status: item.execution.status,
          sessionStatus: 'created', modelSelection: { source: 'dsh-default' } } }, reviewRequests: id === 'a-two' ? [reviewDetail] : [],
          executionPermissionRequests: id === 'a-two' ? [permissionDetail] : [], nativeTextAuthorization: id === 'a-two' ? grantDetail : null };
      };
      window.resolveHistoryEntry = (index, summary) => window.pendingHistoryEntryReads[index](fullHistoryEntry('a-two', summary));
      window.resolveMetricHistory = (index, items) => window.pendingMetricHistoryReads[index](items);
      const overviewHandoffs = handoffs.map(({ id, goal, cardId, agentId, createdAt, snapshot, execution }) => ({
        id, goal, cardId, agentId, createdAt, execution,
        snapshot: { card: snapshot.card && { title: snapshot.card.title, projectName: snapshot.card.projectName }, agent: { name: agent.name },
          purpose: snapshot.purpose, queryThread: snapshot.queryThread },
      }));
      const review = { id: 'review-a-two', handoffId: 'a-two', status: 'accepted', risk: 'ordinary',
        createdAt: '2026-11-20T00:00:00Z', resultSummary: '合成验收摘要' };
      const reviewDetail = { ...review, sessionId: 'session-a-two', decidedBy: 'independent', reviewerId: 'fixture-reviewer',
        reviewEvidence: '合成历史验收证据', reviewSignature: 'synthetic-signature' };
      const permission = { id: 'permission-a-two', handoffId: 'a-two', status: 'recorded_unverified',
        createdAt: '2026-11-20T00:00:00Z', grant: null };
      const permissionDetail = { ...permission, handoffGoal: '合成权限读取示例', tools: ['browser'], directories: [],
        domains: ['fixture.example.org'], sideEffects: ['contact_external_service'] };
      const grant = { authorizationId: 'native-a-two', handoffId: 'a-two', grantHandoffId: 'a-two', status: 'active',
        expiresAt: Date.now() + 120_000, maxModelRequests: 2, modelRequests: 1 };
      const grantDetail = { ...grant, provider: 'fixture-native', model: 'history-model', modelSelection: { source: 'dsh-default' } };
      const common = { cards, agents: [agent], overviewHandoffs, todoOverviewCapability: true, taskDetailScopeCapability: true,
        taskHistoryBodyScopeCapability: ${bodyScope}, taskHistoryEntryCapability: ${bodyScope}, reviewRequests: [review],
        executionPermissionRequests: [permission], nativeTextAuthorizations: [grant],
        taskWorkspaceBindingCapability: true, localTextExecutionCapability: true, sharedWorkspace: true,
        executionPlatformPreflightCapability: ${!bodyScope} };
      window.calls = { detail: [], full: 0, byId: [] };
      window.bodyScopes = [];
      window.overviewReads = [];
      window.localInfoReads = [];
      window.workspaceBindingReads = [];
      window.sessionRefreshes = [];
      window.historyEntryReads = [];
      window.pendingHistoryEntryReads = [];
      window.pendingMetricHistoryReads = [];
      const usageFor = ({ agentId, id, execution }) => ({ employeeId: agentId, taskId: id,
        sessionId: execution.sessionId, requestId: execution.requestId, status: execution.status,
        sessionStatus: 'created', modelSelection: { source: 'dsh-default' } });
      const binding = { workspaceRoot: 'F:/synthetic', declaredScope: ['src'], branch: 'synthetic',
        baseCommit: 'a'.repeat(40), currentCommit: 'b'.repeat(40), revision: 1 };
      const adapter = {
        getWorkspaceOverview: async (revision) => {
          window.overviewReads.push(revision ?? null);
          return { ...common, handoffs: [], workspaceRevision: 'overview' };
        },
        getWorkspaceDetail: async (cardId, revision) => {
          window.calls.detail.push([cardId, revision ?? null]);
          if (window.failNextDetail === cardId) {
            window.failNextDetail = undefined;
            throw new Error('合成详情请求失败');
          }
          if (cardId === null) return { ...common, detailCardId: null, overviewHandoffs: undefined,
            handoffs: handoffs.filter(item => item.cardId === null), workspaceRevision: 'detail-null' };
          const readable = handoffs.filter(item => item.cardId === cardId && item.id !== window.omitHistoryTask);
          return { ...common, ...(window.hideSourceCard ? { cards: cards.filter(card => card.id !== 'A') } : {}),
            detailCardId: cardId, handoffs: readable, agentSessionUsages: readable.map(usageFor),
            reviewRequests: [cardId === 'A' ? reviewDetail : review],
            executionPermissionRequests: [cardId === 'A' ? permissionDetail : permission],
            nativeTextAuthorizations: [grantDetail],
            workspaceRevision: 'detail-' + cardId };
        },
        getWorkspaceTaskHistory: async (cardId, ids, revision) => {
          window.bodyScopes.push([cardId, ids, revision ?? null]);
          const readable = await adapter.getWorkspaceDetail(cardId, revision);
          const selected = readable.handoffs.filter(item => ids.includes(item.id));
          return { ...readable, overviewHandoffs, detailHandoffIds: ids, handoffs: selected, agentSessionUsages: selected.map(usageFor),
            unreadableHandoffs: window.unreadableHistoryTask ? [{ handoffId: window.unreadableHistoryTask, goal: '卡片 B 活动任务' }] : [],
            reviewRequests: [selected.some(task => task.id === 'a-two') ? reviewDetail : review],
            executionPermissionRequests: [selected.some(task => task.id === 'a-two') ? permissionDetail : permission],
            nativeTextAuthorizations: [selected.some(task => task.id === 'a-two') ? grantDetail : grant] };
        },
        getWorkspace: async () => {
          window.calls.full++;
          return { ...common, overviewHandoffs: undefined, handoffs: handoffs.filter(item => item.cardId === null) };
        },
        getHandoff: async (id) => {
          window.calls.byId.push(id);
          const item = handoffs.find(task => task.id === id);
          return item && { ...item, agentSessionUsage: usageFor(item) };
        },
        getTaskHistoryEntry: async (id) => {
          window.historyEntryReads.push(id);
          if (id === 'a-two' && window.hangNextHistoryEntry) {
            window.hangNextHistoryEntry = false;
            return await new Promise(resolve => window.pendingHistoryEntryReads.push(resolve));
          }
          const item = handoffs.find(task => task.id === id);
          return { handoff: { ...item, agentSessionUsage: usageFor(item) }, reviewRequests: id === 'a-two' ? [reviewDetail] : [],
            executionPermissionRequests: id === 'a-two' ? [permissionDetail] : [], nativeTextAuthorization: id === 'a-two' ? grantDetail : null };
        },
        listMetricHistory: async (cardId, metricId) => {
          if (cardId === 'A' && metricId === 'metric-a' && window.hangNextMetricHistory) {
            window.hangNextMetricHistory = false;
            return await new Promise(resolve => window.pendingMetricHistoryReads.push(resolve));
          }
          return [{ id: 'metric-history-a', name: '合成播放量', value: '11', unit: '次', period: '旧合成期间', source: 'manual', sourceLabel: '旧 fixture', updatedAt: '2026-11-19T00:00:00Z', capturedAt: '2026-11-19T00:00:00Z' }];
        },
        async getNativeTextAuthorization() { throw new Error('fixture separates the task entry from the optional authorization refresh'); },
        refreshHandoff: async (id) => {
          window.sessionRefreshes.push(id);
          const index = handoffs.findIndex(item => item.id === id);
          const task = handoffs[index];
          handoffs[index] = { ...task, execution: { ...task.execution, status: 'completed',
            result: { summary: '追读恢复的原会话结果', metrics: [] } } };
          if (window.holdSessionReceipt) await new Promise(resolve => { window.deliverLateSessionReceipt = () => resolve(task); });
        },
        listCardLinks: async () => ({ links: [] }),
        getLocalTextExecutionInfo: async (id) => { window.localInfoReads.push(id); return { available: false }; },
        getTaskWorkspaceBinding: async (id) => { window.workspaceBindingReads.push(id); return id === 'history-0' ? null : binding; },
        inspectTaskWorkspaceBinding: async () => {
          if (window.failBindingInspection) throw new Error('synthetic mount unavailable');
          return { status: 'verified', binding, conflicts: [{ handoffId: 'b-one', sameRoot: true }] };
        },
        getExecutionPlatformPreflight: async ({ handoffId }) => {
          if (handoffId === 'a-one' && window.holdNextPreflight) {
            window.holdNextPreflight = false;
            return new Promise(resolve => {
              window.releaseOldPreflight = () => resolve({ handoffId, hostOs: { platform: 'linux' } });
            });
          }
          if (handoffId === 'a-one' && window.returnWrongPreflight) return { handoffId: 'b-one', hostOs: { platform: 'darwin' } };
          return { handoffId, hostOs: { platform: 'win32' }, appRoute: { fileTools: { status:'workspace-selection-required' } } };
        },
        previewTaskWorkspaceBinding: async () => null,
        bindTaskWorkspace: async () => { throw new Error('No write is expected'); },
      };
      createRoot(document.getElementById('root')).render(React.createElement(Workbench, { adapter }));
    ` },
    define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await page.clock.install();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.abort());
    await page.setContent('<html lang="zh"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: bundle });
    await page.getByLabel('1 项待处理').waitFor();
    const navigation = page.getByRole('navigation', { name: '工作台主导航' });
    const management = navigation.locator('.workbench-management > summary');
    await navigation.getByRole('button', { name: /^任务/u }).click();
    await page.getByRole('button', { name: '新建交办', exact: true }).click();
    const composer = page.locator('#todo-primary-composer');
    await composer.waitFor();
    expect(await composer.evaluate(element => {
      const queue = document.getElementById('todo-task-results');
      return Boolean(queue && (element.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING));
    })).toBe(true);
    expect(await page.evaluate(() => window.calls)).toEqual({ detail: [], full: 0, byId: [] });
    await composer.getByRole('button', { name: '收起交办表单', exact: true }).click();
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/ }).click();
    const list = page.getByRole('region', { name: '任务筛选结果' });
    await list.locator('.workspace-task-row').filter({ hasText: '卡片 A 主任务' }).getByRole('button', { name: '查看结果' }).click();
    const history = page.getByRole('region', { name: '交办执行历史' });
    const initialSnapshot = history.locator('.current-task-record .task-card-snapshot');
    const snapshotToggle = initialSnapshot.getByText('交办时的卡片资料', { exact: true });
    const frozenDescription = initialSnapshot.getByText('冻结说明 a-one', { exact: false });
    await snapshotToggle.waitFor();
    expect(await frozenDescription.isVisible()).toBe(false);
    await snapshotToggle.press('Enter');
    await frozenDescription.waitFor();
    await initialSnapshot.getByText(/合成播放量：12 次 · 合成期间/).waitFor();
    await snapshotToggle.press('Enter');
    expect(await frozenDescription.isVisible()).toBe(false);
    const detail = page.getByRole('complementary', { name: '业务卡片详情' });
    const styles = await page.addStyleTag({ content: ['workbench.css', 'interface.css']
      .map(file => readFileSync(new URL('../src/client/' + file, import.meta.url), 'utf8')).join('\n') });
    try {
      const evidenceLink = detail.getByRole('button', { name: '成果与验收', exact: true });
      const evidence = detail.getByRole('region', { name: '任务证据', exact: true });
      const evidenceHeading = evidence.getByRole('heading', { name: '任务证据', exact: true });
      for (const width of [1040, 760]) {
        await page.setViewportSize({ width, height: 660 });
        await snapshotToggle.press('Enter');
        expect(await frozenDescription.isVisible()).toBe(true);
        expect(await initialSnapshot.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
        await snapshotToggle.press('Enter');
        await detail.locator('.current-task-record > summary').press('Enter');
        expect(await evidence.isVisible()).toBe(false);
        await evidenceLink.press('Enter');
        await expect.poll(() => evidenceHeading.evaluate(element => {
          const rect = element.getBoundingClientRect();
          return element === document.activeElement
            && getComputedStyle(element).outlineStyle === 'solid'
            && element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        })).toBe(true);
        const summaries = evidence.locator(':scope > details > summary');
        expect(await summaries.allTextContents()).toEqual([
          '成果、审阅与履历', '分层恢复范围', '代码工作区与修改范围',
        ]);
        expect(await summaries.evaluateAll(elements => new Set(elements.map(element => {
          const style = getComputedStyle(element);
          return [style.fontSize, style.color, style.paddingTop, style.paddingBottom].join('|');
        })).size)).toBe(1);
        expect(await page.evaluate(() => window.workspaceBindingReads)).toEqual([]);
        await page.keyboard.press('Tab');
        const returnToTop = evidence.getByRole('button', { name: '回到任务概况', exact: true });
        expect(await returnToTop.evaluate(element => element === document.activeElement)).toBe(true);
        await returnToTop.press('Enter');
        expect(await evidenceLink.evaluate(element => element === document.activeElement)).toBe(true);
      }
      for (const width of [1040, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        const layout = await detail.evaluate(element => {
          const close = element.querySelector('.detail-head button');
          return {
            overflow: element.scrollWidth - element.clientWidth,
            closeEdge: close.getBoundingClientRect().right - element.getBoundingClientRect().right,
          };
        });
        expect(layout.overflow, 'detail panel overflow at ' + width).toBeLessThanOrEqual(1);
        expect(layout.closeEdge, 'close button position at ' + width).toBeLessThanOrEqual(0);
      }
    } finally {
      await styles.evaluate(element => element.remove());
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
    const otherGoal = history.getByText('卡片 A 同卡历史…', { exact: true });
    expect(await otherGoal.isVisible()).toBe(false);
    expect(await history.locator('.current-task-record > summary').isVisible()).toBe(true);
    const historyToggle = history.getByRole('button', { name: /^(展开|收起)同卡交办记录（1 条）$/ });
    const historyShortcut = detail.getByRole('button', { name: '查看同卡交办记录（1 条）' });
    await historyShortcut.press('Enter');
    await expect.poll(() => historyToggle.evaluate(element => document.activeElement === element)).toBe(true);
    expect(await historyToggle.getAttribute('aria-expanded')).toBe('true');
    expect(await otherGoal.isVisible()).toBe(true);
    await page.keyboard.press('Tab');
    const returnToCurrent = history.getByRole('button', { name: '回到当前任务' });
    expect(await returnToCurrent.evaluate(element => document.activeElement === element)).toBe(true);
    await returnToCurrent.press('Enter');
    expect(await historyShortcut.evaluate(element => document.activeElement === element)).toBe(true);
    expect(await historyToggle.getAttribute('aria-expanded')).toBe('false');
    expect(await otherGoal.isVisible()).toBe(false);
    expect(await history.getByText('卡片 B 关联任务', { exact: true }).count()).toBe(0);
    const rows = history.locator('.handoff-row');
    expect(await rows.count()).toBe(2);
    expect(await rows.locator(':scope > .handoff-snapshot').count()).toBe(1);
    if (bodyScope) {
      expect(await page.evaluate(() => window.bodyScopes[0])).toEqual(['A', ['a-one'], null]);
      expect(await page.evaluate(() => window.calls.byId)).toEqual([]);
    }
    expect(await page.evaluate(() => window.localInfoReads)).toEqual([]);
    const localText = history.locator('details.local-text-execution');
    await localText.locator(':scope > summary').press('Enter');
    await localText.getByText('本机文本模型当前不可用。').waitFor();
    expect(await page.evaluate(() => window.localInfoReads)).toEqual(['a-one']);
    await localText.locator(':scope > summary').press('Enter');
    await historyToggle.press('Enter');
    expect(await historyToggle.getAttribute('aria-expanded')).toBe('true');
    const otherRow = rows.filter({ has: page.getByText('卡片 A 同卡历史…', { exact: true }) });
    if (bodyScope) {
      await page.evaluate(() => { window.hangNextHistoryEntry = true; });
      await otherRow.locator(':scope > summary').press('Enter');
      await otherRow.getByRole('status').waitFor();
      await page.waitForFunction(() => window.pendingHistoryEntryReads.length === 1);
      await management.press('Enter');
      expect(await navigation.getByRole('button', { name: 'Agent 设置' }).isEnabled()).toBe(true);
      await management.press('Enter');
      await page.clock.runFor(15_001);
      await expect.poll(() => otherRow.getByRole('alert').innerText()).toContain('超过 15 秒');
      await page.evaluate(() => { window.hangNextHistoryEntry = true; });
      await otherRow.getByRole('button', { name: '重试读取任务详情' }).press('Enter');
      await page.waitForFunction(() => window.pendingHistoryEntryReads.length === 2);
      await page.evaluate(() => window.resolveHistoryEntry(1, '重试读取到的正确成果'));
      const correctResult = otherRow.getByText('执行结果：重试读取到的正确成果', { exact: true });
      await correctResult.waitFor();
      expect(await otherRow.locator(':scope > summary').evaluate(element => element === document.activeElement)).toBe(true);
      await page.evaluate(() => window.resolveHistoryEntry(0, '迟到旧响应，不应覆盖'));
      expect(await correctResult.count()).toBe(1);

      await page.locator('.task-card-context > summary').press('Enter');
      const metricRecord = page.locator('.metric-history-block').filter({ hasText: '合成播放量' }).locator('.metric-record-details');
      await metricRecord.locator('summary').press('Enter');
      await page.evaluate(() => { window.hangNextMetricHistory = true; });
      await metricRecord.getByRole('button', { name: '查看历史' }).press('Enter');
      await metricRecord.getByRole('status').waitFor();
      await page.waitForFunction(() => window.pendingMetricHistoryReads.length === 1);
      await page.clock.runFor(15_001);
      await expect.poll(() => metricRecord.getByRole('alert').innerText()).toContain('超过 15 秒');
      await page.evaluate(() => { window.hangNextMetricHistory = true; });
      await metricRecord.getByRole('button', { name: '重试读取指标历史' }).press('Enter');
      expect(await metricRecord.getByRole('button', { name: '收起历史' }).evaluate(element => element === document.activeElement)).toBe(true);
      await page.waitForFunction(() => window.pendingMetricHistoryReads.length === 2);
      const metricVersion = { name: '合成播放量', unit: '次', period: '合成期间', source: 'manual', sourceLabel: '合成来源',
        updatedAt: '2026-11-20T00:00:00Z', capturedAt: '2026-11-20T00:00:00Z' };
      await page.evaluate(item => window.resolveMetricHistory(1, [item]), { ...metricVersion, id: 'metric-current', value: 12 });
      const correctMetric = metricRecord.getByText('合成播放量：12 次', { exact: true });
      await correctMetric.waitFor();
      await page.evaluate(item => window.resolveMetricHistory(0, [item]), { ...metricVersion, id: 'metric-late', value: 1 });
      expect(await correctMetric.count()).toBe(1);
    } else {
      await otherRow.locator(':scope > summary').press('Enter');
    }
    await otherRow.getByText('交办时的卡片资料', { exact: true }).press('Enter');
    await otherRow.getByText('冻结说明 a-two').waitFor();
    const fullGoal = otherRow.locator('.task-goal-details > p');
    expect(await fullGoal.isVisible()).toBe(false);
    await otherRow.getByText('完整任务目标', { exact: true }).press('Enter');
    expect(await fullGoal.innerText()).toContain('第二行保留完整验收要求');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async (text) => { window.copiedTaskNumber = text; } } }));
    await otherRow.getByRole('button', { name: '复制任务编号' }).press('Enter');
    await expect.poll(() => page.evaluate(() => window.copiedTaskNumber)).toBe('任务编号：a-two');
    const session = otherRow.getByText('本任务当前会话记录（1）', { exact: true });
    expect(await session.isVisible()).toBe(false);
    await otherRow.getByText('资料与运行记录', { exact: true }).press('Enter');
    await session.click();
    await otherRow.getByText(/session-a-two.*请求 execution-a-two/).waitFor();
    await otherRow.locator('details.task-deliverables > summary').click();
    await otherRow.getByText('复核凭证：合成历史验收证据', { exact: true }).waitFor();
    await otherRow.getByText('权限范围记录（1）', { exact: true }).click();
    await otherRow.getByText('fixture.example.org', { exact: true }).waitFor();
    await otherRow.locator('details.native-text-authorization-panel > summary').click();
    await otherRow.getByText('fixture-native/history-model', { exact: true }).waitFor();
    if (bodyScope) expect(await page.evaluate(() => window.historyEntryReads)).toEqual(['a-two', 'a-two']);
    expect(await rows.locator(':scope > .handoff-snapshot').count()).toBe(2);
    await otherRow.locator(':scope > summary').press('Enter');
    expect(await rows.locator(':scope > .handoff-snapshot').count()).toBe(2);
    expect(await page.evaluate(() => window.calls.detail[0])).toEqual(['A', null]);
    await page.waitForFunction(() => window.calls.detail.some(([id, revision]) => id === 'A' && revision === 'detail-A'));
    if (bodyScope) await page.waitForFunction(() => window.bodyScopes.some(([cardId, ids, revision]) =>
      cardId === 'A' && ids.includes('a-one') && ids.includes('a-two') && revision === 'detail-A'));
    await history.locator('.current-task-record').getByText('代码工作区与修改范围', { exact: true }).click();
    await history.getByRole('button', { name: '核对当前工作区' }).click();
    const conflict = history.getByLabel('修改范围需要协调');
    await conflict.getByText('卡片 B 关联任务').waitFor();
    if (!bodyScope) {
      const binding = history.locator('.current-task-record .task-workspace-binding');
      const inspect = binding.getByRole('button', { name: '核对当前工作区', exact: true });
      await page.evaluate(() => { window.failBindingInspection = true; });
      await inspect.press('Enter');
      await binding.locator('.task-workspace-facts').getByRole('alert').filter({ hasText: '核对当前工作区失败' }).waitFor();
      expect(await binding.getByText('目录与提交身份已核验', { exact: true }).count()).toBe(0);
      expect(await binding.getByText('F:/synthetic', { exact: true }).isVisible()).toBe(true);
      expect(await conflict.count()).toBe(0);
      expect(await inspect.evaluate(el => document.activeElement === el)).toBe(true);
      await page.evaluate(() => { window.failBindingInspection = false; });
      await inspect.press('Enter');
      await conflict.getByText('卡片 B 关联任务').waitFor();
    }
    await history.getByText('对照两项任务的请求时间', { exact: true }).click();
    await history.getByLabel('同项目任务').selectOption('b-one');
    await history.getByText('Host 任务观察区间重叠 5 秒。').waitFor();
    await history.getByText(/区间可能包含模型排队和结果读回等待/u).waitFor();
    const compare = history.getByText('对照两项任务的请求时间', { exact: true });
    await compare.click();
    await expect.poll(() => history.getByLabel('同项目任务').count()).toBe(0);
    await compare.click();
    expect(await history.getByLabel('同项目任务').inputValue()).toBe('b-one');
    await page.evaluate(() => { window.failNextDetail = 'B'; });
    await conflict.getByRole('button', { name: '打开相关任务' }).click();
    const linkedReadback = detail.getByRole('region', { name: '任务详情读取' });
    await linkedReadback.getByText('暂时无法读取关联任务。可以重试，当前详情会保留。', { exact: true }).waitFor();
    await detail.getByRole('heading', { name: '卡片 A 主任务', exact: true }).waitFor();
    await linkedReadback.getByRole('button', { name: '重试读取任务' }).press('Enter');
    await history.locator('.current-task-record').getByText('交办时的卡片资料', { exact: true }).press('Enter');
    await history.getByText('冻结说明 b-one').waitFor();
    expect(await history.getByText('卡片 A 同卡历史').count()).toBe(0);
    expect(await page.evaluate(() => window.calls.full)).toBe(0);
    const active = rows.filter({ has: page.getByText('卡片 B 活动任务', { exact: true }) });
    expect(await active.isVisible()).toBe(false);
    await history.getByRole('button', { name: /^展开同卡交办记录/ }).press('Enter');
    await active.locator(':scope > summary').press('Enter');
    const follow = active.getByRole('button', { name: '只读追读既有 Session' });
    await follow.waitFor();
    await page.evaluate(() => { window.omitHistoryTask = 'b-active'; });
    if (bodyScope) {
      await follow.focus();
      const readsBeforePoll = await page.evaluate(() => window.bodyScopes.length);
      await page.clock.runFor(3100);
      await expect.poll(() => page.evaluate(from => window.bodyScopes.slice(from)
        .some(([cardId, ids, revision]) => cardId === 'B' && ids.includes('b-active') && revision === 'detail-B'), readsBeforePoll)).toBe(true);
      await active.getByRole('button', { name: '读取任务详情', exact: true }).waitFor();
      expect(await follow.isVisible()).toBe(true);
      expect(await follow.evaluate(el => document.activeElement === el)).toBe(true);
    }
    if (bodyScope) await page.evaluate(() => { window.holdSessionReceipt = true; });
    await follow.click();
    if (bodyScope) {
      await page.waitForFunction(() => window.deliverLateSessionReceipt);
      await active.getByRole('status').filter({ hasText: '正在等待追读回执' }).waitFor();
      expect(await follow.getAttribute('aria-disabled')).toBe('true');
      await page.clock.runFor(15_100);
    }
    await active.getByText(bodyScope ? '追读回执未确认。请先核对任务状态。' : '已确认追读，任务详情暂未读回。', { exact: true }).waitFor({ timeout: 2500 });
    const readAgain = active.getByRole('button', { name: bodyScope ? '核对任务状态' : '重读任务状态', exact: true });
    expect(await readAgain.isVisible()).toBe(true);
    expect(await readAgain.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await active.getByRole('button', { name: '读取任务详情', exact: true }).count()).toBe(0);
    await readAgain.press('Enter');
    await expect.poll(() => readAgain.getAttribute('aria-disabled')).toBe('false');
    expect(await page.evaluate(() => window.sessionRefreshes)).toEqual(['b-active']);
    if (bodyScope) {
      await page.evaluate(() => { window.unreadableHistoryTask = 'b-active'; });
      await page.clock.runFor(3100);
      await expect.poll(() => readAgain.count()).toBe(0);
      await page.evaluate(() => { delete window.unreadableHistoryTask; });
      await page.clock.runFor(3100);
      await readAgain.waitFor();
    }
    await page.evaluate(() => { delete window.omitHistoryTask; });
    await readAgain.press('Enter');
    await active.getByText('执行结果：追读恢复的原会话结果', { exact: true }).waitFor();
    expect(await history.getByText('冻结说明 b-one').isVisible()).toBe(true);
    expect(await page.evaluate(() => window.sessionRefreshes)).toEqual(['b-active']);
    expect(await page.evaluate(() => window.calls.full)).toBe(0);
    if (bodyScope) {
      const scopedReads = await page.evaluate(() => window.bodyScopes.filter(([cardId, , revision]) => cardId === 'B' && revision === null).length);
      await page.evaluate(() => window.deliverLateSessionReceipt());
      await page.clock.runFor(120);
      expect(await page.evaluate(() => window.bodyScopes.filter(([cardId, , revision]) => cardId === 'B' && revision === null).length)).toBe(scopedReads);
      expect(await active.getByText('执行结果：追读恢复的原会话结果', { exact: true }).isVisible()).toBe(true);
      expect(await readAgain.count()).toBe(0);
    }
    if (bodyScope) expect(await page.evaluate(() => window.bodyScopes.some(([id, ids, rev]) =>
      id === 'B' && ids.length === 2 && ids.includes('b-one') && ids.includes('b-active') && rev === null))).toBe(true);
    // The task stays scoped to Todo; changing the main page must not transplant the task pane.
    await management.press('Enter');
    await navigation.getByRole('button', { name: 'Agent 设置' }).click();
    await page.getByRole('heading', { name: 'Agent 设置', exact: true }).waitFor();
    expect(await history.count()).toBe(0);
    await navigation.getByRole('button', { name: /^任务/u }).click();
    expect(await history.count()).toBe(0);
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/ }).click();
    await list.locator('.workspace-task-row').filter({ hasText: '合成追问第 2 轮' }).getByRole('button', { name: '查看结果' }).click();
    const thread = page.getByRole('region', { name: '同一问答线程' });
    await thread.getByText('本轮回答 · 结果 query-two', { exact: true }).waitFor();
    const conversationHistory = thread.locator('details.context-help');
    expect(await conversationHistory.evaluate(details => details.open)).toBe(false);
    await conversationHistory.getByText('问答记录与上下文', { exact: true }).press('Enter');
    await conversationHistory.getByText('结果 query-one', { exact: false }).waitFor();
    await conversationHistory.getByText('结果 query-two', { exact: false }).waitFor();
    if (bodyScope) expect(await page.evaluate(() => window.bodyScopes.some(([cardId, ids]) =>
      cardId === 'C' && ids.length === 1 && ids[0] === 'query-two'))).toBe(true);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async (text) => { window.copiedTaskNumber = text; } } }));
    await page.getByRole('button', { name: '复制任务编号' }).press('Enter');
    await expect.poll(() => page.evaluate(() => window.copiedTaskNumber)).toBe('任务编号：query-two');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: () => new Promise((_, reject) => { window.rejectClip = () => reject(new Error('denied')); }) } }));
    const copyNumber = page.getByRole('button', { name: '复制任务编号' });
    const returnToTodo = page.getByRole('button', { name: '返回待办' });
    await copyNumber.press('Enter');
    await returnToTodo.focus();
    await page.evaluate(() => window.rejectClip());
    const manualNumber = page.getByRole('textbox', { name: '任务编号', exact: true });
    expect(await manualNumber.inputValue()).toBe('任务编号：query-two');
    expect(await returnToTodo.evaluate(el => el === document.activeElement)).toBe(true);

    await copyNumber.press('Enter');
    await page.evaluate(() => window.rejectClip());
    await expect.poll(() => manualNumber.evaluate(el => el === document.activeElement && el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true);
    await returnToTodo.click();
    const search = page.getByRole('searchbox', { name: '搜索任务' });
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /系统排队/ }).click();
    await search.fill('任务编号：query-two');
    const matched = list.getByRole('button', { name: '打开任务：合成追问第 2 轮', exact: true });
    await matched.press('Enter');
    await page.getByRole('heading', { name: '合成追问第 2 轮', exact: true }).waitFor();
    await page.getByRole('button', { name: '返回待办' }).click();
    await expect.poll(() => matched.evaluate(el => document.activeElement === el)).toBe(true);
    await search.fill('任务编号：缺少完整编号');
    await page.getByText('任务编号格式无效', { exact: true }).waitFor();
    await search.fill('任务编号：nonexistent-fixture');
    await page.getByText('此工作台找不到该任务编号', { exact: true }).waitFor();
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/ }).click();
    await search.fill('长列表历史 0');
    await list.locator('.workspace-task-row').filter({ hasText: '长列表历史 0' }).getByRole('button', { name: '查看结果' }).click();
    const oldestSnapshot = history.locator('.current-task-record .task-card-snapshot');
    await oldestSnapshot.getByText('交办时的卡片资料', { exact: true }).press('Enter');
    await oldestSnapshot.getByText('冻结说明 history-0', { exact: false }).waitFor();
    expect(await rows.count()).toBe(51);
    expect(await rows.locator(':scope > .handoff-snapshot').count()).toBe(1);
    const oldest = history.locator('.current-task-record');
    await oldest.getByText('代码工作区与修改范围', { exact: true }).click();
    await oldest.getByText('此任务尚未关联代码工作区。', { exact: true }).waitFor();
    const oldestCompare = oldest.getByText('对照两项任务的请求时间', { exact: true });
    await oldestCompare.waitFor();
    expect(await oldest.getByLabel('同项目任务').count()).toBe(0);
    await oldestCompare.click();
    await expect.poll(() => oldest.getByLabel('同项目任务').locator('option').count()).toBe(65);
    await oldestCompare.click();
    await expect.poll(() => oldest.getByLabel('同项目任务').count()).toBe(0);
    const moreHistory = history.getByText('加载更多交办记录（剩余 14 条）', { exact: true });
    expect(await moreHistory.isVisible()).toBe(false);
    await history.getByRole('button', { name: '展开同卡交办记录（64 条）', exact: true }).press('Enter');
    await moreHistory.press('Enter');
    expect(await rows.count()).toBe(65);
    await expect.poll(() => page.evaluate(() => document.activeElement?.querySelector('b')?.textContent)).toBe('长列表历史 14');
    expect(await history.getByText('冻结说明 history-0', { exact: false }).isVisible()).toBe(true);
    await page.getByRole('button', { name: '返回待办' }).click();
    await search.fill('');
    await list.locator('.workspace-task-row').filter({ hasText: '已归档的合成任务' }).getByRole('button', { name: '查看任务' }).click();
    await page.getByRole('region', { name: '已删除卡片的历史交办详情' }).getByRole('heading', { name: '已归档的合成任务' }).waitFor();
    const calls = await page.evaluate(() => window.calls);
    expect(calls.detail).toContainEqual(['B', null]);
    expect(calls.detail).toContainEqual([null, null]);
    expect(calls.full).toBe(0);
    expect(calls.byId).toEqual([]);
    expect(await page.evaluate(() => window.historyEntryReads)).toEqual(bodyScope ? ['a-two', 'a-two', 'b-active'] : []);
    await management.press('Enter');
    await navigation.getByRole('button', { name: 'Agent 设置' }).click();
    await page.getByRole('heading', { name: 'Agent 设置', exact: true }).waitFor();
    await management.press('Enter');
    await navigation.getByRole('button', { name: '工作台设置' }).click();
    await page.getByRole('heading', { name: '工作台设置', exact: true }).waitFor();
    await page.getByRole('button', { name: '任务调度' }).click();
    await page.getByRole('heading', { name: '任务调度', exact: true }).waitFor();
    const priorOverviewReads = await page.evaluate(() => window.overviewReads.length);
    await page.getByRole('button', { name: '刷新工作台' }).click();
    await expect.poll(() => page.evaluate(() => window.overviewReads.length)).toBeGreaterThan(priorOverviewReads);
    expect(await page.evaluate(() => window.calls.full)).toBe(0);
    if (!bodyScope) {
      await page.clock.install();
      await navigation.getByRole('button', { name: /^任务/u }).press('Enter');
      await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/ }).press('Enter');
      await list.locator('.workspace-task-row').filter({ hasText: '卡片 A 主任务' }).getByRole('button', { name: '查看结果' }).press('Enter');
      const preflight = page.locator('#task-diagnostic-platform-a-one');
      const records = preflight.locator('..');
      if (await records.getAttribute('open') === null) await records.locator(':scope > summary').press('Enter');
      await preflight.locator(':scope > summary').press('Enter');
      const host = preflight.locator(':scope > p').filter({ hasText: /^当前主机/u });
      await host.filter({ hasText: 'Windows' }).waitFor();
      const retry = preflight.getByRole('button', { name: '重新读取能力证据' });
      await page.evaluate(() => { window.holdNextPreflight = true; });
      await retry.press('Enter');
      await page.waitForFunction(() => typeof window.releaseOldPreflight === 'function');
      expect(await host.count()).toBe(0);
      await page.clock.fastForward(15_100);
      await preflight.getByRole('alert').filter({ hasText: '超过 15 秒' }).waitFor();
      expect(await retry.evaluate(el => document.activeElement === el)).toBe(true);
      await page.evaluate(() => { window.returnWrongPreflight = true; });
      await retry.press('Enter');
      await preflight.getByRole('alert').filter({ hasText: '返回的证据与当前任务不匹配' }).waitFor();
      expect(await host.count()).toBe(0);
      await page.evaluate(() => { window.returnWrongPreflight = false; });
      await retry.press('Enter');
      await host.filter({ hasText: 'Windows' }).waitFor();
      await page.evaluate(() => window.releaseOldPreflight());
      await page.clock.runFor(50);
      expect(await host.textContent()).toContain('Windows');
    }
    await management.press('Enter');
    await navigation.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
    const cardListView = page.getByRole('group', { name: '总览视图' }).getByRole('button', { name: '卡片列表', exact: true });
    await cardListView.press('Enter');
    await page.getByRole('button', { name: '合成卡片 A', exact: true }).press('Enter');
    const cardHistory = page.getByRole('region', { name: '此卡片的运行历史', exact: true });
    const cardHistorySearch = cardHistory.getByRole('searchbox', { name: '查找本卡交办', exact: true });
    const cardHistoryRow = cardHistory.getByRole('button', { name: /^卡片 A 主任务/u });
    await cardHistorySearch.fill('任务编号：a-one');
    const sourceBinding = detail.locator('.current-task-record .task-workspace-binding');
    const openRelatedCard = async (hideSourceCard = false) => {
      await cardHistoryRow.press('Enter');
      await detail.getByRole('heading', { name: '卡片 A 主任务', exact: true }).waitFor();
      await sourceBinding.getByText('代码工作区与修改范围', { exact: true }).press('Enter');
      await sourceBinding.getByRole('button', { name: '核对当前工作区' }).press('Enter');
      if (hideSourceCard) await page.evaluate(() => { window.hideSourceCard = true; });
      await sourceBinding.getByRole('button', { name: '打开相关任务' }).click();
      await detail.getByRole('heading', { name: '卡片 B 关联任务', exact: true }).waitFor();
    };
    await openRelatedCard();
    expect(await detail.getByRole('button', { name: '返回上一个任务：卡片 A 主任务', exact: true }).isVisible()).toBe(true);
    await detail.getByRole('button', { name: '返回卡片运行历史', exact: true }).press('Enter');
    await cardHistoryRow.and(page.locator(':focus')).waitFor();
    expect(await cardHistorySearch.inputValue()).toBe('任务编号：a-one');
    expect(await cardHistory.getByText('按编号查找 · 本卡全部状态和日期 · 匹配 1 条', { exact: true }).isVisible()).toBe(true);
    if (!bodyScope) {
      await openRelatedCard(true);
      await detail.getByRole('button', { name: '返回卡片列表', exact: true }).press('Enter');
      await cardListView.and(page.locator(':focus')).waitFor();
      expect(await page.getByRole('button', { name: '合成卡片 A', exact: true }).count()).toBe(0);
      expect(await page.getByRole('button', { name: '合成卡片 B', exact: true }).isVisible()).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);
