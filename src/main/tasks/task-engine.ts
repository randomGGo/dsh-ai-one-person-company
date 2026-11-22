import type {
  ConcurrencyState,
  TaskDetail,
  TaskSummary,
} from '../../shared/task-types';
import { TaskStore, TaskStoreError } from './task-store';

/**
 * M2-A 模拟任务引擎。
 *
 * 职责边界（本包合同）：
 * - 只驱动「模拟」任务：按固定节奏把预置步骤标记为完成，写检查点与事件；
 * - **不执行任何真实命令**：没有 child_process、没有 shell、没有模型/网络调用、没有文件写入；
 * - 不改变任何资料或工具权限；并发上限只决定同时运行几个模拟任务；
 * - 降低并发上限时停止领取新任务，但**不强杀**已在运行的任务。
 *
 * 进程退出/崩溃后由 TaskStore.open() 把 running 改成 needs_review，
 * 本引擎不做自动续跑。
 */

const STEP_INTERVAL_MS = 350;

type ChangeListener = () => void;

export interface TaskEngineOptions {
  /** 自动推进模拟步骤（生产为 true；测试可用 false 以确定性手动推进） */
  autoRun?: boolean;
  /** 模拟步骤间隔，仅测试用 */
  stepIntervalMs?: number;
}

export class TaskEngine {
  private readonly store: TaskStore;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly listeners = new Set<ChangeListener>();
  private readonly autoRun: boolean;
  private readonly stepIntervalMs: number;
  private ticking = false;
  private disposed = false;

  constructor(store: TaskStore, options: TaskEngineOptions = {}) {
    this.store = store;
    this.autoRun = options.autoRun !== false;
    this.stepIntervalMs = options.stepIntervalMs ?? STEP_INTERVAL_MS;
  }

  onChange(listener: ChangeListener): void {
    this.listeners.add(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // 单个订阅者异常不应中断任务推进
      }
    }
  }

  /** 引擎启动：打开存储（含启动恢复）后尝试领取任务 */
  start(): void {
    if (this.disposed) return;
    this.tick();
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    this.listeners.clear();
  }

  /** 调度一拍：在并发上限内领取排队任务，无任务时什么都不做 */
  tick(): void {
    if (this.ticking || this.disposed) return;
    this.ticking = true;
    try {
      // 每次调度都刷新持有者心跳：多实例打开时，活跃实例靠这个租约
      // 阻止另一个实例把正在跑的任务误判为「进程中断」。
      this.store.heartbeat();
      // 上限内可领取多个：循环直到没有槽位或没有排队任务
      for (let i = 0; i < 8; i += 1) {
        const claimed = this.store.claimNext();
        if (!claimed) break;
        this.runTask(claimed.id);
        this.notify();
      }
    } catch (error) {
      if (!(error instanceof TaskStoreError)) throw error;
    } finally {
      this.ticking = false;
    }
  }

  private runTask(taskId: string): void {
    if (!this.autoRun) return;
    if (this.timers.has(taskId)) return;
    const timer = setInterval(() => {
      if (this.disposed) return;
      try {
        // 推进也刷新心跳，避免长任务期间租约过期被别的实例接管
        this.store.heartbeat();
        const task = this.store.get(taskId);
        if (task.status !== 'running') {
          this.stopTimer(taskId);
          this.tick();
          this.notify();
          return;
        }
        const updated = this.store.advance(taskId);
        if (updated.status === 'completed') {
          this.stopTimer(taskId);
          // 完成一个再领取下一个
          this.tick();
        }
        this.notify();
      } catch (error) {
        this.stopTimer(taskId);
        if (error instanceof TaskStoreError) {
          // 数据库写入失败等：保留可观察的错误状态，不伪装成功
          this.notify();
          return;
        }
        throw error;
      }
    }, this.stepIntervalMs);
    this.timers.set(taskId, timer);
  }

  private stopTimer(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(taskId);
    }
  }

  // ------------------------------------------------------------ 用户操作

  list(): { tasks: TaskSummary[]; concurrency: ConcurrencyState } {
    return { tasks: this.store.list(), concurrency: this.store.concurrency() };
  }

  detail(id: string): TaskDetail {
    return this.store.get(id);
  }

  create(goal: string, projectName: string | null): TaskDetail {
    const task = this.store.create({ goal, projectName });
    this.notify();
    this.tick();
    // 并发有空位时创建后即被领取，返回的应是调度后的真实状态
    return this.store.get(task.id);
  }

  pause(id: string, reason?: string): TaskDetail {
    const updated = this.store.transition(id, 'pause', reason);
    this.stopTimer(id);
    this.notify();
    this.tick();
    return updated;
  }

  /** 手动继续：只把任务重新排队，由调度器按并发上限决定何时真正跑 */
  resume(id: string, reason?: string): TaskDetail {
    this.store.transition(id, 'resume', reason);
    this.notify();
    this.tick();
    // tick 可能已把任务领取为 running：返回调度后的真实状态而不是过渡态快照
    return this.store.get(id);
  }

  cancel(id: string, reason?: string): TaskDetail {
    this.store.transition(id, 'cancel', reason);
    this.stopTimer(id);
    this.notify();
    this.tick();
    return this.store.get(id);
  }

  /** 失败任务重试：重新排队，保留原有步骤与事件 */
  retry(id: string, reason?: string): TaskDetail {
    this.store.transition(id, 'retry', reason);
    this.notify();
    this.tick();
    return this.store.get(id);
  }

  /**
   * 显式模拟失败。仅用于验证失败与恢复路径：
   * 由用户主动触发，界面与事件都标注「模拟失败」，不伪装成真实执行错误。
   *
   * 2026-10-26 R2 修正：**先持久化成功，再停 timer**。
   * 旧顺序是先 stopTimer 再 store.failSimulated；事件写入被拒时事务回滚、
   * 任务仍是 running，但 timer 已经没了，任务从此不再推进且 UI 显示失败。
   */
  simulateFailure(id: string, reason: string): TaskDetail {
    const task = this.store.get(id);
    if (task.status !== 'running' && task.status !== 'queued') {
      throw new TaskStoreError(
        'invalid-transition',
        `只有排队或运行中的任务可以标记模拟失败（当前 ${task.status}）`,
      );
    }
    // 先写库：失败会抛错，此时 timer 与原状态都保持不变，任务继续推进
    const updated = this.store.failSimulated(id, reason);
    // 持久化成功后才停计时
    this.stopTimer(id);
    this.notify();
    this.tick();
    return updated;
  }

  addArtifact(id: string, label: string, content: string): TaskDetail {
    const task = this.store.get(id);
    this.store.addArtifact(task.id, {
      kind: 'simulated-note',
      label,
      contentRef: content,
    });
    this.notify();
    return this.store.get(id);
  }

  setConcurrency(limit: number): ConcurrencyState {
    const state = this.store.setConcurrencyLimit(limit);
    // 提高上限后立即尝试领取；降低上限时 tick 会因槽位不足而不领取
    this.tick();
    this.notify();
    return state;
  }

  /** 存储信息（数据库实际路径、schema、启动恢复计数） */
  storeInfo() {
    return this.store.info();
  }
}
