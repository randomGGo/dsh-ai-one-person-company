import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TaskEngine } from '../../src/main/tasks/task-engine';
import { SCHEMA_VERSION, TaskStore, TaskStoreError } from '../../src/main/tasks/task-store';

/**
 * M2-A R2：三项缺陷的确定性回归。
 *
 * 1. 死 owner 的心跳新鲜度不能阻止崩溃恢复；同一已打开 Store 必须能在 owner 死亡后接管。
 * 2. 不兼容 schema 在任何持久写入（journal_mode PRAGMA / DDL / 租约）之前被拒绝。
 * 3. simulateFailure 写库失败时不得停掉 timer（任务必须继续推进）。
 *
 * 全部使用独立临时数据根；不触碰真实 userData、真实档案或旧 evidence。
 */

let roots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-m2a-r2-${tag}-`));
  roots.push(root);
  return root;
}

function track(store: TaskStore): TaskStore {
  stores.push(store);
  return store;
}

function open(root: string): TaskStore {
  const store = track(new TaskStore({ dataRoot: root }));
  store.open();
  return store;
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function journalMode(file: string): string {
  const db = new DatabaseSync(file);
  try {
    return String((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode);
  } finally {
    db.close();
  }
}

function userTables(file: string): string[] {
  const db = new DatabaseSync(file);
  try {
    return (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
  } finally {
    db.close();
  }
}

beforeEach(() => {
  roots = [];
  stores = [];
});

afterEach(() => {
  for (const store of stores) {
    if (store.isOpen) store.close();
  }
  stores = [];
  for (const root of roots) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  roots = [];
});

// ----------------------------------------------------------------- 问题 1

describe('R2-1 死 owner 必须能触发崩溃恢复', () => {
  it(
    'owner 心跳仍新鲜但进程已死时，新 Store 必须接管并恢复为 needs_review（原缺陷：recovered=0, status=running）',
    async () => {
      // 说明：真实的「子进程硬杀」验证放在 e2e/m2a-r2-crash.mjs（独立 Node 进程，
      // 更接近复查条件）。此处用等价构造：租约指向一个确定不存在的同机 PID，
      // 且 heartbeatAt 就是「现在」——这正是旧逻辑（fresh OR alivePid）会误判为 live 的状态。
      const root = makeRoot('crash-fresh-dead');

      const first = open(root);
      const created = first.create({ goal: 'crash owner task', projectName: null });
      first.claimNext();
      expect(first.get(created.id).status).toBe('running');
      first.close();

      // 伪造：同机、新鲜心跳、已死 PID
      fs.writeFileSync(
        path.join(root, 'tasks.owner.json'),
        JSON.stringify(
          {
            ownerId: 'owner-dead-fresh',
            pid: 999999,
            hostname: os.hostname(),
            heartbeatAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );

      const next = new TaskStore({ dataRoot: root });
      track(next);
      const info = next.open();

      expect(next.hasLease).toBe(true);
      expect(info.recoveredOnStartup).toBeGreaterThanOrEqual(1);

      const task = next.get(created.id);
      expect(task.status).toBe('needs_review');
      expect(task.events.some((event) => event.type === 'interrupted')).toBe(true);

      // 租约已指向本实例
      const lease = JSON.parse(fs.readFileSync(path.join(root, 'tasks.owner.json'), 'utf8')) as {
        pid: number;
      };
      expect(lease.pid).toBe(process.pid);
    },
    30_000,
  );

  it('同机 PID 存活时，即使心跳过期也视为活跃（不能因 TTL 误抢活跃 owner）', () => {
    const root = makeRoot('crash-alive-stale');
    const first = open(root);
    const created = first.create({ goal: 'alive but stale heartbeat', projectName: null });
    first.claimNext();

    // 篡改心跳为很久以前，但 PID 仍是本进程（活着）
    fs.writeFileSync(
      path.join(root, 'tasks.owner.json'),
      JSON.stringify(
        {
          ownerId: 'owner-alive-stale',
          pid: process.pid,
          hostname: os.hostname(),
          heartbeatAt: new Date(Date.now() - 60 * 60_000).toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );

    const second = track(new TaskStore({ dataRoot: root }));
    const info = second.open();

    expect(info.recoveredOnStartup).toBe(0);
    expect(second.hasLease).toBe(false);
    expect(second.get(created.id).status).toBe('running');
  });

  it('同一个已打开的非持有 Store，在 owner 死后通过 heartbeat 接管（不得依赖再开第三实例）', async () => {
    const root = makeRoot('crash-same-instance');

    const owner = open(root);
    const created = owner.create({ goal: 'owner alive initially', projectName: null });
    owner.claimNext();
    expect(owner.hasLease).toBe(true);

    // 第二个 Store 先打开：此时 owner 活跃，它应当不接管
    const second = new TaskStore({ dataRoot: root });
    track(second);
    second.open();
    expect(second.hasLease).toBe(false);
    expect(owner.get(created.id).status).toBe('running');

    // 把租约改成「同机、指向一个已不存在的 pid、但心跳刚刚」——旧逻辑会因此永远不接管
    const leasePath = path.join(root, 'tasks.owner.json');
    fs.writeFileSync(
      leasePath,
      JSON.stringify(
        {
          ownerId: 'owner-dead-but-fresh',
          pid: 999999,
          hostname: os.hostname(),
          heartbeatAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );
    // 让原 owner 交出租约（模拟它已死，不能再续租）
    owner.close();

    second.heartbeat();

    expect(second.hasLease).toBe(true);
    expect(second.get(created.id).status).toBe('needs_review');
    expect(
      second.get(created.id).events.some((event) => event.type === 'interrupted'),
    ).toBe(true);
  });

  it('真正活跃的 owner 不会被第二个 Store 接管或误恢复（含连续心跳）', () => {
    const root = makeRoot('live-owner');
    const first = open(root);
    const task = first.create({ goal: 'live owner task', projectName: null });
    first.claimNext();

    const second = track(new TaskStore({ dataRoot: root }));
    const info = second.open();

    expect(info.recoveredOnStartup).toBe(0);
    expect(second.hasLease).toBe(false);
    expect(first.get(task.id).status).toBe('running');
    expect(second.get(task.id).status).toBe('running');

    // 连续心跳也不能把活跃 owner 顶掉
    for (let i = 0; i < 3; i += 1) second.heartbeat();
    expect(first.hasLease).toBe(true);
    expect(second.hasLease).toBe(false);
    expect(second.get(task.id).status).toBe('running');
    expect(
      second.get(task.id).events.some((event) => event.type === 'interrupted'),
    ).toBe(false);
  });

  it('恢复后的任务不会自动推进，只有显式 resume 才离开 needs_review', async () => {
    const root = makeRoot('no-auto-replay');
    const first = open(root);
    const created = first.create({ goal: 'auto replay guard', projectName: null });
    first.claimNext();
    first.close();

    const next = open(root);
    const recovered = next.get(created.id);
    expect(recovered.status).toBe('needs_review');
    const stepsAtRecovery = recovered.stepsDone;
    const eventsAtRecovery = recovered.events.length;

    // 引擎启动不应把 needs_review 任务拉去跑
    const engine = new TaskEngine(next, { autoRun: true, stepIntervalMs: 60 });
    engine.start();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const afterEngine = next.get(created.id);
    expect(afterEngine.status).toBe('needs_review');
    expect(afterEngine.stepsDone).toBe(stepsAtRecovery);
    expect(afterEngine.events.length).toBe(eventsAtRecovery);
    engine.dispose();

    // 只有显式 resume 才继续
    engine.resume(created.id, '人工核对后继续');
    expect(['queued', 'running', 'completed']).toContain(next.get(created.id).status);
    engine.dispose();
  });
});

// ----------------------------------------------------------------- 问题 2

describe('R2-2 不兼容 schema 拒绝前不得持久改库', () => {
  it('schema_version=999：journal_mode、SHA、表、marker 全部不变（原缺陷：journal 变 wal）', () => {
    const root = makeRoot('schema-999');
    const dbPath = path.join(root, 'tasks.sqlite3');

    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec(
        "PRAGMA journal_mode=DELETE; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT; INSERT INTO meta VALUES('schema_version','999'); CREATE TABLE preserved_marker(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO preserved_marker VALUES(1,'retain');",
      );
    } finally {
      seed.close();
    }

    const before = {
      sha: sha256(dbPath),
      journal: journalMode(dbPath),
      tables: userTables(dbPath),
    };
    expect(before.journal).toBe('delete');
    expect(before.tables).toEqual(['meta', 'preserved_marker']);

    const bad = new TaskStore({ dataRoot: root });
    expect(() => bad.open()).toThrow(TaskStoreError);
    expect(bad.isOpen).toBe(false);
    bad.close();

    const after = {
      sha: sha256(dbPath),
      journal: journalMode(dbPath),
      tables: userTables(dbPath),
    };
    expect(after.journal).toBe('delete');
    expect(after.journal).toBe(before.journal);
    expect(after.sha).toBe(before.sha);
    expect(after.tables).toEqual(before.tables);

    const check = new DatabaseSync(dbPath);
    try {
      expect(
        (check.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string })
          .value,
      ).toBe('999');
      expect(
        (check.prepare('SELECT value FROM preserved_marker WHERE id=1').get() as { value: string })
          .value,
      ).toBe('retain');
    } finally {
      check.close();
    }
  });

  it('拒绝时不得写租约文件', () => {
    const root = makeRoot('schema-no-lease');
    const dbPath = path.join(root, 'tasks.sqlite3');

    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec(
        "PRAGMA journal_mode=DELETE; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT; INSERT INTO meta VALUES('schema_version','999');",
      );
    } finally {
      seed.close();
    }

    const bad = new TaskStore({ dataRoot: root });
    expect(() => bad.open()).toThrow(TaskStoreError);
    bad.close();

    expect(fs.existsSync(path.join(root, 'tasks.owner.json'))).toBe(false);
  });

  it('缺 schema_version 与无 meta 同样在不动库的前提下拒绝', () => {
    for (const [label, sql] of [
      ['no-version', 'CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;'],
      ['no-meta', "CREATE TABLE other(id INTEGER PRIMARY KEY); INSERT INTO other VALUES(1);"],
    ] as const) {
      const root = makeRoot(`schema-${label}`);
      const dbPath = path.join(root, 'tasks.sqlite3');
      const seed = new DatabaseSync(dbPath);
      try {
        seed.exec(`PRAGMA journal_mode=DELETE; ${sql}`);
      } finally {
        seed.close();
      }
      const beforeSha = sha256(dbPath);
      const beforeJournal = journalMode(dbPath);
      const beforeTables = userTables(dbPath);

      const bad = new TaskStore({ dataRoot: root });
      expect(() => bad.open()).toThrow(TaskStoreError);
      bad.close();

      expect(journalMode(dbPath)).toBe(beforeJournal);
      expect(sha256(dbPath)).toBe(beforeSha);
      expect(userTables(dbPath)).toEqual(beforeTables);
    }
  });

  it('全新库初始化：表、版本与 WAL 一并建立且可重开', () => {
    const root = makeRoot('schema-fresh');
    const store = open(root);

    expect(store.info().schemaVersion).toBe(SCHEMA_VERSION);
    expect(userTables(store.databasePath)).toEqual(
      expect.arrayContaining([
        'meta',
        'tasks',
        'task_steps',
        'task_events',
        'task_checkpoints',
        'task_artifacts',
      ]),
    );
    const db = new DatabaseSync(store.databasePath);
    try {
      expect(
        Number(
          (db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string })
            .value,
        ),
      ).toBe(SCHEMA_VERSION);
    } finally {
      db.close();
    }

    const firstPath = store.databasePath;
    store.close();
    const again = open(root);
    expect(again.databasePath).toBe(firstPath);
    expect(again.concurrency().limit).toBe(1);
  });
});

// ----------------------------------------------------------------- 问题 3

describe('R2-3 simulateFailure 写失败不得停摆任务', () => {
  it('事件写入被拒时 timer 不受影响，任务继续推进（原缺陷：stepsDone 停在 0）', async () => {
    const root = makeRoot('simfail');
    const store = open(root);
    const task = store.create({ goal: 'simulated failure atomicity', projectName: null });
    const engine = new TaskEngine(store, { autoRun: true, stepIntervalMs: 80 });
    engine.start();

    // 等任务真正跑起来并至少推进一步
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && store.get(task.id).stepsDone < 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(store.get(task.id).status).toBe('running');
    const stepsBefore = store.get(task.id).stepsDone;

    const db = new DatabaseSync(store.databasePath);
    db.exec(
      "CREATE TRIGGER reject_failed_event BEFORE INSERT ON task_events WHEN NEW.type='failed' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;",
    );

    let threw = false;
    try {
      engine.simulateFailure(task.id, 'should fail');
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);

    // 写失败后状态仍是 running，且没有 failed 事件
    const afterFail = store.get(task.id);
    expect(afterFail.status).toBe('running');
    expect(afterFail.events.some((event) => event.type === 'failed')).toBe(false);

    // 解除注入后，任务必须能继续推进 —— 这是旧缺陷的关键失败点
    db.exec('DROP TRIGGER reject_failed_event');
    db.close();

    const resumeDeadline = Date.now() + 8000;
    while (Date.now() < resumeDeadline && store.get(task.id).stepsDone <= stepsBefore) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(store.get(task.id).stepsDone).toBeGreaterThan(stepsBefore);

    engine.dispose();
  });

  it('正常失败成功提交后才停止计时并显示 failed', async () => {
    const root = makeRoot('simfail-ok');
    const store = open(root);
    const task = store.create({ goal: 'normal simulated failure', projectName: null });
    const engine = new TaskEngine(store, { autoRun: true, stepIntervalMs: 80 });
    engine.start();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && store.get(task.id).stepsDone < 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const failed = engine.simulateFailure(task.id, 'user marked simulated failure');
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toContain('simulated failure');

    const stepsAtFailure = store.get(task.id).stepsDone;
    await new Promise((resolve) => setTimeout(resolve, 400));
    // 已停止推进
    expect(store.get(task.id).stepsDone).toBe(stepsAtFailure);
    expect(store.get(task.id).status).toBe('failed');

    engine.dispose();
  });

  it('失败写入失败后仍可再正常失败（状态机未被破坏）', async () => {
    const root = makeRoot('simfail-retry');
    const store = open(root);
    const task = store.create({ goal: 'retry after failed write', projectName: null });
    const engine = new TaskEngine(store, { autoRun: false, stepIntervalMs: 80 });
    engine.start();

    const running = store.get(task.id);
    expect(running.status).toBe('running');

    const db = new DatabaseSync(store.databasePath);
    db.exec(
      "CREATE TRIGGER reject_failed_event BEFORE INSERT ON task_events WHEN NEW.type='failed' BEGIN SELECT RAISE(ABORT,'synthetic'); END;",
    );
    expect(() => engine.simulateFailure(task.id, 'inject')).toThrow();
    expect(store.get(task.id).status).toBe('running');
    db.exec('DROP TRIGGER reject_failed_event');
    db.close();

    const ok = engine.simulateFailure(task.id, 'after drop');
    expect(ok.status).toBe('failed');
    engine.dispose();
  });
});
