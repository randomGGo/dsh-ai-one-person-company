import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { AppInfo, OverviewData, ProjectSummary } from '../../../shared/types';
import { CARD_COPY, CARD_LIMITS, DEFAULT_VISIBLE_CARDS, type CardLink, type CardSettings } from '../../../shared/card-types';
import { TASK_LIMITS } from '../../../shared/task-types';
import { formatDateTime } from '../lib/format';
import { useProjectTaskActivity } from '../hooks/useProjectTaskActivity';
import { ProjectCard } from '../components/ProjectCard';
import { Chip, EmptyState, MetricCard, PathLine, SectionCard } from '../components/ui';

interface OverviewPageProps {
  overview: OverviewData;
  info: AppInfo | null;
  onOpenProject: (name: string) => void;
  onOpenDoc: (relPath: string) => void;
  onGoProjects: () => void;
  /** 创建成功后进入既有任务详情（M2-A 通路） */
  onTaskSaved: (taskId: string) => void;
  onToast: (message: string) => void;
}

export function OverviewPage({
  overview,
  info,
  onOpenProject,
  onOpenDoc,
  onGoProjects,
  onTaskSaved,
  onToast,
}: OverviewPageProps) {
  const { counts, projects, decisions, recent, policy } = overview;

  // M2-U1：首页手工交办 —— 复用既有 tasks.create 持久化，不新建后端
  const [dispatchGoal, setDispatchGoal] = useState('');
  const [dispatchProject, setDispatchProject] = useState('');
  const [dispatching, setDispatching] = useState(false);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  // 同步守卫：React state 在重渲染前拦不住同一 tick 内的连点，ref 可以。
  const dispatchInFlight = useRef(false);
  // M2-C1：本机卡片显示设置（仅 Owner 可写；默认未保存时保留 slice(0,6) 行为）
  // M2-C1：本机卡片显示设置（仅 Owner 可写）
  const [cardSettings, setCardSettings] = useState<CardSettings[]>([]);
  const [cardError, setCardError] = useState<string | null>(null);
  /**
   * M2-C1-R1：读取状态必须三态区分。
   *
   * 原实现把读取异常 catch 成空列表，会被解释成「没有设置」并继续允许写入 ——
   * 那样一次读故障就可能被后续 saveOrder 覆盖成隐藏既有条目。现在：
   * - `loading`：尚未读回，写入一律禁用；
   * - `error`：读取失败，显示错误并禁用全部修改/保存；
   * - `ready`：只有成功读回后才开放编辑。
   */
  const [cardLoadState, setCardLoadState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [cardLoadError, setCardLoadError] = useState<string | null>(null);
  const [editingCard, setEditingCard] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editNote, setEditNote] = useState('');
  const [cardBusy, setCardBusy] = useState(false);
  const cardInFlight = useRef(false);

  /**
   * M2-C3：本机「相关项目」引用。
   *
   * - 三态读取：loading / error / ready；**只有成功读回且为空**才显示空态。
   * - 读取失败时禁用关系编辑并显示错误，可重试；项目导航不受影响。
   * - 写入进行中禁用全部关系写操作；只有 IPC 成功后才更新 UI 与提示成功。
   * - 失败时显示明确错误、不提示成功，并保留此前持久化与显示的引用。
   */
  const [cardLinks, setCardLinks] = useState<CardLink[]>([]);
  const [linksLoadState, setLinksLoadState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [linksLoadError, setLinksLoadError] = useState<string | null>(null);
  const [linksBusy, setLinksBusy] = useState(false);
  const [linksError, setLinksError] = useState<string | null>(null);
  const linksInFlight = useRef(false);

  const refreshLinks = useCallback(async () => {
    setLinksLoadState('loading');
    setLinksLoadError(null);
    try {
      const value = await window.aiwb.cards.links();
      if (!Array.isArray(value?.links)) {
        throw new Error('相关项目引用返回格式异常');
      }
      setCardLinks(value.links);
      setLinksLoadState('ready');
      return true;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setLinksLoadError(message);
      setLinksLoadState('error');
      // 读取失败：不改动已显示的引用列表，靠 loadState 决定禁用与错误提示
      return false;
    }
  }, []);

  useEffect(() => {
    void refreshLinks();
  }, [refreshLinks]);

  /** 关系编辑是否可写：读取成功且无写入在途 */
  const linksWritable = linksLoadState === 'ready' && !linksBusy;

  /** 读取成功前一律不允许写入（含添加/隐藏/排序/编辑） */
  const cardsWritable = cardLoadState === 'ready' && !cardBusy;

  const refreshCards = useCallback(async () => {
    setCardLoadState('loading');
    setCardLoadError(null);
    try {
      const value = await window.aiwb.cards.settings();
      if (!Array.isArray(value?.settings)) {
        throw new Error('卡片设置返回格式异常');
      }
      setCardSettings(value.settings);
      setCardLoadState('ready');
      return true;
    } catch (reason) {
      // 明确呈现读取失败，**不**伪装成"无设置"
      const message = reason instanceof Error ? reason.message : String(reason);
      setCardLoadError(message);
      setCardLoadState('error');
      setCardSettings([]);
      return false;
    }
  }, []);

  useEffect(() => {
    void refreshCards();
  }, [refreshCards]);

  const settingsByName = useMemo(
    () => new Map(cardSettings.map((item) => [item.projectName, item])),
    [cardSettings],
  );

  /** M2-C3：把无向引用按项目视角分组（任一端命中即属于该项目） */
  const linksByProject = useMemo(() => {
    const map = new Map<string, CardLink[]>();
    for (const link of cardLinks) {
      for (const name of [link.projectName, link.relatedName]) {
        const list = map.get(name);
        if (list) list.push(link);
        else map.set(name, [link]);
      }
    }
    return map;
  }, [cardLinks]);

  const knownProjects = useMemo(() => projects.map((item) => item.name), [projects]);

  /** 新增关系：只有 IPC 成功后才更新 UI 与提示成功 */
  const handleAddLink = async (projectName: string, relatedName: string) => {
    if (linksInFlight.current || !linksWritable) return;
    linksInFlight.current = true;
    setLinksBusy(true);
    setLinksError(null);
    try {
      await window.aiwb.cards.addLink({ projectName, relatedName });
      // 成功：以服务端结果为准重新读回，避免本地乐观状态与持久化不一致
      await refreshLinks();
      onToast(`已添加相关项目：${projectName} ↔ ${relatedName}（仅本机）`);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      // 失败：明确报错、不提示成功、保留此前列表
      setLinksError(message);
      onToast(`添加相关项目失败（未保存）：${message}`);
    } finally {
      linksInFlight.current = false;
      setLinksBusy(false);
    }
  };

  /** 删除关系：孤儿引用同样可删（服务端不校验已知项目） */
  const handleRemoveLink = async (projectName: string, relatedName: string) => {
    if (linksInFlight.current || !linksWritable) return;
    linksInFlight.current = true;
    setLinksBusy(true);
    setLinksError(null);
    try {
      await window.aiwb.cards.removeLink({ projectName, relatedName });
      await refreshLinks();
      onToast(`已移除相关项目：${projectName} ↔ ${relatedName}（仅本机）`);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setLinksError(message);
      onToast(`移除相关项目失败（未保存）：${message}`);
    } finally {
      linksInFlight.current = false;
      setLinksBusy(false);
    }
  };

  /**
   * 有效布局：**默认布局 + 已保存覆盖**。
   *
   * M2-C1-R1 修正：原实现只要有任意一行设置就只遍历设置记录，导致
   * 「首次编辑一张默认卡」会把其余默认卡折叠掉（实测 6→1）。
   * 现在始终以「已纳管项目的前 DEFAULT_VISIBLE_CARDS 个」为默认基线，
   * 保存记录只作为覆盖：已记录者用其 order/visible，未记录者保持默认可见。
   */
  const effectiveLayout = useMemo(() => {
    const defaultNames = projects.slice(0, DEFAULT_VISIBLE_CARDS).map((item) => item.name);
    if (cardSettings.length === 0) {
      // 未保存任何设置：默认可见前 N 个；其余项目**从未配置**，
      // 属于"添加"候选，不能算作"已隐藏"（M2-C1-R2 分类澄清）。
      return { visible: defaultNames, hidden: [] as string[] };
    }
    const ordered = [...cardSettings].sort((a, b) => a.sortIndex - b.sortIndex);
    const recorded = new Set(ordered.map((item) => item.projectName));
    const visible = ordered.filter((item) => item.visible).map((item) => item.projectName);
    const hidden = ordered.filter((item) => !item.visible).map((item) => item.projectName);
    // 未记录但属于默认可见集合的项目：保持可见（不被折叠）
    for (const name of defaultNames) {
      if (!recorded.has(name)) visible.push(name);
    }
    // 未记录也不在默认集合中的项目：可添加状态（不计入隐藏）
    return { visible, hidden };
  }, [cardSettings, projects]);

  const visibleCards = useMemo(() => {
    const result: ProjectSummary[] = [];
    for (const name of effectiveLayout.visible) {
      const project = projects.find((item) => item.name === name);
      if (project) result.push(project);
    }
    return result;
  }, [effectiveLayout, projects]);

  const hiddenNames = effectiveLayout.hidden;

  /**
   * M2-C2：本机模拟任务活动。
   *
   * 由**页面级调用一次**并共享给所有卡片；卡片自身不轮询。
   * 与 `overview`（档案索引）完全独立：档案侧数字来自 Markdown 档案，
   * 这里来自本机模拟任务库。
   */
  const taskActivity = useProjectTaskActivity(useMemo(() => projects.map((item) => item.name), [projects]));

  /**
   * M2-C1-R2：两个候选分类必须互斥。
   *
   * - 「已隐藏」= 曾有显式记录且 visible=false → 只出现在"重新显示"；
   * - 「未配置」= 从未设置过、也未被默认基线覆盖 → 只出现在"添加"。
   *
   * 原实现 `addableNames` 取"所有未显示项目"，把已隐藏项也算了进去，
   * 同一项目会同时出现在两个分类里。
   */
  const addableNames = useMemo(() => {
    const shown = new Set(effectiveLayout.visible);
    const hidden = new Set(hiddenNames);
    return projects
      .map((item) => item.name)
      .filter((name) => !shown.has(name) && !hidden.has(name));
  }, [effectiveLayout, hiddenNames, projects]);

  /** 保存一整份顺序（把当前可见顺序展开为含隐藏项的完整顺序） */
  const persistOrder = async (nextVisible: string[], nextHidden: string[]) => {
    if (cardInFlight.current) return;
    cardInFlight.current = true;
    setCardBusy(true);
    setCardError(null);
    try {
      const order = [...nextVisible, ...nextHidden];
      const visibleMap: Record<string, boolean> = {};
      for (const name of nextVisible) visibleMap[name] = true;
      for (const name of nextHidden) visibleMap[name] = false;
      const result = await window.aiwb.cards.saveOrder(order, visibleMap);
      setCardSettings(result.settings);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      // 失败：保留旧值，明确报错，不显示成功
      setCardError(message);
      onToast(`卡片设置保存失败：${message}`);
    } finally {
      cardInFlight.current = false;
      setCardBusy(false);
    }
  };

  const handleAdd = (name: string) => {
    if (!cardsWritable) return;
    const nextVisible = [...visibleCards.map((item) => item.name), name];
    const nextHidden = hiddenNames.filter((item) => item !== name);
    void persistOrder(nextVisible, nextHidden);
  };

  const handleHide = (name: string) => {
    if (!cardsWritable) return;
    const nextVisible = visibleCards.map((item) => item.name).filter((item) => item !== name);
    const nextHidden = [...hiddenNames.filter((item) => item !== name), name];
    void persistOrder(nextVisible, nextHidden);
  };

  const handleMove = (name: string, direction: 'up' | 'down') => {
    if (!cardsWritable) return;
    const names = visibleCards.map((item) => item.name);
    const index = names.indexOf(name);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= names.length) return;
    const moved = names[index];
    names.splice(index, 1);
    names.splice(target, 0, moved);
    void persistOrder(names, hiddenNames);
  };

  const handleShow = (name: string) => {
    if (!cardsWritable) return;
    const nextVisible = [...visibleCards.map((item) => item.name), name];
    const nextHidden = hiddenNames.filter((item) => item !== name);
    void persistOrder(nextVisible, nextHidden);
  };

  const openCardEditor = (name: string) => {
    if (!cardsWritable) return;
    const setting = settingsByName.get(name);
    setEditingCard(name);
    setEditTitle(setting?.displayTitle ?? '');
    setEditNote(setting?.localNote ?? '');
  };

  const submitCardEdit = async () => {
    if (!editingCard || cardInFlight.current || !cardsWritable) return;
    cardInFlight.current = true;
    setCardBusy(true);
    setCardError(null);
    try {
      await window.aiwb.cards.update({
        projectName: editingCard,
        visible: settingsByName.get(editingCard)?.visible ?? true,
        displayTitle: editTitle.trim() === '' ? null : editTitle,
        localNote: editNote.trim() === '' ? null : editNote,
      });
      // 保存后重新读回完整设置，确保 UI 与持久化一致（而不是只替换单条）
      await refreshCards();
      setEditingCard(null);
      onToast('卡片显示设置已保存（仅本机）');
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setCardError(message);
      onToast(`卡片显示设置保存失败：${message}`);
    } finally {
      cardInFlight.current = false;
      setCardBusy(false);
    }
  };

  const projectNames = projects.map((project) => project.name);

  const handleDispatch = async () => {
    if (dispatchInFlight.current) return;
    dispatchInFlight.current = true;
    setDispatching(true);
    setDispatchError(null);
    try {
      // 只有主进程确认写入后才算成功
      const created = await window.aiwb.tasks.create(
        dispatchGoal,
        dispatchProject || null,
      );
      setDispatchGoal('');
      onToast(`模拟任务已保存 ${created.id}（仅记录，不会执行）`);
      onTaskSaved(created.id);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      // 失败：保留输入，明确显示具体错误，不显示成功
      setDispatchError(message);
      onToast(`交办失败（未保存）：${message}`);
    } finally {
      dispatchInFlight.current = false;
      setDispatching(false);
    }
  };

  return (
    <div className="page overview">
      <div className="page-intro">
        <div>
          <h1 className="page-title">公司总览</h1>
          <p className="page-subtitle">
            默认首页 · 只读档案索引 + 本机模拟任务库 · 档案与索引数字来自档案文件（<strong>不含演示数据</strong>），
            项目卡底部任务数字来自本机任务库（只记录、不执行）
          </p>
        </div>
        <div className="page-intro-meta">
          <Chip tone="cyan">M1 只读浏览</Chip>
          <span className="mono small">{overview.archiveRoot}</span>
        </div>
      </div>

      <div className="metrics">
        <MetricCard
          label="纳管项目"
          value={counts.projects}
          hint={`标准 ${counts.standardProjects} · 部分 ${counts.partialProjects} · 待识别 ${counts.unstandardizedProjects}`}
          tone="cyan"
        />
        <MetricCard
          label="已索引 Markdown"
          value={counts.indexedDocs}
          hint={`跳过 ${counts.skippedFiles} 个不可读文件 · 显式排除 ${counts.excludedDocs} 篇`}
          tone="violet"
        />
        <MetricCard
          label="仅登记未读取"
          value={counts.listedOnlyDocs}
          hint="04-推广 / 90-历史归档（只登记，不读正文）"
          tone="amber"
        />
        <MetricCard
          label="程序禁止访问"
          value={`${counts.blockedCategories} 类`}
          hint="99-杂项归档 · 未索引、未读取"
          tone="rose"
        />
      </div>

      <section className="dispatch">
        <div className="dispatch-head">
          <div>
            <h2 className="panel-title">统一交办入口</h2>
            <p className="panel-subtitle">
              输入目标即可保存为本机模拟任务；只记录文本与项目归属，不识别意图、不执行任何操作。
            </p>
          </div>
          <Chip tone="amber">本机模拟 · 不会执行</Chip>
        </div>
        <div className="dispatch-input">
          <input
            type="text"
            value={dispatchGoal}
            maxLength={TASK_LIMITS.maxGoalLength}
            onChange={(event) => setDispatchGoal(event.target.value)}
            placeholder="例如：整理本周项目状态摘要"
            disabled={dispatching}
            aria-label="交办目标"
          />
          <select
            className="dispatch-project"
            value={dispatchProject}
            onChange={(event) => setDispatchProject(event.target.value)}
            disabled={dispatching}
            aria-label="项目归属（可选）"
          >
            <option value="">待归属</option>
            {projectNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="button"
            onClick={() => void handleDispatch()}
            disabled={dispatching || dispatchGoal.trim().length === 0}
          >
            {dispatching ? '保存中…' : '保存模拟任务'}
          </button>
        </div>
        {dispatchError && (
          <p className="banner banner-error">保存失败（未写入任务库）：{dispatchError}</p>
        )}
        <p className="dispatch-note">
          这是本机模拟任务：只写入任务库，不表示 Agent 或 AI 正在执行；也不会调用模型、联网或写入档案。
        </p>
      </section>

      <div className="overview-grid">
        <SectionCard
          title="项目状态"
          subtitle="每个项目都从 00-项目入口 / 当前状态 / 决策台账定位；缺少标准文件的项目显式标为「待识别」，不静默丢弃。"
          actions={
            <button type="button" className="button button-ghost" onClick={onGoProjects}>
              查看全部 {projects.length} 个项目
            </button>
          }
        >
          <div className="card-settings-bar">
            <span className="card-settings-note">{CARD_COPY.localOnly}</span>

            {/* M2-C1-R1：读取状态三态。读取失败要明确显示并禁用全部写操作 */}
            {cardLoadState === 'loading' && (
              <span className="card-settings-hint" role="status">
                正在读取本机卡片设置…
              </span>
            )}
            {cardLoadState === 'error' && (
              <span className="card-settings-error" role="alert">
                读取本机卡片设置失败：{cardLoadError}（已禁用所有修改）
                <button
                  type="button"
                  className="button button-ghost button-small"
                  onClick={() => void refreshCards()}
                >
                  重试读取
                </button>
              </span>
            )}

            {addableNames.length > 0 && (
              <div className="card-add-list">
                <span className="card-hidden-label">可添加的已纳管项目：</span>
                {addableNames.map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="button button-ghost button-small"
                    onClick={() => handleAdd(name)}
                    disabled={!cardsWritable}
                    aria-label={`添加 ${name}`}
                  >
                    添加 {name}
                  </button>
                ))}
              </div>
            )}

            {hiddenNames.length > 0 && (
              <div className="card-hidden-list">
                <span className="card-hidden-label">已隐藏（仍保留项目与来源）：</span>
                {hiddenNames.map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="button button-ghost button-small"
                    onClick={() => handleShow(name)}
                    disabled={!cardsWritable}
                    aria-label={`重新显示 ${name}`}
                  >
                    重新显示 {name}
                  </button>
                ))}
              </div>
            )}
            <span className="card-settings-hint">{CARD_COPY.hiddenNote}</span>
          </div>

          {linksError && (
            <p className="banner banner-error">相关项目引用保存失败（已保留旧值）：{linksError}</p>
          )}

          {cardError && <p className="banner banner-error">卡片设置保存失败（已保留旧值）：{cardError}</p>}
          {editingCard && (
            <div className="card-editor">
              <p className="card-editor-title">
                编辑显示设置：{editingCard}（仅本机，不改正式项目名称）
              </p>
              <label className="task-field">
                <span>本机显示标题（留空则沿用正式项目名称）</span>
                <input
                  type="text"
                  value={editTitle}
                  maxLength={CARD_LIMITS.maxDisplayTitle}
                  onChange={(event) => setEditTitle(event.target.value)}
                  aria-label="本机显示标题"
                />
              </label>
              <label className="task-field">
                <span>本机备注（纯文本，不解析链接或 HTML）</span>
                <input
                  type="text"
                  value={editNote}
                  maxLength={CARD_LIMITS.maxLocalNote}
                  onChange={(event) => setEditNote(event.target.value)}
                  aria-label="本机备注"
                />
              </label>
              <div className="card-editor-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() => void submitCardEdit()}
                  disabled={cardBusy}
                >
                  {cardBusy ? '保存中…' : '保存显示设置'}
                </button>
                <button
                  type="button"
                  className="button button-ghost"
                  onClick={() => setEditingCard(null)}
                  disabled={cardBusy}
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {visibleCards.length === 0 ? (
            <EmptyState
              title="当前没有可见的项目卡片"
              detail="所有卡片都被隐藏了；项目文档与来源仍然存在，可用上方「重新显示」恢复。"
            />
          ) : (
            <div className="project-grid">
              {visibleCards.map((project, index) => (
                <ProjectCard
                  key={project.name}
                  project={project}
                  settings={settingsByName.get(project.name)}
                  onOpen={onOpenProject}
                  onHide={handleHide}
                  onMove={handleMove}
                  onEdit={openCardEditor}
                  isFirst={index === 0}
                  isLast={index === visibleCards.length - 1}
                  writable={cardsWritable}
                  taskActivity={taskActivity.byProject?.get(project.name) ?? null}
                  taskActivityState={taskActivity.loadState}
                  taskActivityError={taskActivity.error}
                  relatedLinks={linksByProject.get(project.name) ?? []}
                  linksLoadState={linksLoadState}
                  linksError={linksLoadError}
                  linksWritable={linksWritable}
                  knownProjectNames={knownProjects}
                  onAddLink={(relatedName) => void handleAddLink(project.name, relatedName)}
                  onRemoveLink={(relatedName) => void handleRemoveLink(project.name, relatedName)}
                  onRetryLinks={() => void refreshLinks()}
                />
              ))}
            </div>
          )}
        </SectionCard>

        <div className="overview-side">
          <SectionCard
            title="待决摘要"
            subtitle="摘录各项目决策台账「尚未决定 / 待评估」条目，原文可追溯。"
            className="panel-tight"
          >
            {decisions.pending.length === 0 ? (
              <EmptyState title="暂无待决摘录" detail="已索引的决策台账中没有待决条目。" />
            ) : (
              <ul className="decision-list">
                {decisions.pending.slice(0, 6).map((item, index) => (
                  <li className="decision-item" key={`${item.relPath}-${index}`}>
                    <div className="decision-text">
                      {item.id && <span className="decision-id">{item.id}</span>}
                      <span>{item.text}</span>
                    </div>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenDoc(item.relPath)}
                    >
                      {item.projectName} · 决策台账
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <SectionCard
            title="最近资料刷新"
            subtitle="按档案文件修改时间排序，属于资料刷新事件，不代表业务进展。"
            className="panel-tight"
          >
            <ul className="recent-list">
              {recent.slice(0, 7).map((doc) => (
                <li className="recent-item" key={doc.relPath}>
                  <button
                    type="button"
                    className="recent-button"
                    onClick={() => onOpenDoc(doc.relPath)}
                  >
                    <span className="recent-title">{doc.title}</span>
                    <PathLine relPath={doc.relPath} />
                  </button>
                  <span className="recent-time">{formatDateTime(doc.modifiedAt)}</span>
                </li>
              ))}
            </ul>
          </SectionCard>

          <SectionCard title="数据来源与边界" className="panel-tight">
            <dl className="policy-list">
              <div>
                <dt>已索引</dt>
                <dd>{policy.indexedRoots.join(' · ')}</dd>
              </div>
              <div>
                <dt>仅登记</dt>
                <dd>{policy.listedOnlyRoots.join(' · ')}（不读取正文）</dd>
              </div>
              <div>
                <dt>禁止访问</dt>
                <dd>{policy.blockedRoots.join(' · ')}（程序拒绝）</dd>
              </div>
              <div>
                <dt>同样拒绝</dt>
                <dd>{policy.blockedPatterns.join(' · ')}</dd>
              </div>
              {overview.excludedDirs.length > 0 && (
                <div>
                  <dt>显式排除</dt>
                  <dd>
                    {overview.excludedDirs
                      .slice(0, 3)
                      .map(
                        (dir) =>
                          `${dir.relPath}（${dir.markdownCount} 篇，${
                            dir.reason === 'fixture' ? '测试夹具' : '深度超限'
                          }）`,
                      )
                      .join('；')}
                    {overview.excludedDirs.length > 3
                      ? ` 等 ${overview.excludedDirs.length} 个目录`
                      : ''}
                  </dd>
                </div>
              )}
            </dl>
            <p className="policy-note">
              本页项目卡上的任务数字来自本机模拟任务库；任务事件与真实 Agent 运行状态、档案回写仍分别为 M2/M3 范围，
              本页不显示虚构进度或“活跃”标签。
              {info?.indexBuiltAt && ` 索引建立于 ${formatDateTime(info.indexBuiltAt)}。`}
            </p>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
