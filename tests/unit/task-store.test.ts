import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  canTransition,
  SCHEMA_VERSION,
  TaskStore,
  TaskStoreError,
} from '../../src/main/tasks/task-store';
import { TASK_LIMITS } from '../../src/shared/task-types';

/**
 * M2-A 任务存储单元测试。
 *
 * 每个用例使用独立临时数据根（os.tmpdir()），绝不触碰用户实际数据库
 * （%APPDATA%\ai-workbench\tasks.sqlite3）。
 */

let dataRoot: string;
let store: TaskStore | null = null;

function makeRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `aiwb-m2a-${tag}-`));
}

beforeEach(() => {
  dataRoot = makeRoot('store');
});

afterEach(() => {
  if (store?.isOpen) store.close();
  store = null;
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('数据根隔离', () => {
  it('数据库落在给定数据根，且与档案 / 源码目录分开', () => {
    store = new TaskStore({ dataRoot });
    const info = store.open();
    expect(info.databasePath).toBe(path.join(path.resolve(dataRoot), 'tasks.sqlite3'));
    expect(info.databasePath.startsWith(path.resolve(dataRoot))).toBe(true);
    expect(fs.existsSync(info.databasePath)).toBe(true);
    expect(info.schemaVersion).toBe(SCHEMA_VERSION);
    expect(info.journalMode.toLowerCase()).toBe('wal');
  });

  it('拒绝把数据根放在档案 / 缓存 / 源码目录里', () => {
    for (const bad of [
      path.join(os.tmpdir(), '99-杂项归档', 'db'),
      path.join(os.tmpdir(), '.obsidian', 'db'),
      path.join(os.tmpdir(), 'node_modules', 'db'),
    ]) {
      expect(() => new TaskStore({ dataRoot: bad })).toThrow(TaskStoreError);
    }
  });
});

describe('创建与持久化', () => {
  it('创建任务后状态为 queued，步骤与事件齐全，且标注模拟', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const task = store.create({ goal: '检查模拟任务持久化', projectName: 'AI工作台' });

    expect(task.status).toBe('queued');
    expect(task.mode).toBe('simulated');
    expect(task.simulated).toBe(true);
    expect(task.projectName).toBe('AI工作台');
    expect(task.projectRelDir).toBe('02-项目档案/AI工作台');
    expect(task.steps.length).toBe(4);
    expect(task.steps.every((step) => step.simulated === true)).toBe(true);
    expect(task.events.map((event) => event.type)).toEqual(['created', 'queued']);
    expect(task.events[0].actor).toBe('user');
  });

  it('关闭并重新打开同一数据库后，任务 / 事件顺序 / 步骤都还在', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const created = store.create({ goal: '跨关闭持久化' });
    const claimed = store.claimNext();
    expect(claimed?.status).toBe('running');
    const advanced = store.advance(created.id);
    expect(advanced.stepsDone).toBe(1);
    const checkpointCount = advanced.checkpointCount;
    expect(checkpointCount).toBeGreaterThanOrEqual(1);
    const eventSeqs = advanced.events.map((event) => event.seq);

    store.close();

    // 新实例 = 新进程视角
    const reopened = new TaskStore({ dataRoot });
    store = reopened;
    const info = reopened.open();
    // 上次关闭时任务处于 running，重开必须转为 needs_review
    expect(info.recoveredOnStartup).toBe(1);

    const detail = reopened.get(created.id);
    expect(detail.steps.length).toBe(4);
    expect(detail.stepsDone).toBe(1);
    expect(detail.checkpointCount).toBe(checkpointCount);
    expect(detail.events.map((event) => event.seq)).toEqual(
      expect.arrayContaining(eventSeqs),
    );
    // 事件序号必须严格递增、无重复
    const seqs = detail.events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // 恢复事件已写入
    expect(detail.events.some((event) => event.type === 'interrupted')).toBe(true);
    expect(detail.status).toBe('needs_review');
  });

  it('成果引用可持久保存，且只是内联文本而非文件路径', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const task = store.create({ goal: '成果引用' });
    const artifact = store.addArtifact(task.id, {
      kind: 'simulated-note',
      label: '模拟摘要',
      contentRef: '这是模拟成果，不是文件',
    });
    expect(artifact.contentRef).toBe('这是模拟成果，不是文件');
    expect(path.isAbsolute(artifact.contentRef)).toBe(false);

    store.close();
    const reopened = new TaskStore({ dataRoot });
    store = reopened;
    reopened.open();
    const detail = reopened.get(task.id);
    expect(detail.artifacts).toHaveLength(1);
    expect(detail.artifacts[0].label).toBe('模拟摘要');
    expect(detail.artifacts[0].contentRef).toBe('这是模拟成果，不是文件');
  });
});

