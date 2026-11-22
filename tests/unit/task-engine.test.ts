import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TaskEngine } from '../../src/main/tasks/task-engine';
import { TaskStore, TaskStoreError } from '../../src/main/tasks/task-store';

/**
 * M2-A 模拟任务引擎测试。
 *
 * 引擎用 autoRun=false 的确定性模式驱动，手动调用 tick/advance 验证队列与并发行为，
 * 避免依赖真实定时器节拍；真实节拍行为另在 Electron 合成验证里覆盖。
 */

let dataRoot: string;
let store: TaskStore | null = null;
let engine: TaskEngine | null = null;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-m2a-engine-'));
  store = new TaskStore({ dataRoot });
  store.open();
  engine = new TaskEngine(store, { autoRun: false });
});

afterEach(() => {
  engine?.dispose();
  engine = null;
  if (store?.isOpen) store.close();
  store = null;
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('排队与并发领取', () => {
  it('默认并发 1：创建两个任务只有一个进入运行', () => {
    const a = engine!.create('任务 A', null);
    const b = engine!.create('任务 B', null);

    const list = engine!.list();
    expect(list.concurrency.limit).toBe(1);
    expect(list.concurrency.running).toBe(1);
    expect(list.concurrency.queued).toBe(1);
    expect(engine!.detail(a.id).status).toBe('running');
    expect(engine!.detail(b.id).status).toBe('queued');
  });

  it('提高并发后排队任务被领取；达到上限后不再领取', () => {
    engine!.create('任务 A', null);
    engine!.create('任务 B', null);
    engine!.create('任务 C', null);

    expect(engine!.list().concurrency.running).toBe(1);

    engine!.setConcurrency(2);
    expect(engine!.list().concurrency.running).toBe(2);
    expect(engine!.list().concurrency.queued).toBe(1);

    engine!.setConcurrency(3);
    expect(engine!.list().concurrency.running).toBe(3);
    expect(engine!.list().concurrency.queued).toBe(0);
  });

  it('降低并发不终止已运行任务，只是不再领取新任务', () => {
    engine!.create('任务 A', null);
    engine!.create('任务 B', null);
    engine!.setConcurrency(2);
    expect(engine!.list().concurrency.running).toBe(2);

    engine!.setConcurrency(1);
    const state = engine!.list().concurrency;
    expect(state.running).toBe(2); // 没有被强杀
    expect(state.limit).toBe(1);

    // 新增任务不会领取（running 2 >= limit 1）
    engine!.create('任务 C', null);
    expect(engine!.list().concurrency.running).toBe(2);
    expect(engine!.list().concurrency.queued).toBe(1);
  });
});

describe('步骤推进与检查点', () => {
  it('每推进一步写一个检查点，全部完成后状态为 completed', () => {
    const task = engine!.create('推进测试', null);
    let current = engine!.detail(task.id);
    expect(current.status).toBe('running');
    expect(current.stepsDone).toBe(0);

    const counts: number[] = [];
    for (let i = 0; i < current.stepCount; i += 1) {
      current = store!.advance(task.id);
      counts.push(current.checkpointCount);
    }
    // 前 3 步各一个步骤检查点；第 4 步（最后一步）在同一次事务里
    // 同时写步骤检查点和最终检查点，因此直接到 5
    expect(counts).toEqual([1, 2, 3, 5]);
    expect(current.status).toBe('completed');
    expect(current.stepsDone).toBe(current.stepCount);
    // 每完成一步至少一个检查点，加上最终检查点
    expect(current.checkpointCount).toBeGreaterThanOrEqual(current.stepCount);

    const types = current.events.map((event) => event.type);
    expect(types).toEqual(
      expect.arrayContaining(['created', 'queued', 'started', 'step_started', 'step_finished', 'completed']),
    );
  });

  it('暂停中的任务不能被推进（状态机拒绝）', () => {
    const task = engine!.create('暂停后推进', null);
    engine!.pause(task.id, '检查点前暂停');
    expect(engine!.detail(task.id).status).toBe('paused');
    expect(() => store!.advance(task.id)).toThrow(TaskStoreError);
  });

  it('暂停保留已有检查点，手动继续后从剩余步骤继续', () => {
    const task = engine!.create('暂停续作', null);
    store!.advance(task.id);
    store!.advance(task.id);
    const paused = engine!.pause(task.id);
    expect(paused.stepsDone).toBe(2);
    expect(paused.checkpointCount).toBe(2);
    expect(paused.resumeFromStep).toBe(2);

    const resumed = engine!.resume(task.id);
    expect(resumed.status).toBe('running'); // 有槽位，立即被领取
    const progressed = store!.advance(task.id);
    expect(progressed.stepsDone).toBe(3);
  });
});

describe('失败与恢复', () => {
  it('模拟失败后可重试，重试走队列而不是直接运行', () => {
    const task = engine!.create('失败重试', null);
    const failed = engine!.simulateFailure(task.id, '模拟失败：写入冲突');
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toContain('模拟失败');

    const retried = engine!.retry(task.id);
    // 已有槽位，重试后会被领取
    expect(['queued', 'running']).toContain(retried.status);
  });

  it('未运行的任务不能标记模拟失败', () => {
    const task = engine!.create('排队中', null);
    engine!.cancel(task.id);
    expect(() => engine!.simulateFailure(task.id, '不该发生')).toThrow(TaskStoreError);
  });

  it('needs_review（进程中断）的任务可手动继续并重新排队', () => {
    const task = engine!.create('中断后继续', null);
    store!.advance(task.id);
    // 模拟进程中断后的状态：交由 store 的启动恢复逻辑处理
    store!.close();
    const reopened = new TaskStore({ dataRoot });
    store = reopened;
    const info = reopened.open();
    expect(info.recoveredOnStartup).toBe(1);
    engine?.dispose();
    engine = new TaskEngine(reopened, { autoRun: false });

    const recovered = engine.detail(task.id);
    expect(recovered.status).toBe('needs_review');
    expect(recovered.events.some((event) => event.type === 'interrupted')).toBe(true);

    const resumed = engine.resume(task.id);
    expect(['queued', 'running']).toContain(resumed.status);
  });
});

describe('成果引用', () => {
  it('成果标注为模拟，内容不被解释为文件路径', () => {
    const task = engine!.create('成果', null);
    const detail = engine!.addArtifact(task.id, '模拟结果', '模拟文本结果：4 个步骤已完成');
    expect(detail.artifacts).toHaveLength(1);
    expect(detail.artifacts[0].kind).toBe('simulated-note');
    expect(detail.artifacts[0].contentRef).toContain('模拟文本结果');
    expect(detail.events.some((event) => event.type === 'artifact')).toBe(true);
  });
});

describe('写入失败下的引擎行为', () => {
  it('引擎不把写失败伪装成成功', () => {
    const failingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-m2a-fail-'));
    try {
      const seed = new TaskStore({ dataRoot: failingRoot });
      seed.open();
      seed.create({ goal: '种子任务' });
      seed.close();

      const failing = new TaskStore({ dataRoot: failingRoot, simulateWriteFailure: true });
      failing.open();
      const failingEngine = new TaskEngine(failing, { autoRun: false });
      // 创建必须抛错，且任务数不变
      expect(() => failingEngine.create('不应创建', null)).toThrow(TaskStoreError);
      expect(failingEngine.list().tasks).toHaveLength(1);
      failingEngine.dispose();
      failing.close();
    } finally {
      fs.rmSync(failingRoot, { recursive: true, force: true });
    }
  });
});
