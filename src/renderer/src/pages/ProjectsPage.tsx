import { useEffect, useMemo, useRef, useState } from 'react';

import type { OverviewData, ProjectDetail } from '../../../shared/types';
import { TASK_LIMITS } from '../../../shared/task-types';
import { formatDateTime } from '../lib/format';
import { useProjectTaskActivity } from '../hooks/useProjectTaskActivity';
import { ProjectTaskActivity } from '../components/ProjectTaskActivity';
import { Chip, EmptyState, PathLine, SectionCard, SourceTag, StateChip } from '../components/ui';

interface ProjectsPageProps {
  overview: OverviewData;
  initialProject?: string;
  onOpenDoc: (relPath: string) => void;
  /** M2-U1：项目页创建成功后进入既有任务详情 */
  onTaskSaved: (taskId: string) => void;
  onToast: (message: string) => void;
}

type Filter = 'all' | 'standard' | 'partial' | 'unstandardized';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'standard', label: '标准结构' },
  { id: 'partial', label: '部分标准' },
  { id: 'unstandardized', label: '待识别' },
];

export function ProjectsPage({
  overview,
  initialProject,
  onOpenDoc,
  onTaskSaved,
  onToast,
}: ProjectsPageProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState<string | null>(initialProject ?? null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * M2-C2：本机模拟任务活动 —— **页面级调用一次**，列表行与项目详情共用。
   * 与 `detail`（档案索引）独立；行内与详情块都不自行轮询。
   */
  const taskActivity = useProjectTaskActivity(
    useMemo(() => overview.projects.map((item) => item.name), [overview.projects]),
  );

  // M2-U1：项目页创建 —— 与首页复用同一个 tasks.create，项目归属预选当前项目
  const [taskGoal, setTaskGoal] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // 同步守卫：state 在重渲染前拦不住同一 tick 内的连点，ref 可以。
  const createInFlight = useRef(false);

  const handleCreateTask = async () => {
    if (createInFlight.current || !selected) return;
    createInFlight.current = true;
    setCreatingTask(true);
    setCreateError(null);
    try {
      // 只有主进程确认写入后才算成功
      const created = await window.aiwb.tasks.create(taskGoal, selected);
      setTaskGoal('');
      onToast(`模拟任务已保存 ${created.id}（仅记录，不会执行）`);
      onTaskSaved(created.id);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      // 失败：保留输入，显示具体错误，不显示成功
      setCreateError(message);
      onToast(`创建失败（未保存）：${message}`);
    } finally {
      createInFlight.current = false;
      setCreatingTask(false);
    }
  };

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    window.aiwb
      .projectDetail(selected)
      .then((value) => {
        if (!cancelled) setDetail(value);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const projects = overview.projects.filter((project) =>
    filter === 'all' ? true : project.state === filter,
  );

  if (selected) {
    const project = detail?.project ?? overview.projects.find((item) => item.name === selected);
    return (
      <div className="page">
        <div className="page-intro">
          <div>
            <button type="button" className="link-button" onClick={() => setSelected(null)}>
              ← 返回项目列表
            </button>
            <h1 className="page-title">{selected}</h1>
            <p className="page-subtitle">
              项目详情只列出来自档案的引用与原文摘录；不在工作台内复制或改写正式正文。
            </p>
          </div>
          {project && (
            <div className="page-intro-meta">
              <StateChip state={project.state} />
              <Chip tone="muted">{project.markdownCount} 篇 Markdown</Chip>
              <Chip tone="muted">{project.otherFileCount} 个非 Markdown 文件</Chip>
            </div>
          )}
        </div>

        {loading && <p className="loading">正在读取项目索引…</p>}
        {error && <p className="banner banner-error">读取失败：{error}</p>}

        <SectionCard
          title="为该项目创建模拟任务"
          subtitle="与首页复用同一通路；只记录文本与项目归属，不识别意图、不执行任何操作"
        >
          <div className="task-form">
            <label className="task-field">
              <span>任务目标</span>
              <input
                type="text"
                value={taskGoal}
                maxLength={TASK_LIMITS.maxGoalLength}
                onChange={(event) => setTaskGoal(event.target.value)}
                placeholder="例如：整理该项目的本周进展"
                disabled={creatingTask}
              />
            </label>
            <label className="task-field task-field-project">
              <span>项目归属（已预选当前项目）</span>
              <input type="text" value={selected} readOnly aria-label="项目归属" />
            </label>
            <button
              type="button"
              className="button"
              onClick={() => void handleCreateTask()}
              disabled={creatingTask || taskGoal.trim().length === 0}
            >
              {creatingTask ? '保存中…' : '保存模拟任务'}
            </button>
          </div>
          {createError && (
            <p className="banner banner-error">创建失败（未写入任务库）：{createError}</p>
          )}
          <p className="dispatch-note">
            这是本机模拟任务：只写入任务库，不表示 Agent 或 AI 正在执行。
          </p>
        </SectionCard>

        {project && (
          <>
            {project.missing.length > 0 && (
              <p className="banner banner-warn">
                缺少标准结构：{project.missing.join(' · ')}。该项目按「待识别」处理，未被静默跳过。
              </p>
            )}

            <SectionCard
              title="本机模拟任务活动"
              subtitle="来自本机模拟任务库：只统计本机记录的模拟任务状态与最近一次任务记录更新时间。它不代表 Agent 运行状态、业务进展或项目停滞。"
            >
              <ProjectTaskActivity
                activity={taskActivity.byProject?.get(project.name) ?? null}
                loadState={taskActivity.loadState}
                error={taskActivity.error}
                variant="detail"
              />
            </SectionCard>

            <div className="detail-grid">
              <SectionCard title="状态来源" subtitle="点击可直接打开对应档案原文">
                <table className="source-table">
                  <tbody>
                    {project.sources.map((source) => (
                      <tr key={source.label}>
                        <td className="source-label">{source.label}</td>
                        <td>
                          <PathLine relPath={source.relPath} />
                        </td>
                        <td className="source-state">
                          <SourceTag
                            label={source.exists ? '可用' : '缺失'}
                            relPath={source.relPath}
                            exists={source.exists}
                          />
                        </td>
                        <td className="source-action">
                          {source.exists && (
                            <button
                              type="button"
                              className="button button-ghost button-small"
                              onClick={() => onOpenDoc(source.relPath)}
                            >
                              打开
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="source-note">
                  最近资料刷新：{formatDateTime(project.lastRefreshAt)}；
                  状态日期（档案记录）：{project.statusUpdated ?? '未标注'}。
                </p>
                {project.statusExcerpt && (
                  <blockquote className="excerpt">
                    <span className="excerpt-label">当前状态原文摘录</span>
                    {project.statusExcerpt}
                    {project.statusRelPath && (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => onOpenDoc(project.statusRelPath as string)}
                      >
                        查看原文
                      </button>
                    )}
                  </blockquote>
                )}
              </SectionCard>

              <SectionCard
                title="项目档案文件"
                subtitle={`共 ${detail?.docs.length ?? 0} 篇已索引 Markdown，按路径排序`}
              >
                {detail && detail.docs.length > 0 ? (
                  <ul className="doc-list">
                    {detail.docs.map((doc) => (
                      <li className="doc-row" key={doc.relPath}>
                        <button
                          type="button"
                          className="doc-open"
                          onClick={() => onOpenDoc(doc.relPath)}
                        >
                          <span className="doc-row-title">{doc.title}</span>
                          <PathLine relPath={doc.relPath} />
                        </button>
                        <span className="doc-row-time">{formatDateTime(doc.modifiedAt)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState
                    title="该项目没有已索引的 Markdown"
                    detail="目录存在但缺少正文，例如仅有 txt 需求草稿；已在总览标为待识别。"
                  />
                )}
              </SectionCard>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="page">
      <div className="page-intro">
        <div>
          <h1 className="page-title">项目</h1>
          <p className="page-subtitle">
            项目列表来自 02-项目档案 的实际子目录；状态只按档案文件是否存在与原文摘录呈现。
          </p>
        </div>
        <div className="page-intro-meta">
          <span className="mono small">{overview.archiveRoot}/02-项目档案</span>
        </div>
      </div>

      <div className="toolbar">
        {FILTERS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`filter-button ${filter === item.id ? 'active' : ''}`}
            onClick={() => setFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
        <span className="toolbar-count">{projects.length} 个项目</span>
      </div>

      {projects.length === 0 ? (
        <EmptyState title="没有匹配的项目" detail="当前筛选条件下没有项目。" />
      ) : (
        <div className="project-table">
          {projects.map((project) => (
            <button
              key={project.name}
              type="button"
              className="project-row"
              onClick={() => setSelected(project.name)}
            >
              <span className="project-row-name">
                {project.name}
                <span className="project-row-count">{project.markdownCount} 篇</span>
              </span>
              <StateChip state={project.state} />
              <span className="project-row-excerpt">
                {project.statusExcerpt ?? '未找到当前状态文件'}
              </span>
              <span className="project-row-refresh">{formatDateTime(project.lastRefreshAt)}</span>
              <span className="project-row-activity">
                <ProjectTaskActivity
                  activity={taskActivity.byProject?.get(project.name) ?? null}
                  loadState={taskActivity.loadState}
                  error={taskActivity.error}
                  variant="row"
                />
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
