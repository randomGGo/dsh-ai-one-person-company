/**
 * M2-B2A-H1-R2 隔离 test-main：**真实 Electron 主进程 + 真实 ipcMain + 真实 preload**
 * 的 list 中途故障验证。
 *
 * 源审残留（H1-R1）：`work/m2b2a-h1-r1/attempt001/list-fault-ipc.mjs` 直接调用
 * `broker.list()`，属 Broker 层 DI，**不构成 IPC 传播证据**。
 *
 * 本文件是同一条判据的**真实 IPC** 版本：
 *
 * - 主进程用的是**产品的 `registerIpc()`**（未被改写）；`agent:docs-list` 的
 *   principal 绑定、sender 校验、`lookupAgent` 启停校验、BrokerError→ApiResult
 *   映射全部是产品代码；
 * - 调用方是**真实 Electron BrowserWindow**，加载**产品 preload**
 *   （`out/preload/index.js`，contextBridge 暴露 `window.aiwb`），
 *   经 `ipcRenderer.invoke` 发出请求；
 * - 故障注入只在**测试侧的 broker 构造 DI**（篡改 registry / 让 finalPathOf 在
 *   第二项抛错），不新增任何生产故障开关，也不改产品 ipc.ts / preload。
 *
 * 断言：第一条 entry 有效后，第二项故障 → **整个 RPC 拒绝**、调用方拿不到任何
 * entries；对照组（无故障）返回 2 条；未绑定身份的窗口调用被 unauthorized，
 * 证明 handler 看到的是真实 sender id。
 *
 * 只用临时合成 archive / dataRoot / 合成 grant；不碰真实档案、99、生产 DB/grant。
 */

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { app, BrowserWindow, ipcMain } from 'electron';

import { ArchiveService } from '../src/main/archive/archive-service';
import { registerIpc } from '../src/main/ipc';
import { GrantStore } from '../src/main/security/grants';
import { buildManagedRegistry } from '../src/main/security/managed-registry';
import { PrincipalRegistry } from '../src/main/security/principal';
import { TextBroker } from '../src/main/security/text-broker';
import { TaskEngine } from '../src/main/tasks/task-engine';
import { TaskStore } from '../src/main/tasks/task-store';

const P = '02-项目档案';
const PROJECT = 'Alpha';
const AGENT_ID = 'agent-h1r2-ipc';
const DOC_A = `${P}/Alpha/a.md`;
const DOC_B = `${P}/Alpha/b.md`;

interface Check {
  name: string;
  ok: boolean;
  invalidCondition: boolean;
  detail: string;
}

const checks: Check[] = [];

function check(name: string, ok: unknown, detail = ''): boolean {
  const isBool = typeof ok === 'boolean';
  const passed = isBool && ok;
  checks.push({ name, ok: passed, invalidCondition: !isBool, detail: String(detail) });
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
  return passed;
}

/** 渲染层真实调用：经 preload → ipcRenderer.invoke → 产品 ipcMain handler */
async function callListDocIds(win: BrowserWindow, project: string): Promise<unknown> {
  return win.webContents.executeJavaScript(
    `window.aiwb.agent.listDocs(${JSON.stringify(project)})
       .then((r) => ({ ok: true, status: r.status, action: r.action,
                       n: Array.isArray(r.entries) ? r.entries.length : null,
                       paths: Array.isArray(r.entries) ? r.entries.map((e) => e.relPath) : null }))
       .catch((e) => ({ ok: false, code: (e && e.code) || null, message: String((e && e.message) || e) }))`,
    true,
  );
}

