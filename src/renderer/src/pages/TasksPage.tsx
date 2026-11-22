import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { OverviewData } from '../../../shared/types';
import type {
  ConcurrencyState,
  TaskActionKind,
  TaskDetail,
  TaskListResult,
  TaskStatus,
  TaskStoreInfo,
  TaskSummary,
} from '../../../shared/task-types';
import { TASK_LIMITS } from '../../../shared/task-types';
import { formatDateTime } from '../lib/format';
import { Chip, EmptyState, PathLine, SectionCard } from '../components/ui';

/**
 * M2-A 任务页：本机模拟任务的持久化、查看与手动恢复。
 *
 * 界面边界：
 * - 每个任务都明确标注「模拟」，不冒充 AI 员工或真实公司流程；
 * - 创建失败（含持久化写失败）必须显示错误，绝不显示「已保存」；
 * - 暂停 / 取消 / 继续 / 重试都是显式用户操作，不自动复活；
 * - 页面不提供任何通用命令、工具或档案写入入口。
 */

const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '运行中',
  paused: '已暂停',
  needs_review: '需核对',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const STATUS_TONE: Record<TaskStatus, 'muted' | 'cyan' | 'green' | 'amber' | 'rose' | 'violet'> = {
  queued: 'muted',
  running: 'cyan',
  paused: 'amber',
  needs_review: 'violet',
  completed: 'green',
  failed: 'rose',
  cancelled: 'muted',
};

const POLL_INTERVAL_MS = 900;

interface TasksPageProps {
  overview: OverviewData | null;
  onToast: (message: string) => void;
  /** M2-U1：从首页交办后直接打开的任务 id（复用既有详情） */
  initialTaskId?: string;
}

