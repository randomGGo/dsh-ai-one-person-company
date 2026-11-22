import type { ProjectSummary } from '../../../shared/types';
import type { CardLink, CardSettings } from '../../../shared/card-types';
import { formatDateTime } from '../lib/format';
import type { ProjectTaskActivity as ProjectTaskActivityData } from '../lib/project-task-activity';
import type { TaskActivityLoadState } from '../hooks/useProjectTaskActivity';
import { ProjectTaskActivity } from './ProjectTaskActivity';
import { Chip, PathLine, SourceTag, StateChip } from './ui';

/**
 * M2-C1 项目卡片。
 *
 * 显示规则（合同边界）：
 * - 本机显示标题存在时**同时**保留正式项目名称，二者明确区分（不覆盖原文）；
 * - 本机备注按**纯文本**显示，不做 HTML 解释、不解析链接、不加载图片；
 * - 状态摘录、来源路径、正式项目名称一律来自档案，本机设置不改写它们。
 */
export function ProjectCard({
  project,
  settings,
  onOpen,
  onHide,
  onMove,
  onEdit,
  isFirst,
  isLast,
  writable = true,
  taskActivity = null,
  taskActivityState = 'loading',
  taskActivityError = null,
  relatedLinks = [],
  linksLoadState = 'loading',
  linksError = null,
  linksWritable = false,
  knownProjectNames = [],
  onAddLink,
  onRemoveLink,
  onRetryLinks,
}: {
  project: ProjectSummary;
  settings?: CardSettings;
  onOpen: (name: string) => void;
  onHide?: (name: string) => void;
  onMove?: (name: string, direction: 'up' | 'down') => void;
  onEdit?: (name: string) => void;
  isFirst?: boolean;
  isLast?: boolean;
  /**
   * M2-C1-R2：本机设置是否可写。
   *
   * 读取失败 / 写入进行中时为 false，所有**会改设置**的控件必须**原生 disabled**，
   * 不能只靠 handler 里 return。边界项（首/尾的上移/下移）仍按正常可用性规则处理，
   * 即 `isFirst || !writable`，不以边界禁用代替错误态禁用。
   */
  writable?: boolean;
  /**
   * M2-C2：该项目在本机模拟任务库中的活动聚合（由页面级 hook 传入，卡片自身**不轮询**）。
   * 与档案侧「资料刷新」、状态摘录、来源路径各自独立展示。
   */
  taskActivity?: ProjectTaskActivityData | null;
  taskActivityState?: TaskActivityLoadState;
  taskActivityError?: string | null;
  /**
   * M2-C3：与**本卡项目**相关的正式项目名（无向引用，已由页面归一化到本卡视角）。
   * `displayTitle` 不参与身份判定；孤儿引用保留并标为「当前索引中不可用」。
   */
  relatedLinks?: CardLink[];
  linksLoadState?: 'loading' | 'error' | 'ready';
  linksError?: string | null;
  /** 关系编辑是否可写：读取失败或写入进行中必须为 false（控件原生 disabled） */
  linksWritable?: boolean;
  /** 当前索引中的正式项目名，用于判断目标是否可用 */
  knownProjectNames?: readonly string[];
  onAddLink?: (relatedName: string) => void;
  onRemoveLink?: (relatedName: string) => void;
  onRetryLinks?: () => void;
}) {
  const displayTitle = settings?.displayTitle ?? null;
  const localNote = settings?.localNote ?? null;
  const hasCustomTitle = Boolean(displayTitle);

  return (
    <div className="project-card">
      <div className="project-card-head">
        <span className="project-name">{hasCustomTitle ? displayTitle : project.name}</span>
        <StateChip state={project.state} />
      </div>

      {hasCustomTitle && (
        <p className="project-original-name">
          正式项目名称：<span className="project-original-value">{project.name}</span>
        </p>
      )}

      <p className="project-excerpt">
        {project.statusExcerpt ?? '未找到当前状态文件，暂无可引用的状态摘录。'}
      </p>

      {localNote && (
        <p className="project-local-note">
          <Chip tone="muted">本机备注</Chip> <span>{localNote}</span>
        </p>
      )}

      <div className="project-sources">
        {project.sources.slice(0, 4).map((source) => (
          <SourceTag
            key={source.label}
            label={source.label}
            relPath={source.relPath}
            exists={source.exists}
          />
        ))}
      </div>

      <div className="project-card-foot">
        <span className="project-refresh">资料刷新 {formatDateTime(project.lastRefreshAt)}</span>
        <span className="project-docs">{project.markdownCount} 篇 Markdown</span>
      </div>

      {/* M2-C2：本机模拟任务活动块，与上方档案侧数字分开展示 */}
      <ProjectTaskActivity
        activity={taskActivity}
        loadState={taskActivityState}
        error={taskActivityError}
        variant="card"
      />

      {project.missing.length > 0 && (
        <div className="project-missing">
          <Chip tone="amber">缺标准文件</Chip>
          <span className="project-missing-text">{project.missing.join(' · ')}</span>
        </div>
      )}

      {/*
        M2-C3：相关项目引用块。
        - 三态：loading 时说明正在读取；error 显示错误并禁用编辑（可重试）；
          ready 且无引用才显示明确空态。
        - 每个相关名按**正式项目名**显示；可打开的目标用现有 onOpen；
          不在当前索引的目标保留显示但标注不可用、不提供打开，仍可删除。
      */}
      <div className="card-links">
        <div className="card-links-head">
          <span className="card-links-title">相关项目（本机引用）</span>
          {linksLoadState === 'ready' && (
            <span className="card-links-count">{relatedLinks.length}</span>
          )}
        </div>

        {linksLoadState === 'loading' && (
          <span className="card-links-hint" role="status">
            正在读取相关项目…
          </span>
        )}

        {linksLoadState === 'error' && (
          <span className="card-links-error" role="alert">
            读取相关项目失败：{linksError ?? '未知错误'}（已禁用修改）
            {onRetryLinks && (
              <button
                type="button"
                className="button button-ghost button-small"
                onClick={onRetryLinks}
              >
                重试
              </button>
            )}
          </span>
        )}

        {linksLoadState === 'ready' && relatedLinks.length === 0 && (
          <span className="card-links-hint">暂无相关项目引用</span>
        )}

        {linksLoadState !== 'loading' && relatedLinks.length > 0 && (
          <div className="card-links-list">
            {relatedLinks.map((link) => {
              // 以本卡项目为视角：另一端才是「相关项目」
              const other =
                link.projectName === project.name ? link.relatedName : link.projectName;
              const available = knownProjectNames.includes(other);
              return (
                <span
                  key={`${link.projectName}|${link.relatedName}`}
                  className={`card-link-item ${available ? '' : 'card-link-item-orphan'}`}
                >
                  {available ? (
                    <button
                      type="button"
                      className="link-button card-link-target"
                      onClick={() => onOpen(other)}
                      title={`打开项目：${other}`}
                    >
                      {other}
                    </button>
                  ) : (
                    <span className="card-link-target card-link-unavailable" title="当前索引中不可用">
                      {other}（当前索引中不可用）
                    </span>
                  )}
                  {onRemoveLink && (
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      onClick={() => onRemoveLink(other)}
                      disabled={!linksWritable}
                      aria-label={`移除相关项目 ${other}`}
                    >
                      移除
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        )}

        {/* 新增关系：只列当前索引内、未关联、且不是自身的项目 */}
        {onAddLink && linksLoadState === 'ready' && (
          <CardLinkEditor
            projectName={project.name}
            relatedLinks={relatedLinks}
            knownProjectNames={knownProjectNames}
            disabled={!linksWritable}
            onAddLink={onAddLink}
          />
        )}
      </div>

      {project.statusRelPath && <PathLine relPath={project.statusRelPath} />}

      {/* 卡片操作：只影响本机显示配置，不改变项目内容或纳管状态 */}
      <div className="project-card-actions">
        <button type="button" className="button button-ghost button-small" onClick={() => onOpen(project.name)}>
          打开项目
        </button>
        {onEdit && (
          <button
            type="button"
            className="button button-ghost button-small"
            disabled={!writable}
            onClick={() => onEdit(project.name)}
            aria-label={`编辑显示 ${project.name}`}
          >
            编辑显示
          </button>
        )}
        {onMove && (
          <>
            <button
              type="button"
              className="button button-ghost button-small"
              disabled={isFirst || !writable}
              onClick={() => onMove(project.name, 'up')}
              aria-label={`上移 ${project.name}`}
            >
              上移
            </button>
            <button
              type="button"
              className="button button-ghost button-small"
              disabled={isLast || !writable}
              onClick={() => onMove(project.name, 'down')}
              aria-label={`下移 ${project.name}`}
            >
              下移
            </button>
          </>
        )}
        {onHide && (
          <button
            type="button"
            className="button button-ghost button-small"
            disabled={!writable}
            onClick={() => onHide(project.name)}
            aria-label={`隐藏 ${project.name}`}
          >
            隐藏
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * M2-C3 卡片上的「添加相关项目」小编辑器。
 *
 * - 候选只含**当前索引中**的正式项目名，排除自身与已关联项；
 * - 无可选候选时给出明确说明而不是空下拉；
 * - 写入进行中 / 读取失败时整体 disabled（不靠 handler 里 return）。
 */
function CardLinkEditor({
  projectName,
  relatedLinks,
  knownProjectNames,
  disabled,
  onAddLink,
}: {
  projectName: string;
  relatedLinks: CardLink[];
  knownProjectNames: readonly string[];
  disabled: boolean;
  onAddLink: (relatedName: string) => void;
}) {
  const linked = new Set(
    relatedLinks.map((link) => (link.projectName === projectName ? link.relatedName : link.projectName)),
  );
  const candidates = knownProjectNames.filter(
    (name) => name !== projectName && !linked.has(name),
  );

  if (candidates.length === 0) {
    return (
      <span className="card-links-hint">没有可添加的相关项目</span>
    );
  }

  return (
    <div className="card-link-editor">
      <select
        className="card-link-select"
        value=""
        disabled={disabled}
        aria-label={`为 ${projectName} 添加相关项目`}
        onChange={(event) => {
          const value = event.target.value;
          if (value) onAddLink(value);
          // 选择后复位，始终保持「请选择」占位
          event.target.value = '';
        }}
      >
        <option value="">添加相关项目…</option>
        {candidates.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </div>
  );
}
