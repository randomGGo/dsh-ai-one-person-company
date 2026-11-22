import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { app, BrowserWindow, dialog, ipcMain, session } from 'electron';

import { ArchiveService } from './archive/archive-service';
import { registerIpc } from './ipc';
import { CardSettingsService } from './cards/card-settings';
import { OrgConfigService, seedSampleTemplates } from './org/org-service';
import { GrantStore } from './security/grants';
import { buildManagedRegistry } from './security/managed-registry';
import { PrincipalRegistry } from './security/principal';
import { TextBroker } from './security/text-broker';
import { TaskEngine } from './tasks/task-engine';
import { TaskStore } from './tasks/task-store';

const DEFAULT_ARCHIVE_ROOT = 'F:\\AI\\AI协作档案';
const isE2E = process.env.AIWB_E2E === '1';

const archiveRoot = process.env.AIWB_ARCHIVE_ROOT
  ? path.resolve(process.env.AIWB_ARCHIVE_ROOT)
  : DEFAULT_ARCHIVE_ROOT;

/**
 * 任务数据库所在的本地数据根。
 *
 * 生产环境用 Electron 的 userData（本机应用数据目录），与 Markdown 档案、源码、
 * 合成夹具分开。可用 AIWB_DATA_ROOT 覆盖 —— 测试必须用它指向独立临时目录，
 * 绝不使用用户已有的生产数据库。
 */
function resolveDataRoot(): string {
  if (process.env.AIWB_DATA_ROOT) return path.resolve(process.env.AIWB_DATA_ROOT);
  return app.getPath('userData');
}