async function main(): Promise<number> {
  const evidenceDir = process.env.AIWB_H1R2_EVIDENCE_DIR;
  if (!evidenceDir || !path.isAbsolute(evidenceDir)) {
    console.error('AIWB_H1R2_EVIDENCE_DIR 必须是绝对路径');
    return 2;
  }
  fs.mkdirSync(evidenceDir, { recursive: true });

  const repoRoot = path.resolve(process.cwd());
  const preload = path.join(repoRoot, 'out', 'preload', 'index.js');
  if (!fs.existsSync(preload)) {
    console.error(`缺少构建产物 preload：${preload}`);
    return 2;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-h1r2-ipc-'));
  const archive = path.join(tmp, 'archive');
  const dataRoot = path.join(tmp, 'data');
  const pagePath = path.join(tmp, 'page.html');

  function write(rel: string, content: string): string {
    const full = path.join(archive, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    return full;
  }

  fs.mkdirSync(dataRoot, { recursive: true });
  write(`${P}/Alpha/00-项目入口.md`, '# Alpha 入口\n\nAlpha 项目入口。\n');
  write(DOC_A, '# A 标题\n\n第一项中文正文。\n');
  write(DOC_B, '# B 标题\n\n第二项中文正文。\n');
  const hashFixture = (rel: string) =>
    createHash('sha256').update(fs.readFileSync(path.join(archive, ...rel.split('/')))).digest('hex');
  const fixtureHashesBefore = Object.fromEntries([DOC_A, DOC_B].map((rel) => [rel, hashFixture(rel)]));
  fs.writeFileSync(
    pagePath,
    '<!doctype html><html><head><meta charset="utf-8"><title>h1r2-test-main</title></head><body></body></html>',
    'utf8',
  );

  const result: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    mode: 'isolated-electron-test-main-real-ipc',
    isolation: { tmp, archive, dataRoot },
    checks: [],
  };

  const store = new TaskStore({ dataRoot });
  store.open();
  const grants = new GrantStore(store.database);
  const service = new ArchiveService(archive);
  const index = await service.ensureIndex();
  const principals = new PrincipalRegistry();
  const engine = new TaskEngine(store);

  // 合成 allow：list 全项目 + 两条文档 read（只写隔离临时库）
  grants.upsert({ agentId: AGENT_ID, projectName: PROJECT, action: 'list', resource: '*', effect: 'allow' });
  for (const rel of [DOC_A, DOC_B]) {
    grants.upsert({ agentId: AGENT_ID, projectName: PROJECT, action: 'read', resource: rel, effect: 'allow' });
  }

  /** 当前场景使用的 broker：由测试侧构造，可带窄 DI 故障 */
  let currentBroker: TextBroker | null = null;

  // 仅观察真实产品 handler 返回给 Electron 的 ApiResult；实际注册和执行仍由产品代码完成。
  const rawAgentListResults: unknown[] = [];
  const originalHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel, listener) =>
    originalHandle(channel, async (event, ...args) => {
      const response = await listener(event, ...args);
      if (channel === 'agent:docs-list') rawAgentListResults.push(response);
      return response;
    })
  ) as typeof ipcMain.handle;
  try {
    registerIpc(
      service,
      () => null,
      '0.0.0-h1r2',
      engine,
      () => null,
      {
        principals,
        grants: () => grants,
        broker: () => currentBroker,
        cards: () => null,
        lookupAgent: async () => ({ status: 'enabled' }),
      },
    );
  } finally {
    ipcMain.handle = originalHandle;
  }

  const realRegistry = buildManagedRegistry(index.docs);

  let win: BrowserWindow | null = null;
  let strangerWin: BrowserWindow | null = null;

  try {
    win = new BrowserWindow({
      show: false,
      width: 640,
      height: 480,
      webPreferences: {
        preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    const boundId = win.webContents.id;
    principals.bindAgent(boundId, AGENT_ID);
    await win.loadFile(pagePath);

    const apiReady = await win.webContents.executeJavaScript('typeof window.aiwb?.agent?.listDocs');
    check('真实 preload 在 Agent 窗口暴露 window.aiwb.agent.listDocs', apiReady === 'function', String(apiReady));

    // 未绑定身份的窗口：用于证明 handler 依据真实 sender id 判定
    strangerWin = new BrowserWindow({
      show: false,
      width: 640,
      height: 480,
      webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
    });
    await strangerWin.loadFile(pagePath);
    const strangerResp = (await callListDocIds(strangerWin, PROJECT)) as { ok: boolean; code?: string };
    const strangerRaw = rawAgentListResults.at(-1) as { ok?: boolean; error?: { code?: string } } | undefined;
    check(
      '未绑定身份的窗口经真实 IPC 被产品 handler 拒绝（raw ApiResult）',
      strangerResp?.ok === false && strangerRaw?.ok === false && strangerRaw.error?.code === 'unauthorized',
      JSON.stringify({ renderer: strangerResp, rawApiResult: strangerRaw }),
    );

    // ---- 场景 0：对照组（无故障）→ 真实 IPC 返回 2 条 ----
    currentBroker = new TextBroker({
      archiveRoot: archive,
      grants,
      managed: async () => realRegistry,
    });
    const baseline = (await callListDocIds(win, PROJECT)) as {
      ok: boolean;
      status?: string;
      n?: number | null;
      paths?: string[] | null;
    };
    check(
      '对照组：真实 IPC list 成功返回 2 条',
      baseline?.ok === true && baseline?.status === 'ok' && baseline?.n === 2,
      JSON.stringify(baseline),
    );

    // ---- 场景 1：第一条有效、第二条 registry 身份不符 → 整次拒绝 ----
    const tamperedDocs = index.docs.map((doc) =>
      doc.relPath === DOC_B ? { ...doc, objectIdentity: { dev: '1', ino: '1', nlink: '1' } } : doc,
    );
    const tamperedRegistry = buildManagedRegistry(tamperedDocs as never);
    currentBroker = new TextBroker({
      archiveRoot: archive,
      grants,
      managed: async () => tamperedRegistry,
    });
    const mismatch = (await callListDocIds(win, PROJECT)) as {
      ok: boolean;
      code?: string;
      n?: number | null;
      paths?: string[] | null;
    };
    const mismatchRaw = rawAgentListResults.at(-1) as { ok?: boolean; error?: { code?: string } } | undefined;
    check(
      '第二项 registry 身份不符 → handler raw ApiResult 为 resource-mismatch',
      mismatch?.ok === false && mismatchRaw?.ok === false && mismatchRaw.error?.code === 'resource-mismatch',
      JSON.stringify({ renderer: mismatch, rawApiResult: mismatchRaw }),
    );
    check(
      '整次拒绝时调用方拿不到任何 entries（无部分列表）',
      mismatch?.n === null || mismatch?.n === undefined,
      JSON.stringify({ n: mismatch?.n, paths: mismatch?.paths ?? null }),
    );

    // ---- 场景 2：第一条有效、第二条绑柄路径 helper 故障（窄 DI）→ 整次拒绝 ----
    let finalPathCalls = 0;
    currentBroker = new TextBroker({
      archiveRoot: archive,
      grants,
      managed: async () => realRegistry,
      finalPathOf: (_fd: number) => {
        finalPathCalls += 1;
        if (finalPathCalls >= 2) throw new Error('injected helper failure on second entry');
        return path.join(archive, ...DOC_A.split('/'));
      },
    });
    const helperFault = (await callListDocIds(win, PROJECT)) as {
      ok: boolean;
      code?: string;
      n?: number | null;
      message?: string;
    };
    const helperFaultRaw = rawAgentListResults.at(-1) as {
      ok?: boolean;
      error?: { code?: string; detail?: { rule?: string } };
    } | undefined;
    check(
      '第二项 helper 故障 → handler raw ApiResult 为 denied/handle-path-unavailable',
      helperFault?.ok === false && helperFaultRaw?.ok === false &&
        helperFaultRaw.error?.code === 'denied' && helperFaultRaw.error.detail?.rule === 'handle-path-unavailable',
      JSON.stringify({ renderer: helperFault, rawApiResult: helperFaultRaw }),
    );
    check(
      'helper 故障拒绝时调用方拿不到任何 entries（无部分列表）',
      helperFault?.n === null || helperFault?.n === undefined,
      JSON.stringify({ n: helperFault?.n }),
    );
    check(
      'helper 故障确由第二项触发（第一项已成功打开）',
      finalPathCalls === 2,
      `finalPathCalls=${finalPathCalls}`,
    );

    // ---- 场景 3：故障后恢复 → 真实 IPC 仍可正常返回（非粘滞失败） ----
    currentBroker = new TextBroker({
      archiveRoot: archive,
      grants,
      managed: async () => realRegistry,
    });
    const recovered = (await callListDocIds(win, PROJECT)) as { ok: boolean; n?: number | null };
    check(
      '故障场景后同一通道恢复正常（2 条）',
      recovered?.ok === true && recovered?.n === 2,
      JSON.stringify(recovered),
    );

    // ---- 证明通道走的确实是产品 ipc.ts 的参数校验（不是测试自建 handler） ----
    const badPayload = await win.webContents.executeJavaScript(
      `window.aiwb.agent.listDocs('')
         .then((r) => ({ ok: true, status: r.status }))
         .catch((e) => ({ ok: false, code: (e && e.code) || null, message: String((e && e.message) || e) }))`,
      true,
    );
    const badPayloadRaw = rawAgentListResults.at(-1) as { ok?: boolean; error?: { code?: string } } | undefined;
    check(
      '空 projectName 经真实 IPC handler raw ApiResult 被拒绝（invalid-input）',
      badPayload?.ok === false && badPayloadRaw?.ok === false && badPayloadRaw.error?.code === 'invalid-input',
      JSON.stringify({ renderer: badPayload, rawApiResult: badPayloadRaw }),
    );

    // ---- fixture SHA256 前后一致 ----
    const fixtureHashesAfter = Object.fromEntries([DOC_A, DOC_B].map((rel) => [rel, hashFixture(rel)]));
    check(
      '合成 fixture SHA256 写前/验证后完全一致',
      JSON.stringify(fixtureHashesBefore) === JSON.stringify(fixtureHashesAfter),
      JSON.stringify({ before: fixtureHashesBefore, after: fixtureHashesAfter }),
    );
    result.fixtureHashes = { before: fixtureHashesBefore, after: fixtureHashesAfter };
    result.finalPathCalls = finalPathCalls;
    result.scenarios = { baseline, mismatch, mismatchRaw, helperFault, helperFaultRaw, recovered, stranger: strangerResp, strangerRaw, badPayload: badPayloadRaw };
  } finally {
    try {
      strangerWin?.destroy();
    } catch {
      /* ignore */
    }
    try {
      win?.destroy();
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* ignore */
    }
    const passed = checks.filter((c) => c.ok).length;
    result.finishedAt = new Date().toISOString();
    result.passed = passed;
    result.failed = checks.length - passed;
    result.invalidCondition = checks.filter((c) => c.invalidCondition).length;
    result.checks = checks;
    fs.writeFileSync(path.join(evidenceDir, 'list-fault-real-ipc-report.json'), JSON.stringify(result, null, 2), 'utf8');
    console.log(`\nH1-R2 list-fault real-IPC: ${passed}/${checks.length}, invalidCondition=${result.invalidCondition as number}`);
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      /* cleanup must not mask results */
    }
    return passed === checks.length ? 0 : 1;
  }
}

function writeFailureReport(error: unknown, evidenceDir: string | undefined): void {
  if (!evidenceDir || !path.isAbsolute(evidenceDir)) return;
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(
      path.join(evidenceDir, 'list-fault-real-ipc-report.json'),
      JSON.stringify(
        { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), error: String(error), checks },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

app.whenReady().then(async () => {
  let code = 1;
  try {
    code = await main();
  } catch (error) {
    check('H1-R2 隔离 test-main 执行完成', false, error instanceof Error ? error.message : String(error));
    console.error(error);
    writeFailureReport(error, process.env.AIWB_H1R2_EVIDENCE_DIR);
  } finally {
    app.exit(code);
  }
});
