/**
 * M2-A 任务基础层的数据合同。
 *
 * 只描述「本机任务持久化与恢复核对」所需的最小结构：
 * 任务目标、项目归属、状态、步骤、事件、检查点、成果引用。
 *
 * M2-A 范围内只有 `simulated` 一种任务模式：不执行真实命令、不产生外部副作用。
 * Agent / 岗位 / 权限强制执行 / 模型接入 / 档案回写均属 M2-B、M3，不在本文件范围。
 */

/** 任务状态。M2-A 只实现这一子集，其余（待分派 / 等待输入 / 待审 / 待归档）属后续阶段。 */
export type TaskStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'needs_review'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * 任务模式。M2-A 只接受 `simulated`：
 * 一切步骤都是标注为模拟的本地记录，不运行真实项目命令、不调用模型、不写档案。
 */
export type TaskMode = 'simulated';

export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export type TaskEventType =
  | 'created'
  | 'queued'
  | 'started'
  | 'step_started'
  | 'step_finished'
  | 'checkpoint'
  | 'artifact'
  | 'paused'
  | 'resumed'
  | 'cancelled'
  | 'failed'
  | 'completed'
  | 'needs_review'
  | 'interrupted'
  | 'concurrency_changed';

export interface TaskStep {
  id: string;
  seq: number;
  name: string;
  status: StepStatus;
  simulated: true;
  startedAt: string | null;
  finishedAt: string | null;
  note: string | null;
}

export interface TaskEvent {
  seq: number;
  at: string;
  type: TaskEventType;
  actor: 'user' | 'simulator' | 'system';
  detail: Record<string, unknown>;
}

export interface TaskCheckpoint {
  id: string;
  at: string;
  stepSeq: number | null;
  /** 恢复所需的快照：只含任务自身的进度信息，不含任何文件路径或外部句柄 */
  state: Record<string, unknown>;
  resumable: boolean;
}

export interface TaskArtifact {
  id: string;
  kind: string;
  label: string;
  /** 成果引用内容：内联文本，不是文件路径，避免任务层获得文件系统能力 */
  contentRef: string;
  createdAt: string;
}

export interface TaskSummary {
  id: string;
  goal: string;
  projectName: string | null;
  projectRelDir: string | null;
  status: TaskStatus;
  mode: TaskMode;
  simulated: true;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  stepCount: number;
  stepsDone: number;
  checkpointCount: number;
  artifactCount: number;
  lastEventAt: string | null;
  failureReason: string | null;
  pauseReason: string | null;
  /** 恢复点：最近一个可恢复检查点的步骤序号 */
  resumeFromStep: number | null;
}

export interface TaskDetail extends TaskSummary {
  steps: TaskStep[];
  events: TaskEvent[];
  checkpoints: TaskCheckpoint[];
  artifacts: TaskArtifact[];
}

export interface TaskStoreInfo {
  /** 数据库实际解析路径（绝对路径） */
  databasePath: string;
  dataRoot: string;
  schemaVersion: number;
  sizeBytes: number;
  journalMode: string;
  openedAt: string;
  /** 启动恢复结果：被标记为需核对的运行中任务 */
  recoveredOnStartup: number;
  /** 若本实例做过 v1→v2 迁移，这里给出迁移前的备份路径（否则为 null） */
  migrationBackupPath?: string | null;
}

export interface ConcurrencyState {
  /** 允许同时运行的模拟任务上限 */
  limit: number;
  /** 当前占用槽位的运行中任务数 */
  running: number;
  /** 排队中任务数 */
  queued: number;
  minLimit: number;
  maxLimit: number;
  note: string;
}

export interface TaskListResult {
  tasks: TaskSummary[];
  concurrency: ConcurrencyState;
  store: TaskStoreInfo;
}

export interface CreateTaskInput {
  goal: string;
  projectName?: string | null;
}

export type TaskActionKind = 'pause' | 'resume' | 'cancel' | 'retry';

export const TASK_LIMITS = {
  maxGoalLength: 500,
  maxProjectNameLength: 120,
  minConcurrency: 1,
  /** M2-A 实现选择的上界；产品最大值仍待细化（D048），这里取保守值 */
  maxConcurrency: 4,
  defaultConcurrency: 1,
  maxStepNameLength: 120,
  maxArtifactLabelLength: 200,
  maxArtifactContentLength: 4000,
} as const;