let mainWindow: BrowserWindow | null = null;
let taskEngine: TaskEngine | null = null;
let taskStore: TaskStore | null = null;
let orgService: OrgConfigService | null = null;
/** M2-B2A：可信身份登记表（Owner / Agent 通道） */
const principals = new PrincipalRegistry();
let grantStore: GrantStore | null = null;
let textBroker: TextBroker | null = null;
/** M2-C1：本机项目卡片显示设置（Owner-side，仅本机配置） */
let cardSettings: CardSettingsService | null = null;

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 720,
    show: !isE2E,
    backgroundColor: '#070B11',
    title: 'AI一人公司',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  // 只允许加载本地界面；新窗口与外部导航一律拒绝
  const rendererFileUrl = pathToFileURL(path.join(__dirname, '../renderer/index.html')).toString();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    const allowed = devUrl
      ? url.startsWith(devUrl)
      : url === rendererFileUrl ||
        url.startsWith(`${rendererFileUrl}#`) ||
        url.startsWith(`${rendererFileUrl}?`);
    if (!allowed) event.preventDefault();
  });

  if (!isE2E) window.once('ready-to-show', () => window.show());

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    void window.loadURL(devUrl);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  return window;
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);

  /**
   * 单实例锁：同一用户重复启动应用时，让第二个进程退出，避免两个实例同时
   * 打开任务库、互相把对方正在运行的任务当成「进程中断」。
   *
   * 这是应用层的最小保证；TaskStore 内部另有租约判定，用于覆盖单实例锁
   * 覆盖不到的场景（例如测试、未来的多窗口或非 Electron 调用方）。
   * E2E 模式跳过，因为测试需要同时起两个真实进程验证多实例行为。
   */
  if (!isE2E) {
    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      console.log('[aiwb] 已有实例在运行，本实例退出（单实例锁）');
      app.quit();
      return;
    }
    app.on('second-instance', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
  }

  const service = new ArchiveService(archiveRoot);

  // 任务库：打开失败不应让整个应用崩溃到白屏，但要保留可观察的错误状态
  taskStore = new TaskStore({ dataRoot: resolveDataRoot() });
  try {
    taskStore.open();
    console.log(`[aiwb] task store: ${taskStore.databasePath}`);
    console.log(
      `[aiwb] task store lease: ${taskStore.hasLease ? 'held' : 'not held (another live instance owns it)'}`,
    );
  } catch (error) {
    console.error('[aiwb] task store unavailable:', (error as Error).message);
  }

  taskEngine = new TaskEngine(taskStore, {
    // 测试可用 AIWB_TASK_STEP_MS 放慢模拟节奏，以便在进程退出前保留「运行中」状态
    stepIntervalMs: Number(process.env.AIWB_TASK_STEP_MS) > 0
      ? Number(process.env.AIWB_TASK_STEP_MS)
      : undefined,
  });

  /**
   * M2-B1 组织配置：与任务库共用同一个 SQLite 连接（同一数据根、同一文件），
   * 但只做配置记录，不接入任何执行或权限。
   */
  if (taskStore.isOpen) {
    try {
      // 只有本次真正新建了库才播种示例模板。
      // 既有库（含旧版 v2、已删空模板但没有标记的情况）只补标记、不插模板，
      // 否则会撤销用户之前的删除。
      const seeded = seedSampleTemplates(taskStore.database, {
        freshDatabase: taskStore.isFreshDatabase,
      });
      if (seeded.positions > 0 || seeded.skills > 0) {
        console.log(
          `[aiwb] org templates seeded: positions=${seeded.positions} skills=${seeded.skills} (示例模板，非获批配置)`,
        );
      } else {
        console.log(
          `[aiwb] org templates: none seeded (${taskStore.isFreshDatabase ? 'fresh db but tables not empty' : 'existing database, deletion state preserved'})`,
        );
      }
      orgService = new OrgConfigService(taskStore.database, {
        knownProjects: async () => (await service.projects()).map((project) => project.name),
      });
    } catch (error) {
      console.error('[aiwb] org config unavailable:', (error as Error).message);
    }
  }

  // ------------------------------------------------------ M2-B2A 身份 / 策略 / broker
  if (taskStore.isOpen) {
    try {
      grantStore = new GrantStore(taskStore.database);
      textBroker = new TextBroker({
        archiveRoot,
        grants: grantStore,
        // 纳管清单来自档案索引：scanner 排除的目录与 04/90/99 从来不会进入索引，
        // 因此它们的对象身份天然不在登记表里，无法被 grant 打开。
        managed: async () => {
          const index = await service.ensureIndex();
          return buildManagedRegistry(index.docs);
        },
      });
      // 生产策略从空开始：这里只报告条数，绝不预置或补播任何 grant
      console.log(`[aiwb] security grants: ${grantStore.count()} configured (default-deny)`);

      // M2-C1：本机项目卡片显示设置（Owner-side，仅本机配置，不回写任何 Markdown）
      cardSettings = new CardSettingsService(taskStore.database, {
        knownProjects: async () => (await service.projects()).map((project) => project.name),
      });
      console.log(`[aiwb] project card settings: ${cardSettings.list().length} saved (local-only)`);
    } catch (error) {
      console.error('[aiwb] security broker unavailable:', (error as Error).message);
    }
  }

  registerIpc(
    service,
    () => mainWindow,
    app.getVersion(),
    taskEngine,
    () => orgService,
    {
      principals,
      grants: () => grantStore,
      broker: () => textBroker,
      cards: () => cardSettings,
      lookupAgent: async (agentId) => {
        if (!orgService) return null;
        try {
          const agent = orgService.getAgent(agentId);
          return { status: agent.status };
        } catch {
          return null;
        }
      },
    },
  );

  mainWindow = createWindow();
  mainWindow.on('closed', () => {
    mainWindow = null;
    // Owner 主窗是应用的唯一主界面：它关闭后应用应当退出。
    // 只靠 `window-all-closed` 不够 —— 通过 Owner `openAgentSession` 建立的受控 Agent
    // 窗口是隐藏窗口，Owner 关闭后它仍存在，`window-all-closed` 因此永不触发，
    // Electron 进程会滞留（B2A bootstrap 复现：Owner 关闭后仅剩隐藏 Agent 窗口）。
    // 这里沿用既有生命周期（`app.quit()` → `will-quit` 清理 taskEngine/taskStore），
    // 并保持 Darwin 既有规则不变（macOS 关闭窗口不退出应用）。
    if (process.platform !== 'darwin') app.quit();
  });

  // Owner 通道只绑定主窗口 WebContents；关闭时撤销，避免旧 id 复用后仍被当 Owner
  const ownerWebContentsId = mainWindow.webContents.id;
  principals.registerOwner(ownerWebContentsId);
  mainWindow.on('closed', () => {
    principals.unregisterOwner(ownerWebContentsId);
  });

  /**
   * M2-B2A：创建**受控 Agent WebContents**。
   *
   * 这是合同允许的「受控 Agent WebContents」方案：由主进程创建、加载同一份界面代码，
   * 但**在登记时绑定 agentId**。因此该窗口里的任何请求都是 agent 身份：
   * - `window.aiwb.agent.*` 可用（受控 broker）；
   * - `window.aiwb.org.*` / `archive:*` / `tasks:*` / `security:*` 全部被主进程拒绝，
   *   即使界面按钮可见也调不动（不是靠隐藏 UI）。
   *
   * 只有 Owner 通道能请求创建；agentId 必须是存在的 Agent。
   * 窗口本身隐藏，避免干扰 Owner 界面。
   */
  ipcMain.handle('agent:session-open', async (event, rawAgentId: unknown) => {
    try {
      principals.requireOwner(event.sender.id);
    } catch {
      return { ok: false, error: { code: 'unauthorized', message: '该操作仅限 Owner 管理通道' } };
    }
    if (typeof rawAgentId !== 'string' || rawAgentId.trim().length === 0) {
      return { ok: false, error: { code: 'invalid-input', message: 'agentId 必须是非空字符串' } };
    }
    const agent = orgService?.listAgents().find((item) => item.id === rawAgentId);
    if (!agent) {
      return { ok: false, error: { code: 'unknown-agent', message: '指定的 Agent 不存在' } };
    }

    const agentWindow = new BrowserWindow({
      show: false,
      width: 900,
      height: 640,
      backgroundColor: '#070B11',
      title: `Agent 通道：${agent.name}`,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    });
    agentWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    principals.bindAgent(agentWindow.webContents.id, agent.id);
    const boundWebContentsId = agentWindow.webContents.id;
    agentWindow.on('closed', () => {
      principals.unbindAgent(boundWebContentsId);
    });

    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl) {
      await agentWindow.loadURL(devUrl);
    } else {
      await agentWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
    }

    return {
      ok: true,
      data: { webContentsId: boundWebContentsId, agentId: agent.id, agentName: agent.name },
    };
  });

  // 窗口就绪后再启动调度，避免在渲染层订阅前推进
  mainWindow.webContents.once('did-finish-load', () => {
    taskEngine?.start();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  taskEngine?.dispose();
  taskStore?.close();
});

process.on('uncaughtException', (error) => {
  if (process.env.AIWB_E2E === '1') {
    console.error('[aiwb] uncaught exception', error);
    return;
  }
  void dialog.showErrorBox('AI一人公司启动失败', String(error));
});
