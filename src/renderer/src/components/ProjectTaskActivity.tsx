import { formatDateTime } from '../lib/format';
import { TASK_ACTIVITY_STATUSES } from '../lib/project-task-activity';
import type { ProjectTaskActivity as ProjectTaskActivityData } from '../lib/project-task-activity';
import type { TaskActivityLoadState } from '../hooks/useProjectTaskActivity';

/**
 * M2-C2 本机模拟任务活动块。
 *
 * 只展示**本机模拟任务库**里的状态计数与最近任务记录更新时间；
 * 与档案侧「资料刷新」、正式状态摘录、来源路径在视觉上分开，且不使用「活跃/推进/停滞」
 * 这类业务判断文案（D012 的一部分，不含 D046 本地启发式）。
 *
 * 三态：loading 显示正在读取；error 显示具体错误（**不显示 7 个 0**）；
 * ready 才显示计数，真实空列表显示明确空态。
 *
 * 标记约束：列表行本身是 `<button>`，`button` 只允许 phrasing content，
 * 因此这里**全部使用 `span`**（不用 div/ul/li），保证在按钮内也是合法 DOM。
 */
export function ProjectTaskActivity({
  activity,
  loadState,
  error,
  variant = 'card',
}: {
  activity: ProjectTaskActivityData | null;
  loadState: TaskActivityLoadState;
  error: string | null;
  variant?: 'card' | 'row' | 'detail';
}) {
  const note = variant === 'row' ? '本机模拟任务' : '本机模拟任务 · 只记录，不执行';

  if (loadState === 'loading') {
    return (
      <span className={`task-activity task-activity-${variant}`}>
        <span className="task-activity-label">{note}</span>
        <span className="task-activity-loading">正在读取本机任务库…</span>
      </span>
    );
  }

  if (loadState === 'error') {
    return (
      <span className={`task-activity task-activity-${variant}`}>
        <span className="task-activity-label">{note}</span>
        <span className="task-activity-error">读取本机任务库失败：{error ?? '未知错误'}</span>
      </span>
    );
  }

  // ready：只有成功读回后才可能走到这里；total===0 是**真实的零任务**
  if (!activity || activity.total === 0) {
    return (
      <span className={`task-activity task-activity-${variant}`}>
        <span className="task-activity-label">{note}</span>
        <span className="task-activity-empty">该项目暂无本机模拟任务记录</span>
      </span>
    );
  }

  return (
    <span className={`task-activity task-activity-${variant}`}>
      <span className="task-activity-label">{note}</span>
      <span className="task-activity-counts" role="list" aria-label="本机模拟任务状态计数">
        {TASK_ACTIVITY_STATUSES.map(({ status, label }) => {
          const count = activity.counts[status];
          return (
            <span
              key={status}
              role="listitem"
              className={`task-activity-count ${count > 0 ? 'task-activity-count-on' : ''}`}
              title={`${label}：${count}`}
            >
              <span className="task-activity-count-label">{label}</span>
              <span className="task-activity-count-value">{count}</span>
            </span>
          );
        })}
      </span>
      <span className="task-activity-updated">
        最近任务变更 {activity.latestUpdatedAt ? formatDateTime(activity.latestUpdatedAt) : '无有效更新时间'}
      </span>
    </span>
  );
}