describe('状态机', () => {
  it('允许的迁移表符合预期，非法迁移一律拒绝', () => {
    expect(canTransition('queued', 'running')).toBe(true);
    expect(canTransition('running', 'paused')).toBe(true);
    expect(canTransition('paused', 'queued')).toBe(true);
    expect(canTransition('completed', 'running')).toBe(false);
    expect(canTransition('cancelled', 'queued')).toBe(false);

    store = new TaskStore({ dataRoot });
    store.open();
    const task = store.create({ goal: '非法迁移' });
    // queued 不能直接暂停
    expect(() => store!.transition(task.id, 'pause')).toThrow(TaskStoreError);
    // queued 不能重试（只有 failed 才能重试）
    expect(() => store!.transition(task.id, 'retry')).toThrow(TaskStoreError);
  });

  it('暂停后关闭重开不会自动复活，仍为 paused', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const task = store.create({ goal: '暂停后重启' });
    store.claimNext();
    const paused = store.transition(task.id, 'pause', '用户暂停检查');
    expect(paused.status).toBe('paused');
    expect(paused.pauseReason).toBe('用户暂停检查');

    store.close();
    const reopened = new TaskStore({ dataRoot });
    store = reopened;
    const info = reopened.open();
    expect(info.recoveredOnStartup).toBe(0); // paused 不算中断
    expect(reopened.get(task.id).status).toBe('paused');
  });

  it('取消后关闭重开不会自动复活，仍为 cancelled', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const task = store.create({ goal: '取消后重启' });
    store.claimNext();
    store.transition(task.id, 'cancel', '不需要了');
    store.close();

    const reopened = new TaskStore({ dataRoot });
    store = reopened;
    reopened.open();
    expect(reopened.get(task.id).status).toBe('cancelled');
  });

  it('暂停后手动继续会重新排队，而不是直接运行', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const task = store.create({ goal: '手动继续' });
    store.claimNext();
    store.transition(task.id, 'pause');
    const resumed = store.transition(task.id, 'resume');
    expect(resumed.status).toBe('queued');
    expect(resumed.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['paused', 'resumed']),
    );
  });

  it('模拟失败后保留原因，且只有失败任务能重试', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const task = store.create({ goal: '模拟失败' });
    store.claimNext();
    const failed = store.failSimulated(task.id, '模拟写入冲突');
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toBe('模拟写入冲突');
    expect(failed.events.some((event) => event.type === 'failed')).toBe(true);

    const retried = store.transition(task.id, 'retry', '重新排队');
    expect(retried.status).toBe('queued');
  });
});

describe('并发上限', () => {
  it('默认上限为 1，且持久化到 meta', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    const state = store.concurrency();
    expect(state.limit).toBe(TASK_LIMITS.defaultConcurrency);
    expect(state.minLimit).toBe(1);
    expect(state.maxLimit).toBeGreaterThanOrEqual(2);

    store.close();
    const reopened = new TaskStore({ dataRoot });
    store = reopened;
    reopened.open();
    expect(reopened.concurrency().limit).toBe(1);
  });

  it('达到上限时不领取新任务；提高上限后可领取', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    store.create({ goal: '任务 A' });
    store.create({ goal: '任务 B' });

    const first = store.claimNext();
    expect(first).not.toBeNull();
    // 上限 1，已经有 1 个 running，不能再领取
    expect(store.claimNext()).toBeNull();

    const state = store.setConcurrencyLimit(2);
    expect(state.limit).toBe(2);
    const second = store.claimNext();
    expect(second).not.toBeNull();
    expect(second?.id).not.toBe(first?.id);
    expect(store.concurrency().running).toBe(2);
  });

  it('降低上限不终止已在运行的任务', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    store.create({ goal: '任务 A' });
    store.setConcurrencyLimit(2);
    store.create({ goal: '任务 B' });
    store.claimNext();
    store.claimNext();
    expect(store.concurrency().running).toBe(2);

    store.setConcurrencyLimit(1);
    // 仍在运行的两个任务不被杀掉
    expect(store.concurrency().running).toBe(2);
    // 事件里记录了并发变化
    const tasks = store.list();
    const changed = tasks.filter((task) =>
      store!.get(task.id).events.some((event) => event.type === 'concurrency_changed'),
    );
    expect(changed.length).toBe(2);
  });

  it('并发上限不改变任何资料或工具权限（只影响领取数量）', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    store.setConcurrencyLimit(4);
    const state = store.concurrency();
    expect(state.note).toContain('不改变任何资料或工具权限');
  });

  it('拒绝超出范围或非整数的上限', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    expect(() => store!.setConcurrencyLimit(0)).toThrow(TaskStoreError);
    expect(() => store!.setConcurrencyLimit(TASK_LIMITS.maxConcurrency + 1)).toThrow(TaskStoreError);
    expect(() => store!.setConcurrencyLimit(1.5)).toThrow(TaskStoreError);
  });
});

describe('写入失败注入', () => {
  it('注入写失败后，创建任务抛错且不留下任务记录', () => {
    const normal = new TaskStore({ dataRoot });
    normal.open();
    normal.create({ goal: '已有任务' });
    normal.close();

    const failing = new TaskStore({ dataRoot, simulateWriteFailure: true });
    store = failing;
    failing.open();
    // 读仍可用（能看到既有数据）
    expect(failing.list().length).toBe(1);
    // 写必须失败
    expect(() => failing.create({ goal: '不应保存' })).toThrow(TaskStoreError);
    // 数据库里没有新任务
    expect(failing.list().length).toBe(1);
  });

  it('写失败时不会误标为已完成或排入运行', () => {
    const failing = new TaskStore({ dataRoot, simulateWriteFailure: true });
    store = failing;
    failing.open();
    expect(() => failing.create({ goal: '失败任务' })).toThrow(TaskStoreError);
    expect(failing.list()).toHaveLength(0);
    expect(failing.concurrency().running).toBe(0);
    expect(failing.concurrency().queued).toBe(0);
  });
});

describe('输入校验', () => {
  it('拒绝空目标、超长目标', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    expect(() => store!.create({ goal: '   ' })).toThrow(TaskStoreError);
    expect(() => store!.create({ goal: 'x'.repeat(TASK_LIMITS.maxGoalLength + 1) })).toThrow(
      TaskStoreError,
    );
  });

  it('不存在的任务返回 not-found', () => {
    store = new TaskStore({ dataRoot });
    store.open();
    try {
      store.get('task-does-not-exist');
      throw new Error('expected throw');
    } catch (error) {
      expect((error as TaskStoreError).code).toBe('not-found');
    }
  });
});
