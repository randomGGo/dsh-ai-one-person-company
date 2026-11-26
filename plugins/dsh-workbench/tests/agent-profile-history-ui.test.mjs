import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('scopes Agent history reads and recovers only instructions when an old skill is unavailable', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      const makeAgent = (id, name) => ({ id, name, description: name + '职责', status: 'enabled', managerId: null,
        projectName: null, positionId: null, skillIds: [], deliverables: name + '交付', color: null,
        cardIds: [], archiveGrants: [], instructions: name + '指令' });
      const agents = [makeAgent('agent-a', '合成成员甲'), { ...makeAgent('agent-b', '合成成员乙'), skillIds: ['skill-current'] }];
      const organizationCatalog = { positions: [], skills: [{ id: 'skill-current', name: '现用技能' }], samplePositions: [], sampleSkills: [] };
      const pending = { list: { 'agent-a': [], 'agent-b': [] }, read: { 'agent-a': [], 'agent-b': [] } };
      window.historyCalls = { list: [], read: [] };
      window.pendingHistory = pending;
      window.resolveHistory = (kind, agentId, index, value) => pending[kind][agentId][index](value);
      window.profileWrites = [];
      const hold = (kind, agentId) => new Promise((resolve) => {
        window.historyCalls[kind].push(agentId);
        pending[kind][agentId].push(resolve);
      });
      const adapter = {
        scopedOrganizationCatalog: true,
        getWorkspaceOverview: async (_revision, includeCatalog = true) => ({ cards: [], agents, handoffs: [], overviewHandoffs: [],
          todoOverviewCapability: true, companyRolesCapability: true, ...(includeCatalog ? { organizationCatalog } : {}) }),
        getOrganizationCatalog: async () => organizationCatalog,
        getWorkspace: async () => ({ cards: [], agents, handoffs: [], overviewHandoffs: [], organizationCatalog,
          companyRolesCapability: true, todoOverviewCapability: true }),
        listAgentProfileVersions: (agentId) => hold('list', agentId),
        getAgentProfileVersion: ({ agentId }) => hold('read', agentId),
        updateAgent: async (input) => { window.profileWrites.push(input); return { ...agents.find((item) => item.id === input.id), ...input }; },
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
    await page.clock.install();
    await page.route('**/*', route => route.abort());
    await page.setContent('<html lang="zh"><head><style>.agent-profile-history-preview pre { white-space: pre-wrap; overflow-wrap: anywhere; }</style></head><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: bundle });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /Agent 设置/ }).click();

    const editAgent = (name) => page.getByRole('button', { name: `继续配置成员：${name}`, exact: true });
    await editAgent('合成成员甲').click();
    await page.getByText('已保存的版本', { exact: true }).press('Enter');
    const history = page.locator('.agent-profile-history');
    const listButton = history.getByRole('button', { name: '查看保存版本', exact: true });
    await listButton.click();
    await expect.poll(() => page.evaluate(() => window.historyCalls.list)).toEqual(['agent-a']);
    await page.clock.runFor(15_001);
    await history.getByRole('alert').getByText('读取超过 15 秒').waitFor();
    expect(await listButton.isEnabled()).toBe(true);

    await listButton.click();
    await expect.poll(() => page.evaluate(() => window.historyCalls.list)).toEqual(['agent-a', 'agent-a']);
    const versionA = { agentId: 'agent-a', versionId: 'a-v1', versionNumber: 1, name: '甲历史名', createdAt: '合成时间' };
    await page.evaluate((version) => window.resolveHistory('list', 'agent-a', 1, [version]), versionA);
    await expect.poll(() => history.getByLabel('选择版本').inputValue()).toBe('a-v1');
    const lateListA = { ...versionA, versionId: 'a-late', versionNumber: 99, name: '甲迟到版本' };
    await page.evaluate((version) => window.resolveHistory('list', 'agent-a', 0, [version]), lateListA);
    await expect.poll(() => history.getByLabel('选择版本').inputValue()).toBe('a-v1');
    expect(await history.getByLabel('选择版本').locator('option').count()).toBe(1);

    await history.getByRole('button', { name: '读取所选版本', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.historyCalls.read)).toEqual(['agent-a']);
    await page.getByRole('button', { name: '取消', exact: true }).click();
    const discard = page.getByRole('group', { name: '放弃成员草稿' });
    if (await discard.count()) await discard.getByRole('button', { name: '放弃未保存修改', exact: true }).click();
    await editAgent('合成成员乙').click();
    await page.getByRole('heading', { name: '编辑 Agent' }).waitFor();
    await page.evaluate(() => window.resolveHistory('read', 'agent-a', 0, {
      agentId: 'agent-a', versionId: 'a-v1', versionNumber: 1,
      profile: { name: '甲迟到详情', description: '甲职责', deliverables: '甲交付', color: null, positionId: null, skillIds: [] },
      instructions: '甲指令',
    }));
    const historyB = page.locator('.agent-profile-history');
    expect(await historyB.count()).toBe(1);
    expect(await historyB.locator('.agent-profile-history-preview').count()).toBe(0);
    expect(await page.getByLabel('名称').inputValue()).toBe('合成成员乙');
    expect(await page.evaluate(() => window.historyCalls.read)).toEqual(['agent-a']);

    await historyB.getByText('已保存的版本', { exact: true }).press('Enter');
    const listB = historyB.getByRole('button', { name: '查看保存版本', exact: true });
    await listB.press('Enter');
    await expect.poll(() => page.evaluate(() => window.historyCalls.list)).toEqual(['agent-a', 'agent-a', 'agent-b']);
    const stop = historyB.getByRole('button', { name: '停止等待', exact: true });
    await stop.press('Enter');
    await expect.poll(() => listB.evaluate((button) => button === document.activeElement)).toBe(true);
    expect(await historyB.getByRole('alert').count()).toBe(0);
    const versionB = { agentId: 'agent-b', versionId: 'b-v1', versionNumber: 1, name: '乙历史名', createdAt: '合成时间乙' };
    await page.evaluate((version) => window.resolveHistory('list', 'agent-b', 0, [version]), { ...versionB, versionId: 'b-canceled' });
    await listB.press('Enter');
    await expect.poll(() => page.evaluate(() => window.historyCalls.list)).toEqual(['agent-a', 'agent-a', 'agent-b', 'agent-b']);
    await page.evaluate((version) => window.resolveHistory('list', 'agent-b', 1, [version]), versionB);
    await expect.poll(() => historyB.getByLabel('选择版本').inputValue()).toBe('b-v1');
    await historyB.getByRole('button', { name: '读取所选版本', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.historyCalls.read)).toEqual(['agent-a', 'agent-b']);
    await page.evaluate(() => window.resolveHistory('read', 'agent-b', 0, {
      agentId: 'agent-b', versionId: 'b-v1', versionNumber: 1,
      profile: { name: '乙历史草稿', description: '乙历史职责', deliverables: '乙历史交付', color: null, positionId: null, skillIds: ['skill-unavailable'] },
      instructions: '乙历史指令'.repeat(180),
    }));
    await page.setViewportSize({ width: 360, height: 800 });
    const differences = historyB.getByRole('region', { name: '与当前已保存配置的差异' });
    await differences.getByText('职责', { exact: true }).waitFor();
    expect(await differences.locator('li > strong').allTextContents()).toEqual(['名称', '职责', '交付内容', '技能', '岗位指令']);
    expect(await differences.getByText('与当前已保存配置的差异', { exact: true }).count()).toBe(1);
    await historyB.locator('.agent-profile-history-preview').getByText('查看该版本的岗位指令', { exact: true }).click();
    const instructions = historyB.locator('.agent-profile-history-preview details pre');
    expect(await instructions.nth(0).textContent()).toBe('合成成员乙指令');
    expect(await instructions.nth(1).textContent()).toBe('乙历史指令'.repeat(180));
    expect(await instructions.nth(1).evaluate((node) => getComputedStyle(node).overflowWrap)).toBe('anywhere');
    expect(await page.evaluate(() => window.profileWrites)).toEqual([]);
    await historyB.getByRole('button', { name: '带入编辑草稿', exact: true }).click();
    await historyB.getByRole('alert').getByText('历史版本引用了当前不可用的岗位或技能', { exact: false }).waitFor();
    await historyB.getByRole('button', { name: '仅带入岗位指令', exact: true }).press('Enter');
    const editor = page.locator('.agent-management-editor');
    const instructionDraft = editor.getByRole('textbox', { name: /^指令 \/ 说明 Markdown/ });
    expect(await instructionDraft.inputValue()).toBe('乙历史指令'.repeat(180));
    expect(await instructionDraft.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await editor.getByLabel('名称').inputValue()).toBe('合成成员乙');
    expect(await editor.getByLabel('职责').inputValue()).toBe('合成成员乙职责');
    expect(await page.evaluate(() => window.profileWrites)).toEqual([]);
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    const writes = await page.evaluate(() => window.profileWrites);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ id: 'agent-b', name: '合成成员乙', description: '合成成员乙职责',
      deliverables: '合成成员乙交付', skillIds: ['skill-current'], instructions: '乙历史指令'.repeat(180) });
    expect(await page.evaluate(() => window.historyCalls)).toEqual({ list: ['agent-a', 'agent-a', 'agent-b', 'agent-b'], read: ['agent-a', 'agent-b'] });
  } finally {
    await browser.close();
  }
}, 30_000);
