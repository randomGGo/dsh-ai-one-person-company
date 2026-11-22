import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { TaskSummary } from '../../../shared/task-types';
import { aggregateTaskActivityByProject, type ProjectTaskActivity } from '../lib/project-task-activity';

/**
 * M2-C2 本机模拟任务活动读取 hook。
 *
 * 合同边界（务必保持）：
 * - 复用 Owner 既有的 `window.aiwb.tasks.list()`，读取返回的完整 `TaskSummary[]`；
 *   **不新增 API、不加后端端点**，不读任务详情、不触发任何任务动作。
 * - 由页面**各调用一次**并共享给所有卡片/行；绝不由每张卡片各自轮询。
 * - 首次挂载立即读一次，之后约 5 秒刷新一次。
 * - **不重叠请求**：任一时刻至多一个在途请求；到点时有在途请求则跳过本次。
 * - 卸载时清 timer，并**丢弃迟到结果**（用递增 runId + mounted 标记双重判断）。
 * - 读状态三态区分：
 *   - `loading`：尚未成功读回（含首次）；
 *   - `error`：最近一次读取失败，必须显示错误，**不得**把 7 个 0 当作真实数据；
 *   - `ready`：成功读回；此时空列表才代表「该项目确实没有任务」。
 * - 后续成功会从 `error` 恢复为 `ready`。
 *
 * ## M2-C2-R1：动态 projectNames 即时重投影
 *
 * 原实现把聚合结果固化在发起请求那一刻的 `projectNames` 上（fetcher 内直接
 * `setByProject(aggregateTaskActivityByProject(namesRef.current, tasks))`），
 * 因此名称集合变化后，
 * 在下一次 `tasks.list()` 响应到达前，UI 会把 Map 里**缺项**当成「真实空项目」，
 * 例如项目刚回到索引时短暂显示「暂无记录」再跳到正确计数。
 *
 * 修复：hook 只保存**完整任务快照**（`tasks` state），`byProject` 一律由
 * `useMemo([tasks, projectNames])` 从最近一次成功读取的完整列表按**当前**项目名
 * 重新聚合。这样名称增删/恢复会在同一次渲染里立即反映，无需等待下一轮轮询，
 * 也无需任何额外 poll / timeout 掩蔽。
 * `null` 仍只表示「尚未成功读回」（loading/error），不代表空项目；
 * 失败时不清空快照但 `loadState=error`，消费者仍显示错误而不是旧数据或空列表。
 */

export const TASK_ACTIVITY_POLL_INTERVAL_MS = 5000;

export type TaskActivityLoadState = 'loading' | 'error' | 'ready';

export interface ProjectTaskActivityView {
  loadState: TaskActivityLoadState;
  error: string | null;
  /** 由最近一次成功读取的完整任务快照按当前 projectNames 投影；未成功读回时为 null */
  byProject: Map<string, ProjectTaskActivity> | null;
  /** 最近一次成功读回的时间，便于说明数据新鲜度；未成功过为 null */
  loadedAt: string | null;
}

export function useProjectTaskActivity(projectNames: readonly string[]): ProjectTaskActivityView {
  const [loadState, setLoadState] = useState<TaskActivityLoadState>('loading');
  const [error, setError] = useState<string | null>(null);
  /** 最近一次**成功**读取的完整任务快照；这是唯一的数据来源 */
  const [tasks, setTasks] = useState<readonly TaskSummary[] | null>(null);
  const [loadedAt, setLoadedAt] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  /** 递增的运行序号：卸载或新一轮请求后，旧结果一律丢弃 */
  const runIdRef = useRef(0);

  const run = useCallback(async () => {
    // 不重叠：已有在途请求则跳过本次轮询
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const runId = ++runIdRef.current;

    try {
      const value = await window.aiwb.tasks.list();
      // 迟到结果丢弃：卸载或更新的 run 已取代本次
      if (!mountedRef.current || runId !== runIdRef.current) return;

      if (!Array.isArray(value?.tasks)) {
        throw new Error('任务列表返回格式异常');
      }
      // 只保存快照；聚合交给下面的 useMemo 按当前项目名计算
      setTasks(value.tasks as TaskSummary[]);
      setLoadState('ready');
      setError(null);
      setLoadedAt(new Date().toISOString());
    } catch (reason) {
      if (!mountedRef.current || runId !== runIdRef.current) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      setLoadState('error');
      // 保留上一次成功的任务快照，但 loadState=error 让 UI 显示错误；
      // 首次失败时 tasks 仍为 null，byProject 也为 null，不会出现「全 0」。
    } finally {
      if (runId === runIdRef.current) inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // 首次挂载立即读一次
    void run();
    const timer = window.setInterval(() => void run(), TASK_ACTIVITY_POLL_INTERVAL_MS);
    return () => {
      mountedRef.current = false;
      // 让所有在途/迟到结果失效
      runIdRef.current += 1;
      inFlightRef.current = false;
      window.clearInterval(timer);
    };
  }, [run]);

  /**
   * R1 的核心：**每次渲染**都按当前 `projectNames` 重新投影已缓存的完整快照。
   *
   * 依赖包含 `projectNames` 本身 —— 项目名数组引用变化（增删/恢复）即触发重算，
   * 不依赖是否刚发起过请求。这消除了「缺项被当作空项目」的窗口。
   */
  const byProject = useMemo(() => {
    if (tasks === null) return null;
    return aggregateTaskActivityByProject(projectNames, tasks);
  }, [tasks, projectNames]);

  return { loadState, error, byProject, loadedAt };
}
