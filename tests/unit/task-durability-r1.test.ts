import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TaskEngine } from '../../src/main/tasks/task-engine';
import { SCHEMA_VERSION, TaskStore, TaskStoreError } from '../../src/main/tasks/task-store';

/**
 * M2-A R1：四项持久化/恢复缺陷的确定性回归。
 *
 * 每项都用「合成库 + 故障注入」复现原缺陷形态，并断言修复后：
 *  - 失败路径上所有相关表/内存值/队列行为都保持原状；
 *  - 正常路径行为不变。
 *
 * 全部使用独立临时数据根，不触碰用户 userData 数据库。
 */

let tempRoots: string[] = [];
let stores: TaskStore[] = [];

function makeRoot(tag: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-m2a-r1-${tag}-`));
  tempRoots.push(root);
  return root;
}

function track(store: TaskStore): TaskStore {
  stores.push(store);
  return store;
}

beforeEach(() => {
  tempRoots = [];
  stores = [];
});

afterEach(() => {
  for (const store of stores) {
    if (store.isOpen) store.close();
  }
  stores = [];
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  tempRoots = [];
});

function openStore(root: string, options: Partial<{ lexicalOnly: boolean }> = {}): TaskStore {
  void options;
  const store = track(new TaskStore({ dataRoot: root }));
  store.open();
  return store;
}

function tableNames(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    return (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- 1. 成果原子性

describe('R1-1 成果与事件必须原子提交', () => {
  it('事件插入失败时成果与事件都不落库（原缺陷：artifactRows=1, eventRows=0）', () => {
    const root = makeRoot('artifact');
    const store = openStore(root);
    const task = store.create({ goal: '成果原子性', projectName: null });

    const db = new DatabaseSync(store.databasePath);
    try {
      db.exec(
        "CREATE TRIGGER reject_artifact_event BEFORE INSERT ON task_events WHEN NEW.type = 'artifact' BEGIN SELECT RAISE(ABORT, 'synthetic event failure'); END;",
      );
    } finally {
      db.close();
    }

    const beforeArtifacts = store.get(task.id).artifacts.length;
    const beforeEvents = store.get(task.id).events.length;

    let failed = false;
    try {
      store.addArtifact(task.id, {
        kind: 'simulated-note',
        label: '不应保存',
        contentRef: '不应保存的内容',
      });
    } catch (error) {
      failed = true;
      expect(error).toBeTruthy();
    }
    expect(failed).toBe(true);

    const after = store.get(task.id);
    expect(after.artifacts.length).toBe(beforeArtifacts);
    expect(after.events.length).toBe(beforeEvents);

    // 直接查库，确认两表都没有残留
    const verify = new DatabaseSync(store.databasePath);
    try {
      const artifactRows = Number(
        (verify.prepare('SELECT COUNT(*) AS n FROM task_artifacts WHERE task_id = ?').get(task.id) as {
          n: number;
        }).n,
      );
      const eventRows = Number(
        (
          verify
            .prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND type = 'artifact'")
            .get(task.id) as { n: number }
        ).n,
      );
      expect(artifactRows).toBe(0);
      expect(eventRows).toBe(0);
    } finally {
      verify.close();
    }
  });

  it('正常路径：成果与对应事件一起成功，且可跨重开读回', () => {
    const root = makeRoot('artifact-ok');
    const store = openStore(root);
    const task = store.create({ goal: '成果正常路径', projectName: null });

    store.addArtifact(task.id, {
      kind: 'simulated-note',
      label: '正常成果',
      contentRef: '内联文本成果',
    });

    const after = store.get(task.id);
    expect(after.artifacts).toHaveLength(1);
    expect(after.events.filter((event) => event.type === 'artifact')).toHaveLength(1);

    store.close();
    const reopened = openStore(root);
    const persisted = reopened.get(task.id);
    expect(persisted.artifacts).toHaveLength(1);
    expect(persisted.artifacts[0].label).toBe('正常成果');
    expect(persisted.events.filter((event) => event.type === 'artifact')).toHaveLength(1);
  });

  it('同一任务连续两次失败注入后成果数仍为 0，不产生分叉历史', () => {
    const root = makeRoot('artifact-twice');
    const store = openStore(root);
    const task = store.create({ goal: '连续失败', projectName: null });

    const db = new DatabaseSync(store.databasePath);
    try {
      db.exec(
        "CREATE TRIGGER reject_artifact_event BEFORE INSERT ON task_events WHEN NEW.type = 'artifact' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
      );
    } finally {
      db.close();
    }

    for (let i = 0; i < 2; i += 1) {
      expect(() =>
        store.addArtifact(task.id, { kind: 'simulated-note', label: `失败${i}`, contentRef: 'x' }),
      ).toThrow();
    }
    expect(store.get(task.id).artifacts).toHaveLength(0);
    expect(store.get(task.id).events.filter((event) => event.type === 'artifact')).toHaveLength(0);
  });
});

// ------------------------------------------------ 2. 并发设置持久化先于内存发布

describe('R1-2 并发设置失败不得改内存或调度行为', () => {
  it('写 meta 失败时内存与持久值都保持 1（原缺陷：memory=3, persisted=1）', () => {
    const root = makeRoot('concurrency');
    const store = openStore(root);

    const db = new DatabaseSync(store.databasePath);
    try {
      db.exec(
        "CREATE TRIGGER reject_concurrency BEFORE INSERT ON meta WHEN NEW.key = 'concurrency_limit' BEGIN SELECT RAISE(ABORT, 'synthetic setting failure'); END;",
      );
    } finally {
      db.close();
    }

    expect(store.concurrency().limit).toBe(1);
    expect(() => store.setConcurrencyLimit(3)).toThrow();
    expect(store.concurrency().limit).toBe(1);

    const verify = new DatabaseSync(store.databasePath);
    try {
      const persisted = Number(
        (
          verify
            .prepare("SELECT value FROM meta WHERE key = 'concurrency_limit'")
            .get() as { value: string }
        ).value,
      );
      expect(persisted).toBe(1);
    } finally {
      verify.close();
    }
  });

  it('失败后同一进程的后续调度仍按旧上限（不能只断言抛错）', () => {
    const root = makeRoot('concurrency-behavior');
    const store = openStore(root);
    const engine = new TaskEngine(store, { autoRun: false });

    // 形成两个排队任务
    engine.create('任务 A', null);
    engine.create('任务 B', null);
    expect(engine.list().concurrency.running).toBe(1);
    expect(engine.list().concurrency.queued).toBe(1);

    const db = new DatabaseSync(store.databasePath);
    try {
      db.exec(
        "CREATE TRIGGER reject_concurrency BEFORE INSERT ON meta WHEN NEW.key = 'concurrency_limit' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
      );
    } finally {
      db.close();
    }

    expect(() => engine.setConcurrency(3)).toThrow();
    expect(engine.list().concurrency.limit).toBe(1);

    // 关键：后续领取仍受旧上限约束，排队任务不会被多领
    engine.tick();
    expect(engine.list().concurrency.running).toBe(1);
    expect(engine.list().concurrency.queued).toBe(1);
    engine.dispose();
    stores = stores.filter((item) => item !== (engine as unknown));
  });

  it('成功时设置与状态事件一致提交，重开后读回相同值', () => {
    const root = makeRoot('concurrency-ok');
    const store = openStore(root);
    const engine = new TaskEngine(store, { autoRun: false });
    const task = engine.create('已有任务', null);

    engine.setConcurrency(3);
    expect(engine.list().concurrency.limit).toBe(3);
    // 运行中任务收到一条并发变化事件
    const events = store.get(task.id).events.filter((event) => event.type === 'concurrency_changed');
    expect(events.length).toBeGreaterThanOrEqual(1);
    engine.dispose();

    store.close();
    const reopened = openStore(root);
    expect(reopened.concurrency().limit).toBe(3);
  });

  it('降低上限失败时，运行中任务数与上限都不变', () => {
    const root = makeRoot('concurrency-lower');
    const store = openStore(root);
    const engine = new TaskEngine(store, { autoRun: false });
    engine.create('任务 A', null);
    engine.create('任务 B', null);
    engine.setConcurrency(2);
    expect(engine.list().concurrency.running).toBe(2);

    const db = new DatabaseSync(store.databasePath);
    try {
      // INSERT OR REPLACE 在 SQLite 里可能走 insert 也可能走 update 路径，
      // 因此两条路径都要拦，才能真正复现「降低上限时写库失败」。
      db.exec(
        "CREATE TRIGGER reject_concurrency_ins BEFORE INSERT ON meta WHEN NEW.key = 'concurrency_limit' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
      );
      db.exec(
        "CREATE TRIGGER reject_concurrency_upd BEFORE UPDATE ON meta WHEN NEW.key = 'concurrency_limit' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
      );
    } finally {
      db.close();
    }
    expect(() => engine.setConcurrency(1)).toThrow();
    expect(engine.list().concurrency.limit).toBe(2);
    expect(engine.list().concurrency.running).toBe(2);
    engine.dispose();
  });
});

// -------------------------------------------- 3. 不兼容 schema 检查先于任何 DDL

describe('R1-3 不兼容 schema 拒绝时不得改动既有库', () => {
  it('schema_version=999 时既不改表、也不改数据（原缺陷：新增 5 张表）', () => {
    const root = makeRoot('schema');
    fs.mkdirSync(root, { recursive: true });
    const dbPath = path.join(root, 'tasks.sqlite3');

    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT; INSERT INTO meta VALUES ('schema_version','999'); CREATE TABLE preserved_marker (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO preserved_marker VALUES (1,'retain');",
      );
    } finally {
      seed.close();
    }

    const before = tableNames(dbPath);
    expect(before).toEqual(['meta', 'preserved_marker']);

    const store = new TaskStore({ dataRoot: root });
    let failed = false;
    try {
      store.open();
    } catch (error) {
      failed = true;
      expect(error).toBeInstanceOf(TaskStoreError);
    }
    expect(failed).toBe(true);
    expect(store.isOpen).toBe(false);

    const after = tableNames(dbPath);
    expect(after).toEqual(before);

    const check = new DatabaseSync(dbPath);
    try {
      const version = (
        check.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
      ).value;
      const marker = (
        check.prepare('SELECT value FROM preserved_marker WHERE id=1').get() as { value: string }
      ).value;
      expect(version).toBe('999');
      expect(marker).toBe('retain');
    } finally {
      check.close();
    }
  });

  it('既有库缺少 schema_version 时拒绝，且不建表', () => {
    const root = makeRoot('schema-noversion');
    fs.mkdirSync(root, { recursive: true });
    const dbPath = path.join(root, 'tasks.sqlite3');

    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;");
    } finally {
      seed.close();
    }
    const before = tableNames(dbPath);

    const store = new TaskStore({ dataRoot: root });
    expect(() => store.open()).toThrow(TaskStoreError);
    expect(tableNames(dbPath)).toEqual(before);
  });

  it('文件里有其他表但无 meta 时拒绝，不改动它', () => {
    const root = makeRoot('schema-nometa');
    fs.mkdirSync(root, { recursive: true });
    const dbPath = path.join(root, 'tasks.sqlite3');

    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO unrelated VALUES (1,'keep');");
    } finally {
      seed.close();
    }
    const before = tableNames(dbPath);

    const store = new TaskStore({ dataRoot: root });
    expect(() => store.open()).toThrow(TaskStoreError);
    expect(tableNames(dbPath)).toEqual(before);
  });

  it('全新数据库正常初始化，schema_version 与表一并写入', () => {
    const root = makeRoot('schema-fresh');
    const store = openStore(root);
    const names = tableNames(store.databasePath);
    expect(names).toEqual(
      expect.arrayContaining([
        'meta',
        'tasks',
        'task_steps',
        'task_events',
        'task_checkpoints',
        'task_artifacts',
      ]),
    );
    expect(store.info().schemaVersion).toBe(SCHEMA_VERSION);

    const db = new DatabaseSync(store.databasePath);
    try {
      const version = (
        db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
      ).value;
      expect(Number(version)).toBe(SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it('同版本库重开不新建表，只保证索引存在', () => {
    const root = makeRoot('schema-v1');
    const first = openStore(root);
    const names = tableNames(first.databasePath);
    first.close();

    const second = openStore(root);
    expect(tableNames(second.databasePath)).toEqual(names);
    const indexes = new DatabaseSync(second.databasePath);
    try {
      const rows = (
        indexes
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name")
          .all() as { name: string }[]
      ).map((row) => row.name);
      // M2-B1 起 schema v2 额外带组织配置索引；这里断言任务相关索引必须存在，
      // 而不是把索引总数写死（避免每次加表都要改这条历史用例）。
      expect(rows).toEqual(
        expect.arrayContaining([
          'idx_artifacts_task',
          'idx_checkpoints_task',
          'idx_events_task',
          'idx_steps_task',
        ]),
      );
    } finally {
      indexes.close();
    }
  });
});

// ------------------------------------------------ 4. 多实例不得误恢复活跃任务

describe('R1-4 多实例打开同库不得误把活跃任务标为中断', () => {
  it('第一个实例仍存活时，第二个实例不恢复、不改状态（原缺陷：recovered=1）', () => {
    const root = makeRoot('multi-live');
    const first = openStore(root);
    const created = first.create({ goal: '活跃任务', projectName: null });
    first.claimNext();
    expect(first.get(created.id).status).toBe('running');
    expect(first.hasLease).toBe(true);

    const second = track(new TaskStore({ dataRoot: root, leaseTtlMs: 60_000 }));
    const info = second.open();

    expect(info.recoveredOnStartup).toBe(0);
    expect(second.hasLease).toBe(false);
    // 两个实例读到的都还是 running，没有被误标
    expect(first.get(created.id).status).toBe('running');
    expect(second.get(created.id).status).toBe('running');
    expect(second.get(created.id).events.some((event) => event.type === 'interrupted')).toBe(false);
  });

  it('持有者关闭后，第二个实例才按策略把遗留 running 转入 needs_review', () => {
    const root = makeRoot('multi-handover');
    const first = openStore(root);
    const created = first.create({ goal: '遗留任务', projectName: null });
    first.claimNext();
    expect(first.get(created.id).status).toBe('running');

    // 未关闭持有者时，第二个实例不恢复
    const second = track(new TaskStore({ dataRoot: root }));
    expect(second.open().recoveredOnStartup).toBe(0);
    expect(second.get(created.id).status).toBe('running');
    second.close();

    // 持有者关闭（相当于进程正常退出）后，第三个实例接管并恢复
    first.close();
    const third = track(new TaskStore({ dataRoot: root }));
    const info = third.open();
    expect(info.recoveredOnStartup).toBe(1);
    const recovered = third.get(created.id);
    expect(recovered.status).toBe('needs_review');
    expect(recovered.events.some((event) => event.type === 'interrupted')).toBe(true);
  });

  it('心跳过期且 pid 已不在时，视为无活跃持有者并接管恢复', () => {
    const root = makeRoot('multi-stale');
    const first = openStore(root);
    const created = first.create({ goal: '过期租约', projectName: null });
    first.claimNext();

    // 伪造一个已死进程 + 过期心跳的租约
    fs.writeFileSync(
      path.join(root, 'tasks.owner.json'),
      JSON.stringify(
        {
          ownerId: 'owner-dead-instance',
          pid: 999999,
          hostname: os.hostname(),
          heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );
    first.close();

    const next = track(new TaskStore({ dataRoot: root, leaseTtlMs: 1_000 }));
    const info = next.open();
    expect(info.recoveredOnStartup).toBe(1);
    expect(next.get(created.id).status).toBe('needs_review');
  });

  it('租约文件损坏时不阻塞启动，且仍会恢复真正遗留的任务', () => {
    const root = makeRoot('multi-corrupt');
    const first = openStore(root);
    const created = first.create({ goal: '损坏租约', projectName: null });
    first.claimNext();
    first.close();

    fs.writeFileSync(path.join(root, 'tasks.owner.json'), '{not-json', 'utf8');

    const next = track(new TaskStore({ dataRoot: root }));
    expect(next.open().recoveredOnStartup).toBe(1);
    expect(next.get(created.id).status).toBe('needs_review');
  });

  it('非持有者实例的功能不被禁用：仍可读取既有任务', () => {
    const root = makeRoot('multi-readonly');
    const first = openStore(root);
    const created = first.create({ goal: '读取验证', projectName: null });
    first.claimNext();

    const second = track(new TaskStore({ dataRoot: root }));
    second.open();
    const detail = second.get(created.id);
    expect(detail.goal).toBe('读取验证');
    expect(detail.steps.length).toBeGreaterThan(0);
  });
});