export function TasksPage({ overview, onToast, initialTaskId }: TasksPageProps) {
  const [list, setList] = useState<TaskListResult | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTaskId ?? null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [goal, setGoal] = useState('');
  const [projectName, setProjectName] = useState('');
  const [creating, setCreating] = useState(false);
  // M2-U1-R1：同步防重复提交守卫（同一 tick 内 state 尚未来得及更新）
  const createInFlight = useRef(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [concurrency, setConcurrency] = useState<ConcurrencyState | null>(null);
  const [storeInfo, setStoreInfo] = useState<TaskStoreInfo | null>(null);
  const [artifactLabel, setArtifactLabel] = useState('');
  const [artifactContent, setArtifactContent] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const projectNames = useMemo(
    () => (overview?.projects ?? []).map((project) => project.name),
    [overview],
  );

  const refresh = useCallback(async () => {
    try {
      const value = await window.aiwb.tasks.list();
      setList(value);
      setStoreInfo(value.store);
      setConcurrency(value.concurrency);
      setLoadError(null);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    }
  }, []);

  const refreshDetail = useCallback(async (taskId: string | null) => {
    if (!taskId) {
      setDetail(null);
      return;
    }
    try {
      setDetail(await window.aiwb.tasks.detail(taskId));
    } catch (reason) {
      onToast(`读取任务失败：${reason instanceof Error ? reason.message : String(reason)}`);
    }
  }, [onToast]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    void refreshDetail(selectedId);
  }, [selectedId, refreshDetail]);

  // 详情跟随其实时变化：列表刷新后重新拉取选中任务
  useEffect(() => {
    if (selectedId) void refreshDetail(selectedId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list]);

  const handleCreate = async () => {
    // M2-U1-R1：同步守卫。React state 在重渲染前拦不住同一事件循环内的连点，
    // 实测同步双击会创建两条任务；ref 在同一 tick 内立即可见。
    if (createInFlight.current) return;
    createInFlight.current = true;
    if (creating) {
      createInFlight.current = false;
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await window.aiwb.tasks.create(goal, projectName || null);
      // 只有主进程确认写入后才清空输入并选中
      setGoal('');
      setSelectedId(created.id);
      await refresh();
      onToast(`已保存模拟任务 ${created.id}（排队/运行不以「已保存」为前提）`);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setCreateError(message);
      // 明确失败：不清空输入，不假装成功
      onToast(`创建失败：${message}`);
    } finally {
      createInFlight.current = false;
      setCreating(false);
    }
  };

  const runAction = async (taskId: string, action: TaskActionKind) => {
    setBusyAction(`${taskId}:${action}`);
    try {
      await window.aiwb.tasks.action(taskId, action);
      await refresh();
      await refreshDetail(taskId);
    } catch (reason) {
      onToast(`操作失败：${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSimulateFailure = async (taskId: string) => {
    setBusyAction(`${taskId}:fail`);
    try {
      await window.aiwb.tasks.simulateFailure(taskId, '用户标记的模拟失败');
      await refresh();
      await refreshDetail(taskId);
    } catch (reason) {
      onToast(`标记失败出错：${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleConcurrency = async (limit: number) => {
    try {
      const state = await window.aiwb.tasks.setConcurrency(limit);
      setConcurrency(state);
      await refresh();
    } catch (reason) {
      onToast(`调整并发失败：${reason instanceof Error ? reason.message : String(reason)}`);
    }
  };

  const handleAddArtifact = async () => {
    if (!selectedId) return;
    try {
      await window.aiwb.tasks.addArtifact(selectedId, artifactLabel, artifactContent);
      setArtifactLabel('');
      setArtifactContent('');
      await refreshDetail(selectedId);
      await refresh();
    } catch (reason) {
      onToast(`添加成果失败：${reason instanceof Error ? reason.message : String(reason)}`);
    }
  };

  const tasks: TaskSummary[] = list?.tasks ?? [];

  return (
    <div className="page">
      <div className="page-intro">
        <div>
          <h1 className="page-title">任务审批</h1>
          <p className="page-subtitle">
            M2-A 本机任务基础层：任务目标、项目归属、状态、步骤、事件、检查点与成果引用持久保存，
            支持手动暂停 / 继续 / 取消 / 重试。当前只有<strong>模拟任务</strong>，不执行真实命令、不调用模型、不写档案。
          </p>
        </div>
        <div className="page-intro-meta">
          <Chip tone="amber">模拟任务</Chip>
          <Chip tone="cyan">M2-A</Chip>
        </div>
      </div>

      {loadError && <p className="banner banner-error">任务库不可用：{loadError}</p>}

      {storeInfo && (
        <SectionCard title="存储与并发" subtitle="数据库在独立的本机应用数据目录，与档案、源码、夹具分开">
          <dl className="policy-list">
            <div>
              <dt>数据库</dt>
              <dd className="mono">{storeInfo.databasePath}</dd>
            </div>
            <div>
              <dt>数据根</dt>
              <dd className="mono">{storeInfo.dataRoot}</dd>
            </div>
            <div>
              <dt>schema</dt>
              <dd>
                v{storeInfo.schemaVersion} · {storeInfo.journalMode} · {storeInfo.sizeBytes} 字节
              </dd>
            </div>
            <div>
              <dt>启动恢复</dt>
              <dd>
                {storeInfo.recoveredOnStartup > 0
                  ? `${storeInfo.recoveredOnStartup} 个运行中任务因进程中断改为「需核对」`
                  : '无中断任务'}
              </dd>
            </div>
          </dl>

          <div className="toolbar" style={{ marginTop: 12 }}>
            <span className="toolbar-count" style={{ marginLeft: 0 }}>
              并发上限
            </span>
            {Array.from(
              { length: TASK_LIMITS.maxConcurrency - TASK_LIMITS.minConcurrency + 1 },
              (_, index) => TASK_LIMITS.minConcurrency + index,
            ).map((limit) => (
              <button
                key={limit}
                type="button"
                className={`filter-button ${concurrency?.limit === limit ? 'active' : ''}`}
                onClick={() => void handleConcurrency(limit)}
              >
                {limit}
              </button>
            ))}
            <span className="toolbar-count">
              运行 {concurrency?.running ?? 0} · 排队 {concurrency?.queued ?? 0}
            </span>
          </div>
          <p className="source-note">
            默认 1 且可调（上限 {TASK_LIMITS.maxConcurrency}）。降低上限不终止已在运行的任务，只是不再领取新任务；
            该设置不改变任何资料或工具权限。
          </p>
        </SectionCard>
      )}

      <SectionCard title="新建模拟任务" subtitle="只记录文本与项目归属；不识别自然语言意图，不执行任何真实操作">
        <div className="task-form">
          <label className="task-field">
            <span>任务目标</span>
            <input
              type="text"
              value={goal}
              maxLength={TASK_LIMITS.maxGoalLength}
              onChange={(event) => setGoal(event.target.value)}
              placeholder="例如：验证模拟任务的暂停与恢复"
            />
          </label>
          <label className="task-field task-field-project">
            <span>项目归属（可选）</span>
            <select value={projectName} onChange={(event) => setProjectName(event.target.value)}>
              <option value="">未归属</option>
              {projectNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="button"
            onClick={() => void handleCreate()}
            disabled={creating || goal.trim().length === 0}
          >
            {creating ? '保存中…' : '创建模拟任务'}
          </button>
        </div>
        {createError && (
          <p className="banner banner-error">
            创建失败（未保存）：{createError}
          </p>
        )}
      </SectionCard>

      <div className="task-layout">
        <SectionCard
          title={`任务队列（${tasks.length}）`}
          subtitle="按创建时间倒序；状态来自任务库，不是界面推断"
        >
          {tasks.length === 0 ? (
            <EmptyState
              title="暂无任务"
              detail="创建一条模拟任务后，这里会显示真实的任务库记录，而不是静态样例。"
            />
          ) : (
            <ul className="task-list">
              {tasks.map((task) => (
                <li key={task.id}>
                  <button
                    type="button"
                    className={`task-row ${selectedId === task.id ? 'active' : ''}`}
                    onClick={() => setSelectedId(task.id)}
                  >
                    <span className="task-row-head">
                      <span className="task-goal">{task.goal}</span>
                      <Chip tone={STATUS_TONE[task.status]}>{STATUS_LABEL[task.status]}</Chip>
                    </span>
                    <span className="task-row-meta">
                      <Chip tone="amber">模拟</Chip>
                      <span>{task.projectName ?? '未归属'}</span>
                      <span className="dot-sep" />
                      <span>
                        步骤 {task.stepsDone}/{task.stepCount}
                      </span>
                      <span className="dot-sep" />
                      <span>检查点 {task.checkpointCount}</span>
                      <span className="dot-sep" />
                      <span>{formatDateTime(task.updatedAt)}</span>
                    </span>
                    {(task.failureReason || task.pauseReason) && (
                      <span className="task-row-reason">
                        {task.status === 'failed' ? task.failureReason : task.pauseReason}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard
          title={detail ? '任务详情' : '选择左侧任务查看详情'}
          subtitle={detail ? `${detail.id} · ${STATUS_LABEL[detail.status]}` : '事件、检查点与成果引用均来自任务库'}
        >
          {!detail ? (
            <EmptyState title="未选择任务" detail="点击左侧任务查看步骤、事件与检查点。" />
          ) : (
            <div className="task-detail">
              <div className="task-actions">
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={detail.status !== 'running' || busyAction !== null}
                  onClick={() => void runAction(detail.id, 'pause')}
                >
                  暂停
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={
                    (detail.status !== 'paused' && detail.status !== 'needs_review') ||
                    busyAction !== null
                  }
                  onClick={() => void runAction(detail.id, 'resume')}
                >
                  手动继续
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={
                    detail.status === 'completed' ||
                    detail.status === 'cancelled' ||
                    busyAction !== null
                  }
                  onClick={() => void runAction(detail.id, 'cancel')}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={detail.status !== 'failed' || busyAction !== null}
                  onClick={() => void runAction(detail.id, 'retry')}
                >
                  重新排队
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={
                    (detail.status !== 'running' && detail.status !== 'queued') ||
                    busyAction !== null
                  }
                  onClick={() => void handleSimulateFailure(detail.id)}
                >
                  标记模拟失败
                </button>
              </div>

              <p className="source-note">
                项目：{detail.projectName ?? '未归属'}
                {detail.projectRelDir && <PathLine relPath={detail.projectRelDir} />}
                {detail.resumeFromStep !== null && ` · 恢复点：第 ${detail.resumeFromStep} 步`}
              </p>

              <h3 className="task-section-title">步骤（全部为模拟）</h3>
              <ul className="step-list">
                {detail.steps.map((step) => (
                  <li key={step.id} className={`step-row step-${step.status}`}>
                    <span className="step-seq">{step.seq}</span>
                    <span className="step-name">{step.name}</span>
                    <span className="step-status">{step.status}</span>
                  </li>
                ))}
              </ul>

              <h3 className="task-section-title">检查点（{detail.checkpoints.length}）</h3>
              <ul className="checkpoint-list">
                {detail.checkpoints.map((checkpoint) => (
                  <li key={checkpoint.id} className="checkpoint-row">
                    <span className="mono">{formatDateTime(checkpoint.at)}</span>
                    <span>
                      步骤 {checkpoint.stepSeq ?? '—'}
                      {typeof checkpoint.state.completed === 'boolean' && checkpoint.state.completed
                        ? ' · 完成检查点'
                        : ''}
                    </span>
                  </li>
                ))}
              </ul>

              <h3 className="task-section-title">成果引用（{detail.artifacts.length}）</h3>
              {detail.artifacts.length === 0 ? (
                <p className="source-note">暂无成果；成果是内联文本，不是文件路径。</p>
              ) : (
                <ul className="artifact-list">
                  {detail.artifacts.map((artifact) => (
                    <li key={artifact.id} className="artifact-row">
                      <span className="artifact-label">{artifact.label}</span>
                      <span className="artifact-content">{artifact.contentRef}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="task-form task-form-artifact">
                <label className="task-field">
                  <span>成果标签</span>
                  <input
                    type="text"
                    value={artifactLabel}
                    maxLength={TASK_LIMITS.maxArtifactLabelLength}
                    onChange={(event) => setArtifactLabel(event.target.value)}
                    placeholder="例如：模拟摘要"
                  />
                </label>
                <label className="task-field">
                  <span>成果内容（内联文本）</span>
                  <input
                    type="text"
                    value={artifactContent}
                    maxLength={TASK_LIMITS.maxArtifactContentLength}
                    onChange={(event) => setArtifactContent(event.target.value)}
                    placeholder="例如：4 个模拟步骤已完成"
                  />
                </label>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={artifactLabel.trim().length === 0 || artifactContent.trim().length === 0}
                  onClick={() => void handleAddArtifact()}
                >
                  添加成果
                </button>
              </div>

              <h3 className="task-section-title">事件（{detail.events.length}）</h3>
              <ul className="event-list">
                {detail.events.map((event) => (
                  <li key={`${event.seq}`} className="event-row">
                    <span className="event-seq">#{event.seq}</span>
                    <span className="mono">{formatDateTime(event.at)}</span>
                    <span className="event-type">{event.type}</span>
                    <span className="event-actor">{event.actor}</span>
                    <span className="event-detail">
                      {Object.entries(event.detail)
                        .filter(([, value]) => value !== null && value !== '')
                        .map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
                        .join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SectionCard>
      </div>

      <p className="source-note">
        M2-A 不含：Agent / 岗位 / 技能编辑、组织与 CEO 调度、模型接入、真实工具执行、档案写回、后台自启或自动续跑。
        并发设置不改变权限；本页不是 Agent 身份隔离或系统级沙箱的证明。
      </p>
    </div>
  );
}
