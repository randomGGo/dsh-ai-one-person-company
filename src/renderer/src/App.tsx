import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';

import type { AppInfo, ArchiveCategoryId, OverviewData } from '../../shared/types';
import { OverviewPage } from './pages/OverviewPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ArchivePage } from './pages/ArchivePage';
import { TasksPage } from './pages/TasksPage';
import { AgentsPage } from './pages/AgentsPage';
import { formatDateTime } from './lib/format';

type View = 'overview' | 'projects' | 'archive' | 'tasks' | 'agents';

interface Toast {
  id: number;
  message: string;
}

const NAV: { id: View; label: string; caption: string; icon: ReactElement }[] = [
  {
    id: 'overview',
    label: '公司总览',
    caption: '默认首页',
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="3" width="8" height="8" rx="2" />
        <rect x="13" y="3" width="8" height="5" rx="2" />
        <rect x="13" y="10" width="8" height="11" rx="2" />
        <rect x="3" y="13" width="8" height="8" rx="2" />
      </svg>
    ),
  },
  {
    id: 'projects',
    label: '项目',
    caption: '项目卡与档案',
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      </svg>
    ),
  },
  {
    id: 'archive',
    label: '档案知识',
    caption: '四类档案只读',
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v16H6.5A2.5 2.5 0 0 0 4 21.5Z" />
        <path d="M8 7h7M8 11h7" />
      </svg>
    ),
  },
  {
    id: 'tasks',
    label: '任务审批',
    caption: 'M2-A 模拟任务',
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 6h4M4 12h4M4 18h4" />
        <path d="M11 6h9M11 12h9M11 18h9" />
      </svg>
    ),
  },
  {
    id: 'agents',
    label: 'Agent 组织',
    caption: 'M2-B1 配置记录',
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="9" y="3" width="6" height="5" rx="1.5" />
        <rect x="3" y="16" width="6" height="5" rx="1.5" />
        <rect x="15" y="16" width="6" height="5" rx="1.5" />
        <path d="M12 8v4M6 16v-4h12v4" />
      </svg>
    ),
  },
];

const PAGE_TITLE: Record<View, { title: string; sub: string }> = {
  overview: { title: '公司总览', sub: '近期业务、项目状态与待决事项' },
  projects: { title: '项目', sub: '项目列表、状态来源与档案引用' },
  archive: { title: '档案知识', sub: '个人资料 · 经验总结 · 踩坑合集 · 项目管理' },
  tasks: { title: '任务审批', sub: 'M2-A 本机模拟任务：持久化、查看与手动恢复' },
  agents: { title: 'Agent 组织', sub: 'M2-B1 配置记录 · 未接入执行与权限授权' },
};

