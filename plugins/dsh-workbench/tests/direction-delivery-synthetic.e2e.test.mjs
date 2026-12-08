import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, test } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createOperationsWorkspaceActions } from '../src/host/operations-workspace.mjs';
import { createWorkspaceBindingService } from '../src/host/workspace-binding.mjs';
import { createTaskDeliverablesService } from '../src/host/task-deliverables.mjs';

const clientDir = fileURLToPath(new URL('../src/client/', import.meta.url));

function git(root, ...args) {
  return execFileSync('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], { cwd: root, windowsHide: true,
    timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function readOwnedBrowserProcesses() {
  if (process.platform !== 'win32') return [];
  const output = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='msedge.exe'" | Where-Object CommandLine -Like '*--remote-debugging-pipe*' | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress`],
  { encoding: 'utf8', windowsHide: true }).trim();
  return output ? [JSON.parse(output)].flat() : [];
}

async function makeHost({ base, direction, projectName }) {
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const store = new WorkbenchStore(stateDir);
  try {
    ensureDefaultOrganization(store);
    let owner = true;
    const requireOwner = () => { if (!owner) throw new Error('owner-required'); };
    const operations = createOperationsWorkspaceActions({ store, requireOwner });
    const seedProject = await operations.createOperatingProject({ requestId: randomUUID(), name: projectName, preset: 'general' });
    const workspaceBinding = createWorkspaceBindingService({ store, isOwnerAction: () => owner });
    const deliverables = createTaskDeliverablesService({ store, resolveWorkspace: handoffId => workspaceBinding.inspect(handoffId) });
  const productAction = (method, ...args) => {
    requireOwner();
    if (method === 'listOperatingProjects') return operations.listOperatingProjects();
    if (method === 'createOperatingProject') return operations.createOperatingProject(args[0]);
    if (method === 'addOperatingProjectCapability') return operations.addOperatingProjectCapability(args[0]);
    if (method === 'previewTaskWorkspaceBinding') return workspaceBinding.preview(args[0]);
    if (method === 'bindTaskWorkspace') return workspaceBinding.bind(args[0]);
    if (method === 'inspectTaskDeliverables') return args[1] && typeof args[1] === 'object'
      ? deliverables.inspectTaskDeliverables(args[0], undefined, args[1])
      : deliverables.inspectTaskDeliverables(...args);
    if (method === 'getHandoffCreateReceipt') return store.getHandoffCreateReceipt(args[0].requestId);
    if (method === 'getHandoff') return store.getHandoff(args[0]);
    throw new Error(`unknown-synthetic-product-action:${method}`);
  };
  async function createAndRunTask(card, goal, capability) {
    const requestId = randomUUID();
    const handoff = store.createHandoff({ requestId, goal, cardId: card.id, agentId: card.responsibleAgentId,
      requireCardAssignee: true });
    const receipt = productAction('getHandoffCreateReceipt', { requestId });
    if (!receipt || receipt.id !== handoff.id || receipt.cardId !== card.id || receipt.goal !== goal) throw new Error('synthetic-handoff-receipt-mismatch');

    const workspaceRoot = path.join(base, `${direction}-workspace`);
    fs.mkdirSync(workspaceRoot, { recursive: true });
    if (direction === 'office') {
      fs.mkdirSync(path.join(workspaceRoot, 'reports'), { recursive: true });
      fs.writeFileSync(path.join(workspaceRoot, 'reports', 'monthly.csv'), '\uFEFFperiod,amount,source\r\n2026-12,0,template\r\n');
    } else {
      fs.mkdirSync(path.join(workspaceRoot, 'src'), { recursive: true });
      fs.mkdirSync(path.join(workspaceRoot, 'test'), { recursive: true });
      fs.writeFileSync(path.join(workspaceRoot, 'src', 'sum.mjs'), 'export const sum = values => 0;\n');
      fs.writeFileSync(path.join(workspaceRoot, 'test', 'smoke.mjs'), "import { sum } from '../src/sum.mjs';\nif (sum([2, 3]) !== 0) throw Error('baseline');\n");
    }
    git(workspaceRoot, 'init', '-b', 'synthetic-direction');
    git(workspaceRoot, 'config', 'user.name', 'Synthetic Direction Test');
    git(workspaceRoot, 'config', 'user.email', 'synthetic@example.invalid');
    git(workspaceRoot, 'add', '.');
    git(workspaceRoot, 'commit', '-m', 'synthetic baseline');
    const declaredScope = direction === 'office' ? ['reports'] : ['src', 'test'];
    const preview = productAction('previewTaskWorkspaceBinding', { handoffId: handoff.id, workspaceRoot, declaredScope });
    if (preview.status !== 'ready') throw new Error('synthetic-workspace-preview-not-ready');
    const binding = productAction('bindTaskWorkspace', preview.input);
    if (binding.status !== 'verified' || binding.binding.handoffId !== handoff.id) throw new Error('synthetic-workspace-binding-failed');

    let artifactPath;
    let testOutput = null;
    if (direction === 'office') {
      artifactPath = 'reports/monthly.csv';
      fs.writeFileSync(path.join(workspaceRoot, artifactPath), '\uFEFFperiod,amount,source\r\n2026-12,42,synthetic\r\n');
      const csv = fs.readFileSync(path.join(workspaceRoot, artifactPath), 'utf8').replace(/^\uFEFF/u, '').trimEnd().split(/\r?\n/u);
      expect(csv[0].split(',')).toEqual(['period', 'amount', 'source']);
      expect(csv[1].split(',')).toEqual(['2026-12', '42', 'synthetic']);
      testOutput = 'synthetic CSV columns and row verified';
    } else {
      artifactPath = 'src/sum.mjs';
      fs.writeFileSync(path.join(workspaceRoot, artifactPath), 'export const sum = values => values.reduce((total, value) => total + value, 0);\n');
      fs.writeFileSync(path.join(workspaceRoot, 'test', 'smoke.mjs'), "import { sum } from '../src/sum.mjs';\nif (sum([2, 3]) !== 5 || sum([]) !== 0) throw Error('sum smoke failed');\nconsole.log('synthetic sum smoke passed');\n");
      testOutput = execFileSync(process.execPath, [path.join(workspaceRoot, 'test', 'smoke.mjs')],
        { cwd: workspaceRoot, windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    }
    const sessionId = randomUUID();
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=? AND execution_status='pending'")
      .run(sessionId, requestId, handoff.id);
    store.completeHandoffExecution(handoff.id, sessionId, { summary: `${capability} synthetic delivery: ${artifactPath}; ${testOutput}`, metrics: [] }, requestId);
    const returned = await productAction('inspectTaskDeliverables', handoff.id, { listOnly: true });
    if (returned.status !== 'verified' || !returned.artifacts.some(item => item.path === artifactPath && item.status === 'candidate')) {
      throw new Error(`synthetic-deliverable-not-returned-by-host:${JSON.stringify(returned)}`);
    }
    const readback = productAction('getHandoff', handoff.id);
    const receiptReadback = productAction('getHandoffCreateReceipt', { requestId });
    if (readback.id !== handoff.id || readback.execution.status !== 'completed' || receiptReadback.id !== handoff.id) {
      throw new Error('synthetic-original-task-readback-failed');
    }
    return { ...readback, syntheticEvidence: { requestId, artifactPath, testOutput, capability } };
  }
    return { store, productAction, seedCard: seedProject.card, createAndRunTask,
      readOriginalTask: id => productAction('getHandoff', id), async close() { store.close(); } };
  } catch (error) {
    store.close();
    throw error;
  }
}

test.each([
  ['office', 'office', '日常办公', '合成办公固定格式项目'],
  ['code', 'code', '代码编写', '合成代码小改项目'],
])('%s project entry creates an original task, returns a file artifact, and reads it back through Host', async (direction, capability, label, projectName) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-direction-delivery-'));
  let host = null;
  let browser = null;
  let browserProcesses = [];
  try {
  host = await makeHost({ base, direction, projectName });
  const bundle = (await build({ stdin: { resolveDir: clientDir, loader: 'jsx', contents: `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { OperatingDirectionEntry } from './ProjectCatalog.jsx';
    import { TaskDeliverablesPanel } from './TaskDeliverablesPanel.jsx';
    const initialCards = ${JSON.stringify([host.seedCard])};
    const adapter = {
      listOperatingProjects: () => window.hostAction('listOperatingProjects'),
      createOperatingProject: input => window.hostAction('createOperatingProject', input),
      addOperatingProjectCapability: input => window.hostAction('addOperatingProjectCapability', input),
      inspectTaskDeliverables: (id, options) => window.hostAction('inspectTaskDeliverables', id, options),
    };
    function Fixture() {
      const [task, setTask] = useState(null);
      return task ? <main><button onClick={() => setTask(null)}>返回项目入口</button>
        <TaskDeliverablesPanel handoff={task} onInspectArtifacts={adapter.inspectTaskDeliverables} />
        <button onClick={async () => setTask(await window.hostAction('readOriginalTask', task.id))}>重新读取原任务</button></main>
        : <OperatingDirectionEntry adapter={adapter} cards={initialCards} capability={${JSON.stringify(capability)}} busy={false}
          onHandoff={async (card, goal, kind) => setTask(await window.hostAction('createAndRunTask', card, goal, kind))} />;
    }
    createRoot(document.getElementById('root')).render(<Fixture />);
  ` }, define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.css': 'empty' }, bundle: true, write: false })).outputFiles[0].text;
  browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    browserProcesses = readOwnedBrowserProcesses();
    console.info(JSON.stringify({ purpose: `synthetic-${direction}-direction-delivery`, processes: browserProcesses,
      parentPid: process.pid, startedAt: new Date().toISOString(), headless: true, noNetwork: true }));
    const page = await browser.newPage({ viewport: { width: 900, height: 720 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    await page.exposeFunction('hostAction', async (method, ...args) => {
      if (method === 'createAndRunTask') return host.createAndRunTask(...args);
      if (method === 'readOriginalTask') return host.readOriginalTask(args[0]);
      return host.productAction(method, ...args);
    });
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh-CN"><body><main id="root"></main></body></html>');
    for (const file of ['workbench.css', 'interface.css']) await page.addStyleTag({ content: fs.readFileSync(path.join(clientDir, file), 'utf8') });
    await page.addScriptTag({ content: bundle });

    await page.getByRole('combobox', { name: '项目' }).waitFor();
    await page.getByText('添加能力', { exact: true }).click();
    await page.getByRole('combobox', { name: '能力' }).selectOption(capability);
    await page.getByRole('button', { name: '添加', exact: true }).click();
    const handoffButton = page.getByRole('button', { name: `交办${label}`, exact: true });
    await handoffButton.waitFor();
    await handoffButton.click();
    await page.locator('details.task-deliverables > summary').click();
    const resultPanel = page.getByRole('region', { name: '工作区成果文件与差异' });
    await resultPanel.waitFor();
    await page.getByRole('button', { name: '查看变更文件', exact: true }).click();
    const artifactPath = direction === 'office' ? 'reports/monthly.csv' : 'src/sum.mjs';
    const inspect = page.getByRole('button', { name: `核验 ${artifactPath}`, exact: true });
    await inspect.click();
    const result = await page.getByRole('region', { name: '任务成果摘要' }).innerText();
    await page.getByText('查看文件内容（限量，只读文本）', { exact: true }).click();
    const preview = await page.locator('pre[aria-label^="文件内容："]').innerText();
    expect(result).toContain(direction === 'office' ? 'reports/monthly.csv' : 'synthetic sum smoke passed');
    expect(preview).toContain(direction === 'office' ? '2026-12,42,synthetic' : 'values.reduce');
    await page.getByRole('button', { name: '重新读取原任务' }).click();
    await page.getByRole('region', { name: '工作区成果文件与差异' }).waitFor();
  } finally {
    if (browser) await browser.close();
    const ownedIds = new Set(browserProcesses.map(item => item.ProcessId));
    const remaining = process.platform === 'win32' ? readOwnedBrowserProcesses().filter(item => ownedIds.has(item.ProcessId)) : [];
    console.info(JSON.stringify({ purpose: `synthetic-${direction}-direction-delivery-cleanup`, processCleanupVerified: process.platform === 'win32', remainingOwnedProcesses: remaining }));
    await host?.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}, 30000);
