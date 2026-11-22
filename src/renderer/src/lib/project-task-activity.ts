import type { TaskStatus, TaskSummary } from '../../../shared/task-types';

/**
 * M2-C2 本机模拟任务活动聚合（纯函数，无 IO）。
 *
 * 合同边界：
 * - 只按**正式项目名**精确匹配 `task.projectName === project.name`；
 *   `null` / 空字符串归属的任务**不分配**给任何项目；不按 `goal`、`displayTitle`、
 *   名前缀或近似名匹配 —— C1 自定义显示标题只影响界面显示，不改变归属。
 * - 七种状态全部显式计数；未出现过的状态计为 0（这是**成功读取后的真实 0**，
 *   与「尚未读取」的 loading/error 状态在 UI 层严格区分）。
 * - 最近任务变更取该项目任务中**最大的有效 `updatedAt`**。它只代表任务记录更新时间，
 *   不是 Agent 心跳、也不是业务进度。
 *
 * 本模块不推断 Agent 活跃、进度、停滞或优先级（D046 本地启发式不在范围）。
 */

/** 七状态展示顺序与中文标签（顺序即 UI 顺序，取自任务状态机的既有全集） */
export const TASK_ACTIVITY_STATUSES: { status: TaskStatus; label: string }[] = [
  { status: 'queued', label: '排队中' },
  { status: 'running', label: '运行中' },
  { status: 'paused', label: '已暂停' },
  { status: 'needs_review', label: '需核对' },
  { status: 'completed', label: '已完成' },
  { status: 'failed', label: '失败' },
  { status: 'cancelled', label: '已取消' },
];

export type TaskActivityCounts = Record<TaskStatus, number>;

export interface ProjectTaskActivity {
  /** 该项目各状态任务数（七状态齐全） */
  counts: TaskActivityCounts;
  /** 该项目任务总数 */
  total: number;
  /** 该项目任务中最大的有效 updatedAt；无有效值时 null */
  latestUpdatedAt: string | null;
}

function emptyCounts(): TaskActivityCounts {
  return {
    queued: 0,
    running: 0,
    paused: 0,
    needs_review: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
}

/**
 * 解析 `updatedAt` 为可比较的毫秒时间戳。
 *
 * 只接受能解析成有效 `Date` 的字符串；其余（null / 空串 / 畸形）一律视为无效，
 * 不参与「最近变更」的比较，也不会被当作 1970 年。
 */
function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 聚合单个项目的任务活动。
 *
 * @param projectName 正式项目名（来自档案索引的 `ProjectSummary.name`）
 * @param tasks 完整任务摘要列表（`tasks.list()` 的 `tasks`）
 */
export function aggregateProjectTaskActivity(
  projectName: string,
  tasks: readonly TaskSummary[],
): ProjectTaskActivity {
  const counts = emptyCounts();
  let total = 0;
  let latestMs: number | null = null;
  let latestIso: string | null = null;

  // 归属为空的项目名不参与任何匹配：空请求名直接返回零态，避免误把 null 归属算进来
  if (typeof projectName !== 'string' || projectName.length === 0) {
    return { counts, total: 0, latestUpdatedAt: null };
  }

  for (const task of tasks) {
    // 精确匹配正式项目名；null / 空归属不分配
    if (!task || task.projectName !== projectName) continue;

    const status = task.status;
    if (status in counts) counts[status] += 1;
    total += 1;

    const ms = parseTimestamp(task.updatedAt);
    if (ms !== null && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
      latestIso = task.updatedAt;
    }
  }

  return { counts, total, latestUpdatedAt: latestIso };
}

/**
 * 批量聚合：把完整任务列表按正式项目名分配，得到 `项目名 → 活动` 映射。
 *
 * 只出现在 `tasks` 里、但不在 `projectNames` 中的归属（例如项目已移出档案索引）
 * 不会出现在结果里 —— 本页只展示档案索引里存在的项目。
 */
export function aggregateTaskActivityByProject(
  projectNames: readonly string[],
  tasks: readonly TaskSummary[],
): Map<string, ProjectTaskActivity> {
  const result = new Map<string, ProjectTaskActivity>();
  for (const name of projectNames) {
    result.set(name, aggregateProjectTaskActivity(name, tasks));
  }
  return result;
}
