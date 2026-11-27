import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

function edgeProcesses() {
  const query = `$p=Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}' | Where-Object { $_.Name -eq 'msedge.exe' -and $_.CommandLine -like '*--remote-debugging-pipe*' } | Select-Object ProcessId,ParentProcessId,CreationDate; ConvertTo-Json -InputObject @($p) -Compress`;
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', windowsHide: true }));
}

it('recovers archive write and independent review outcomes without resubmitting', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ArchiveMaintenancePanel } from './ArchiveMaintenancePanel.jsx';
        const mode = window.scenario;
        const routine = mode === 'routine-policy';
        const at = '2026-11-20T00:00:00.000Z';
        const proposal = { id: 'fixture-proposal', status: 'proposed', sourceKind: 'goal_workflow',
          relativePath: '合成提案.md', createdAt: at, sourceDigest: 'a'.repeat(64), baselineDigest: 'b'.repeat(64), proposalDigest: 'c'.repeat(64) };
        const reviewTask = { id: 'fixture-review', agentId: 'fixture-reviewer', cardId: 'fixture-card', execution: { status: 'pending' } };
        const calls = window.fixture = { applies: [], ownerReads: 0, lists: 0, workflows: 0, reconcile: [],
          creates: [], taskReads: [], opened: [] };
        let durableStatus = routine ? 'written' : 'proposed';
        let readsBlocked = false;
        let currentChanged = false;
        let reviewAssignment = null;
        window.restoreReads = () => { readsBlocked = false; };
        window.setCurrentChanged = value => { currentChanged = value; };
        const summary = () => ({ ...proposal, status: durableStatus });
        const routineText = '合成档案 <!-- archive-routine:status:begin --> 已核准 <!-- archive-routine:status:end -->';
        let policy = null;
        let showStaleRevocation = false;
        let failPolicyRead = false;
        window.failNextPolicyRead = () => { failPolicyRead = true; };
        window.routineCalls = { lists: 0, issued: [], revoked: [] };
        const adapter = {
          getGoalWorkflow: async () => {
            calls.workflows++;
            if (mode === 'receipt-only') throw new Error('fixture workflow unavailable');
            return { handoffId: 'fixture-source', status: 'complete', steps: [{ status: 'accepted' }] };
          },
          ...(mode === 'lost-response' ? { dispatchRequiredArchiveMaintenance: () => { throw new Error('Unexpected dispatch'); } } : {}),
          listArchiveMaintenanceProposals: async () => {
            calls.lists++;
            if (readsBlocked && mode !== 'summary-only') throw new Error('fixture summary unavailable');
            return mode === 'accepted-without-proposal' ? [] : [summary()];
          },
          getArchiveMaintenanceOwnerView: async () => {
            calls.ownerReads++;
            if (readsBlocked) throw new Error('fixture detail unavailable');
            const baseline = durableStatus === 'proposed' && !currentChanged;
            return { ...summary(), baselineText: baseline ? '合成旧档案' : null,
              currentText: currentChanged ? '合成档案已被另外更新' : baseline ? '合成旧档案' : '合成新档案',
              proposalText: routine ? routineText : '合成新档案', archiveBindingId: 'fixture-binding',
              currentMatchesBaseline: baseline, currentMatchesProposal: !baseline && !currentChanged,
              currentDigest: currentChanged ? 'e'.repeat(64) : baseline ? proposal.baselineDigest : proposal.proposalDigest,
              reviewReadiness: baseline ? { owner: true, independentAgent: true } : null, reviewAssignment,
              writeEvidence: durableStatus === 'written' ? { kind: 'verified-write', checkedAt: at, readbackDigest: proposal.proposalDigest } : null };
          },
          ...(routine ? {
            async listArchiveRoutineWriterPolicies({ projectName }) {
              window.routineCalls.lists++;
              if (projectName !== '合成项目') throw new Error('unexpected policy project');
              if (failPolicyRead) {
                failPolicyRead = false;
                throw new Error('fixture policy list unavailable');
              }
              if (showStaleRevocation) {
                showStaleRevocation = false;
                return [{ ...policy, revokedAt: null }];
              }
              return policy ? [policy] : [];
            },
            async issueArchiveRoutineWriterPolicy(input) {
              window.routineCalls.issued.push(input);
              policy = { policyId: 'fixture-policy', projectName: '合成项目', bindingId: 'fixture-binding',
                relativePath: proposal.relativePath, sectionId: input.sectionId, proofProposalId: proposal.id,
                proofProposalDigest: proposal.proposalDigest, expiresAt: input.expiresAt, maxAttempts: input.maxAttempts,
                attempts: 0, assurance: input.assurance, createdAt: at, revokedAt: null };
              return policy;
            },
            async revokeArchiveRoutineWriterPolicy(input) {
              window.routineCalls.revoked.push(input);
              policy = { ...policy, revokedAt: at };
              showStaleRevocation = true;
              return policy;
            },
          } : {}),
          applyArchiveMaintenanceProposal: async (input) => {
            calls.applies.push(input);
            durableStatus = mode === 'unknown' ? 'write_uncertain' : 'written';
            readsBlocked = mode !== 'lost-response';
            if (mode === 'receipt-only') return summary();
            if (mode === 'unknown') return { ...summary(), status: 'written', proposalDigest: 'd'.repeat(64) };
            throw new Error('fixture writer response lost');
          },
          reconcileArchiveMaintenanceProposal: async (id) => {
            calls.reconcile.push(id);
            durableStatus = 'written';
            return summary();
          },
          createArchiveMaintenanceReviewHandoff: async (input) => {
            calls.creates.push(input);
            readsBlocked = ['review-view-unavailable', 'review-unknown'].includes(mode);
            if (mode !== 'review-unknown') reviewAssignment = {
              reviewHandoffId: mode === 'review-changed-assignment' ? 'other-review' : reviewTask.id,
              reviewerAgentId: mode === 'review-changed-assignment' ? 'other-reviewer' : reviewTask.agentId,
              proposalDigest: proposal.proposalDigest, status: 'assigned',
            };
            if (['review-reply-lost', 'review-unknown'].includes(mode)) throw new Error('fixture creation response lost');
            return reviewTask;
          },
          getHandoff: async (id) => {
            calls.taskReads.push(id);
            if (id !== reviewTask.id) throw new Error('unknown fixture task');
            return reviewTask;
          },
        };
        const sourceHandoff = { id: 'fixture-source', cardId: 'fixture-card', snapshot: { card: { projectName: '合成项目' } } };
        const reviewer = { id: reviewTask.agentId, name: '合成审核员', projectName: '合成项目', status: 'enabled' };
        createRoot(document.getElementById('root')).render(<ArchiveMaintenancePanel adapter={adapter} sourceHandoff={sourceHandoff}
          handoffs={[]} agents={[reviewer]} onViewHandoff={task => calls.opened.push(task.id)} archiveWriteCapability />);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    console.info(`ARCHIVE_UI_EDGE ${JSON.stringify(edgeProcesses())}`);
    for (const scenario of ['lost-response', 'receipt-only', 'summary-only', 'unknown', 'accepted-without-proposal', 'review-reply-lost',
      'review-view-unavailable', 'review-unknown', 'review-changed-assignment', 'routine-policy']) {
      const page = await browser.newPage({ viewport: { width: scenario === 'receipt-only' ? 1120 : 390, height: 800 } });
      try {
        const panel = page.locator('.archive-maintenance-panel');
        const status = (text) => panel.getByRole('status').filter({ hasText: text });
        const apply = panel.getByRole('button', { name: '确认应用此提案', exact: true });
        await page.setContent('<!doctype html><div id="root"></div>');
        await page.evaluate((value) => { window.scenario = value; }, scenario);
        await page.addScriptTag({ content: outputFiles[0].text });
        if (scenario === 'lost-response') {
          await panel.getByText('查看档案修改建议', { exact: true }).waitFor();
          expect(await page.evaluate(() => [window.fixture.lists, window.fixture.workflows])).toEqual([0, 0]);
        }
        await panel.getByText('查看档案修改建议', { exact: true }).click();
        if (scenario === 'accepted-without-proposal') {
          await expect.poll(() => page.evaluate(() => [window.fixture.lists, window.fixture.workflows])).toEqual([1, 1]);
          expect(await panel.getByLabel('已保存提案').locator('option').count()).toBe(1);
          continue;
        }
        await panel.getByLabel('已保存提案').selectOption('fixture-proposal');
        expect(await page.evaluate(() => [window.fixture.lists, window.fixture.workflows])).toEqual([1, 0]);
        if (scenario === 'lost-response') {
          const confirmation = panel.getByRole('checkbox', { name: /确认应用此提案/ });
          const refresh = panel.getByRole('button', { name: '重新查看档案内容' });
          await confirmation.check();
          await page.evaluate(() => window.setCurrentChanged(true));
          await refresh.click();
          await status('档案内容自提交建议后已变化').waitFor();
          expect(await confirmation.isChecked()).toBe(false);
          expect(await apply.isEnabled()).toBe(false);
          expect(await page.evaluate(() => [window.fixture.lists, window.fixture.ownerReads, window.fixture.workflows])).toEqual([1, 2, 0]);
          await page.evaluate(() => window.setCurrentChanged(false));
          await refresh.click();
          await status('当前档案内容与提交建议时一致').waitFor();
          expect(await page.evaluate(() => [window.fixture.lists, window.fixture.ownerReads, window.fixture.workflows])).toEqual([1, 3, 0]);
        }
        if (scenario === 'routine-policy') {
          const routinePanel = panel.locator('.archive-routine-policy-panel');
          const summary = routinePanel.getByText('例行写回授权', { exact: true });
          await summary.waitFor();
          const foldedReads = await page.evaluate(async () => {
            await new Promise(requestAnimationFrame);
            return window.routineCalls.lists;
          });
          expect(foldedReads).toBe(0);
          await page.evaluate(() => window.failNextPolicyRead());
          await summary.click();
          const issue = routinePanel.getByRole('button', { name: '授予此范围的例行授权' });
          const retry = routinePanel.getByRole('button', { name: '重新读取授权' });
          await routinePanel.getByRole('alert').waitFor();
          expect(await issue.isEnabled()).toBe(false);
          expect(await page.evaluate(() => window.routineCalls.lists)).toBe(1);
          await retry.click();
          await routinePanel.getByText(/此项目和档案绑定下尚无授权/u).waitFor();
          await routinePanel.getByText('查看绑定与摘要', { exact: true }).click();
          expect(await page.evaluate(() => window.routineCalls.lists)).toBe(2);
          await issue.click();
          await routinePanel.getByText('已从服务读回最新授权状态').waitFor();
          const revoke = routinePanel.getByRole('button', { name: '撤销授权' });
          await revoke.click();
          await routinePanel.getByRole('alert').waitFor();
          expect(await page.evaluate(() => window.routineCalls.lists)).toBe(4);
          expect(await revoke.isEnabled()).toBe(false);
          await retry.click();
          await routinePanel.getByText(/区块 status · 已撤销/u).waitFor();
          expect(await page.evaluate(() => window.routineCalls.lists)).toBe(5);
          const calls = await page.evaluate(() => window.routineCalls);
          expect(calls.issued).toHaveLength(1);
          expect(calls.revoked).toEqual([{ policyId: 'fixture-policy' }]);
          continue;
        }
        if (scenario.startsWith('review-')) {
          await panel.getByLabel('独立审核成员').selectOption('fixture-reviewer');
          await panel.getByRole('button', { name: '创建独立审查任务', exact: true }).click();
          if (scenario === 'review-reply-lost') {
            await status('已读回独立审查任务').waitFor();
            await panel.getByText(/任务状态待回读/u).waitFor();
            expect(await panel.getByText('任务不存在', { exact: false }).count()).toBe(0);
            await panel.getByRole('button', { name: '打开任务', exact: true }).click();
            await expect.poll(() => page.evaluate(() => window.fixture.opened)).toEqual(['fixture-review']);
          } else if (scenario === 'review-view-unavailable') {
            await status('独立审查任务已保存。提案详情暂时无法读取').waitFor();
            await expect.poll(() => page.evaluate(() => window.fixture.opened)).toEqual(['fixture-review']);
          } else {
            await status(scenario === 'review-unknown' ? '本次创建结果待核对' : '独立审查分配已变化').waitFor();
            expect(await page.evaluate(() => window.fixture.opened)).toEqual([]);
          }
          expect(await panel.getByRole('button', { name: '创建独立审查任务', exact: true }).count()).toBe(0);
          expect(await page.evaluate(() => window.fixture.creates)).toEqual([{ proposalId: 'fixture-proposal', reviewerAgentId: 'fixture-reviewer' }]);
          expect(await page.evaluate(() => window.fixture.taskReads)).toEqual(scenario === 'review-reply-lost' ? ['fixture-review'] : []);
          expect(await page.evaluate(() => window.fixture.applies)).toEqual([]);
          continue;
        }
        await panel.getByRole('checkbox', { name: /确认应用此提案/ }).check();
        await apply.click();
        if (scenario === 'lost-response') {
          await status('档案已保存。').waitFor({ timeout: 2000 });
          await panel.getByText(/档案已更新，内容与确认的建议一致/).waitFor();
        } else if (scenario === 'unknown') {
          await status('暂时无法确认档案是否已保存。').waitFor({ timeout: 2000 });
          expect(await panel.getByText('已保存到档案 · 已验收工作流', { exact: true }).count()).toBe(0);
        } else {
          await status('档案已保存，暂时无法读取保存详情。').waitFor({ timeout: 2000 });
          await panel.getByText('已保存到档案 · 已验收工作流', { exact: true }).waitFor();
        }
        expect(await apply.count()).toBe(0);
        expect(await status('操作未完成').count()).toBe(0);
        if (scenario === 'unknown') {
          await page.evaluate(() => window.restoreReads());
          await panel.getByRole('button', { name: '查看并确认建议内容' }).click();
          await panel.getByRole('button', { name: '查看上次保存结果' }).click();
          await panel.getByText('已保存到档案 · 已验收工作流', { exact: true }).waitFor();
          expect(await page.evaluate(() => window.fixture.reconcile)).toEqual(['fixture-proposal']);
        }
        expect(await page.evaluate(() => window.fixture.applies)).toEqual([{
          id: 'fixture-proposal', proposalDigest: 'c'.repeat(64), confirmed: true, assurance: 'strong',
        }]);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
  expect(edgeProcesses()).toEqual([]);
}, 30_000);