export default function App() {
  const [view, setView] = useState<View>('overview');
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [rebuilding, setRebuilding] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [archiveTarget, setArchiveTarget] = useState<{
    category?: ArchiveCategoryId;
    doc?: string;
  }>({});
  const [projectTarget, setProjectTarget] = useState<string | undefined>(undefined);
  /** M2-U1：从首页交办后要打开的既有任务 id */
  const [taskTarget, setTaskTarget] = useState<string | undefined>(undefined);
  const toastId = useRef(0);

  const notify = useCallback((message: string) => {
    toastId.current += 1;
    const id = toastId.current;
    setToasts((current) => [...current, { id, message }]);
    window.setTimeout(() => {
      setToasts((current) => current.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [infoValue, overviewValue] = await Promise.all([
        window.aiwb.info(),
        window.aiwb.overview(),
      ]);
      setInfo(infoValue);
      setOverview(overviewValue);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRebuild = async () => {
    setRebuilding(true);
    try {
      const value = await window.aiwb.rebuild();
      setOverview(value);
      setInfo(await window.aiwb.info());
      notify('已重建档案索引（只读，未修改任何档案文件）');
    } catch (reason) {
      notify(`重建索引失败：${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      setRebuilding(false);
    }
  };

  const openDoc = (relPath: string) => {
    setArchiveTarget({ doc: relPath });
    setView('archive');
  };

  const openProject = (name: string) => {
    setProjectTarget(name);
    setView('projects');
  };

  const goProjects = () => {
    setProjectTarget(undefined);
    setView('projects');
  };

  /**
   * M2-U1：首页交办成功后进入既有任务详情。
   * 复用 TasksPage 的选中机制，不新建页面或后端。
   */
  const goTaskDetail = (taskId: string) => {
    setTaskTarget(taskId);
    setView('tasks');
  };

  if (loading) {
    return (
      <div className="splash">
        <div className="splash-brand">AI一人公司</div>
        <div className="splash-text">正在建立档案只读索引…</div>
        <div className="splash-bar">
          <span />
        </div>
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="splash">
        <div className="splash-brand">AI一人公司</div>
        <div className="splash-text splash-error">档案索引建立失败</div>
        <pre className="splash-detail">{error ?? '未知错误'}</pre>
        <button type="button" className="button" onClick={() => void load()}>
          重试
        </button>
        <p className="splash-hint">
          请确认协作档案路径存在：{info?.archiveRoot ?? 'F:\\AI\\AI协作档案'}
        </p>
      </div>
    );
  }

  const current = PAGE_TITLE[view];

  return (
    <div className="app">
      <aside className="rail">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div>
            <div className="brand-name">AI一人公司</div>
            <div className="brand-sub">本地 · 只读基线</div>
          </div>
        </div>

        <nav className="nav" aria-label="一级入口">
          {NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${view === item.id ? 'active' : ''}`}
              onClick={() => setView(item.id)}
              aria-current={view === item.id ? 'page' : undefined}
            >
              <span className="nav-icon">{item.icon}</span>
              <span className="nav-text">
                <span className="nav-label">{item.label}</span>
                <span className="nav-caption">{item.caption}</span>
              </span>
            </button>
          ))}
        </nav>

        <div className="rail-foot">
          <div className="rail-status">
            <span className="pulse-dot" />
            只读索引 · M1
          </div>
          <div className="rail-line">项目 {overview.counts.projects} · 文档 {overview.counts.indexedDocs}</div>
          <div className="rail-line">索引 {formatDateTime(info?.indexBuiltAt)}</div>
          <div className="rail-line mono">{overview.archiveRoot}</div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="topbar-title">
            <span className="topbar-page">{current.title}</span>
            <span className="topbar-sub">{current.sub}</span>
          </div>
          <div className="topbar-actions">
            <span className="chip chip-cyan">只读模式</span>
            <button
              type="button"
              className="button button-ghost button-small"
              onClick={() => void handleRebuild()}
              disabled={rebuilding}
            >
              {rebuilding ? '重建中…' : '重建索引'}
            </button>
          </div>
        </header>

        <div className="content">
          {view === 'overview' && (
            <OverviewPage
              overview={overview}
              info={info}
              onOpenProject={openProject}
              onOpenDoc={openDoc}
              onGoProjects={goProjects}
              onTaskSaved={goTaskDetail}
              onToast={notify}
            />
          )}
          {view === 'projects' && (
            <ProjectsPage
              key={projectTarget ?? 'projects'}
              overview={overview}
              initialProject={projectTarget}
              onOpenDoc={openDoc}
              onTaskSaved={goTaskDetail}
              onToast={notify}
            />
          )}
          {view === 'archive' && (
            <ArchivePage
              key={archiveTarget.doc ?? 'archive'}
              info={info}
              overview={overview}
              initialCategory={archiveTarget.category}
              initialDoc={archiveTarget.doc}
              onToast={notify}
            />
          )}
          {view === 'tasks' && (
            <TasksPage
              key={taskTarget ?? 'tasks'}
              overview={overview}
              onToast={notify}
              initialTaskId={taskTarget}
            />
          )}
          {view === 'agents' && <AgentsPage overview={overview} onToast={notify} />}
        </div>
      </main>

      <div className="toast-stack" role="status" aria-live="polite">
        {toasts.map((toast) => (
          <div className="toast" key={toast.id}>
            {toast.message}
          </div>
        ))}
      </div>
    </div>
  );
}
