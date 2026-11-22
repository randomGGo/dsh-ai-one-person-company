import { useCallback, useEffect, useMemo, useState } from 'react';

import type { OverviewData } from '../../../shared/types';
import type {
  AgentConfig,
  AgentStatus,
  OrgConfigSnapshot,
  PositionConfig,
  SkillConfig,
} from '../../../shared/org-types';
import { ORG_LIMITS } from '../../../shared/org-types';
import { SECURITY_COPY } from '../../../shared/security-types';
import type { GrantRecord } from '../../../shared/security-types';
import { Chip, EmptyState, SectionCard } from '../components/ui';

/**
 * M2-B1 Agent 组织页：只做配置记录与组织预览。
 *
 * 界面边界：
 * - 顶部与底部都明确「配置记录，尚未接入执行/权限授权」；
 * - 组织连线标注「仅组织关系」，不暗示权限、上下文、档案或审批共享；
 * - 不显示任何"正在工作/运行中"之类的执行态，避免让人以为 Agent 在真实执行；
 * - 删除/停用被引用对象时，把主进程返回的拒绝原因显示出来。
 */

interface AgentsPageProps {
  overview: OverviewData | null;
  onToast: (message: string) => void;
}

type Tab = 'agents' | 'positions' | 'skills' | 'org' | 'grants';

const TABS: { id: Tab; label: string }[] = [
  { id: 'agents', label: 'Agent' },
  { id: 'positions', label: '岗位' },
  { id: 'skills', label: '技能' },
  { id: 'org', label: '组织预览' },
  { id: 'grants', label: '资料策略（Owner）' },
];

function describeError(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason);
}

export function AgentsPage({ overview, onToast }: AgentsPageProps) {
  const [tab, setTab] = useState<Tab>('agents');
  const [snapshot, setSnapshot] = useState<OrgConfigSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [agentName, setAgentName] = useState('');
  const [agentDescription, setAgentDescription] = useState('');
  const [agentProject, setAgentProject] = useState('');
  const [agentPositionId, setAgentPositionId] = useState('');
  const [agentSkillIds, setAgentSkillIds] = useState<string[]>([]);
  const [agentManagerId, setAgentManagerId] = useState('');
  const [agentRoleLabel, setAgentRoleLabel] = useState('');

  const [positionName, setPositionName] = useState('');
  const [positionDescription, setPositionDescription] = useState('');
  const [skillName, setSkillName] = useState('');
  const [skillDescription, setSkillDescription] = useState('');
  const [editingPositionId, setEditingPositionId] = useState<string | null>(null);
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);

  // M2-B2A 资料策略（Owner 通道）
  const [grants, setGrants] = useState<GrantRecord[]>([]);
  const [grantAgentId, setGrantAgentId] = useState('');
  const [grantProject, setGrantProject] = useState('');
  const [grantAction, setGrantAction] = useState<'list' | 'read'>('read');
  const [grantResource, setGrantResource] = useState('');
  const [grantEffect, setGrantEffect] = useState<'allow' | 'require-approval' | 'deny'>('allow');

  const projectNames = useMemo(
    () => (overview?.projects ?? []).map((project) => project.name),
    [overview],
  );

  const refreshGrants = useCallback(async () => {
    try {
      const value = await window.aiwb.security.grants();
      setGrants(value.grants);
    } catch (reason) {
      // 非 Owner 上下文（或安全层未启用）时不显示错误刷屏，静默保持空
      void reason;
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const value = await window.aiwb.org.snapshot();
      setSnapshot(value);
      setLoadError(null);
      return value;
    } catch (reason) {
      setLoadError(describeError(reason));
      return null;
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshGrants();
  }, [refresh, refreshGrants]);

  const selectedAgent: AgentConfig | null = useMemo(() => {
    if (!snapshot || !selectedAgentId) return null;
    return snapshot.agents.find((agent) => agent.id === selectedAgentId) ?? null;
  }, [snapshot, selectedAgentId]);

  const resetAgentForm = () => {
    setAgentName('');
    setAgentDescription('');
    setAgentProject('');
    setAgentPositionId('');
    setAgentSkillIds([]);
    setAgentManagerId('');
    setAgentRoleLabel('');
    setSelectedAgentId(null);
    setFormError(null);
  };

  const loadAgentIntoForm = (agent: AgentConfig) => {
    setSelectedAgentId(agent.id);
    setAgentName(agent.name);
    setAgentDescription(agent.description);
    setAgentProject(agent.projectName ?? '');
    setAgentPositionId(agent.positionId ?? '');
    setAgentSkillIds(agent.skillIds);
    setAgentManagerId(agent.managerId ?? '');
    setAgentRoleLabel(agent.roleLabel ?? '');
    setFormError(null);
  };

  // 只有主进程确认写入后才更新界面；失败时保留输入并显示原因
  const submitAgent = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const editing = selectedAgentId !== null;
    try {
      const payload = {
        name: agentName,
        description: agentDescription || undefined,
        projectName: agentProject || null,
        positionId: agentPositionId || null,
        skillIds: agentSkillIds,
        managerId: agentManagerId || null,
        roleLabel: agentRoleLabel || null,
      };
      const saved = editing
        ? await window.aiwb.org.updateAgent({ id: selectedAgentId as string, ...payload })
        : await window.aiwb.org.createAgent(payload);
      await refresh();
      loadAgentIntoForm(saved);
      onToast(editing ? 'Agent 配置已保存' : 'Agent 配置已创建');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast(`保存失败：${message}`);
    } finally {
      setBusy(false);
    }
  };

  const submitStatus = async (agent: AgentConfig, status: AgentStatus) => {
    setBusy(true);
    setFormError(null);
    try {
      await window.aiwb.org.setStatus(agent.id, status);
      await refresh();
      onToast(status === 'disabled' ? '已停用' : '已启用');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast(message);
    } finally {
      setBusy(false);
    }
  };

  const deleteAgent = async (agent: AgentConfig) => {
    setBusy(true);
    setFormError(null);
    try {
      await window.aiwb.org.deleteAgent(agent.id);
      resetAgentForm();
      await refresh();
      onToast('Agent 配置已删除');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast(message);
    } finally {
      setBusy(false);
    }
  };

  const submitPosition = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const editing = editingPositionId !== null;
    try {
      if (editing) {
        await window.aiwb.org.updatePosition({
          id: editingPositionId as string,
          name: positionName,
          description: positionDescription || undefined,
        });
      } else {
        await window.aiwb.org.createPosition({
          name: positionName,
          description: positionDescription || undefined,
          isTemplate: false,
        });
      }
      setPositionName('');
      setPositionDescription('');
      setEditingPositionId(null);
      await refresh();
      onToast(editing ? '岗位已保存' : '岗位已创建');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast(`保存失败：${message}`);
    } finally {
      setBusy(false);
    }
  };

  const submitSkill = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const editing = editingSkillId !== null;
    try {
      if (editing) {
        await window.aiwb.org.updateSkill({
          id: editingSkillId as string,
          name: skillName,
          description: skillDescription || undefined,
        });
      } else {
        await window.aiwb.org.createSkill({
          name: skillName,
          description: skillDescription || undefined,
          isTemplate: false,
        });
      }
      setSkillName('');
      setSkillDescription('');
      setEditingSkillId(null);
      await refresh();
      onToast(editing ? '技能已保存' : '技能已创建');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast(`保存失败：${message}`);
    } finally {
      setBusy(false);
    }
  };

  const deletePosition = async (position: PositionConfig) => {
    setBusy(true);
    try {
      await window.aiwb.org.deletePosition(position.id);
      if (editingPositionId === position.id) {
        setEditingPositionId(null);
        setPositionName('');
        setPositionDescription('');
      }
      await refresh();
      onToast('岗位已删除');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast(message);
    } finally {
      setBusy(false);
    }
  };

  const deleteSkill = async (skill: SkillConfig) => {
    setBusy(true);
    try {
      await window.aiwb.org.deleteSkill(skill.id);
      if (editingSkillId === skill.id) {
        setEditingSkillId(null);
        setSkillName('');
        setSkillDescription('');
      }
      await refresh();
      onToast('技能已删除');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast(message);
    } finally {
      setBusy(false);
    }
  };

  const toggleSkill = (skillId: string) => {
    setAgentSkillIds((current) =>
      current.includes(skillId) ? current.filter((id) => id !== skillId) : [...current, skillId],
    );
  };

  // M2-B2A：策略只由 Owner 通道提交；失败保留原状态并显示原因
  const submitGrant = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    try {
      await window.aiwb.security.setGrant({
        agentId: grantAgentId,
        projectName: grantProject,
        action: grantAction,
        resource: grantResource.trim(),
        effect: grantEffect,
      });
      await refreshGrants();
      setGrantResource('');
      onToast('资料策略已保存');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast('策略保存失败：' + message);
    } finally {
      setBusy(false);
    }
  };

  const revokeGrant = async (id: string) => {
    setBusy(true);
    setFormError(null);
    try {
      await window.aiwb.security.removeGrant(id);
      await refreshGrants();
      onToast('策略已撤销');
    } catch (reason) {
      const message = describeError(reason);
      setFormError(message);
      onToast('撤销失败：' + message);
    } finally {
      setBusy(false);
    }
  };

  const configLabel = snapshot?.status.label ?? '配置记录，尚未接入执行/权限授权';

  return (
    <div className="page">
      <div className="page-intro">
        <div>
          <h1 className="page-title">Agent 组织</h1>
          <p className="page-subtitle">
            M2-B1：Agent、岗位、技能与组织关系的<strong>配置记录</strong>。
            {snapshot && ` ${snapshot.status.detail}`}
          </p>
        </div>
        <div className="page-intro-meta">
          <Chip tone="amber">仅配置记录</Chip>
          <Chip tone="muted">未接入执行/权限</Chip>
        </div>
      </div>

      <p className="banner banner-warn">
        {configLabel}——本页不授予任何执行、工具、档案或审批能力；组织连线只表示归属关系。
      </p>

      {loadError && <p className="banner banner-error">组织配置不可用：{loadError}</p>}

      <div className="toolbar">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`filter-button ${tab === item.id ? 'active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
        <span className="toolbar-count">
          Agent {snapshot?.agents.length ?? 0} · 岗位 {snapshot?.positions.length ?? 0} · 技能{' '}
          {snapshot?.skills.length ?? 0}
        </span>
      </div>

      {formError && <p className="banner banner-error">操作被拒绝：{formError}</p>}

      {tab === 'agents' && (
        <div className="task-layout">
          <SectionCard title={`Agent 列表（${snapshot?.agents.length ?? 0}）`} subtitle="配置记录，未在执行">
            {(snapshot?.agents.length ?? 0) === 0 ? (
              <EmptyState title="暂无 Agent 配置" detail="在右侧创建第一条 Agent 配置。" />
            ) : (
              <ul className="task-list">
                {snapshot?.agents.map((agent) => (
                  <li key={agent.id}>
                    <button
                      type="button"
                      className={`task-row ${selectedAgentId === agent.id ? 'active' : ''}`}
                      onClick={() => loadAgentIntoForm(agent)}
                    >
                      <span className="task-row-head">
                        <span className="task-goal">{agent.name}</span>
                        <Chip tone={agent.status === 'enabled' ? 'muted' : 'amber'}>
                          {agent.status === 'enabled' ? '启用' : '停用'}
                        </Chip>
                      </span>
                      <span className="task-row-meta">
                        <span>{agent.projectName ?? '未归属项目'}</span>
                        <span className="dot-sep" />
                        <span>技能 {agent.skillIds.length}</span>
                      </span>
                      {agent.roleLabel && <span className="task-row-reason">{agent.roleLabel}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <SectionCard
            title={selectedAgentId ? '编辑 Agent' : '新建 Agent'}
            subtitle="字段保存到本机任务库；不产生执行能力"
          >
            <div className="org-form">
              <label className="task-field">
                <span>名称</span>
                <input
                  value={agentName}
                  maxLength={ORG_LIMITS.maxNameLength}
                  onChange={(event) => setAgentName(event.target.value)}
                  placeholder="例如：项目助手 A"
                />
              </label>
              <label className="task-field">
                <span>职责描述</span>
                <textarea
                  value={agentDescription}
                  maxLength={ORG_LIMITS.maxDescriptionLength}
                  rows={3}
                  onChange={(event) => setAgentDescription(event.target.value)}
                  placeholder="描述这个配置角色负责什么（纯文本，不触发执行）"
                />
              </label>
              <label className="task-field">
                <span>项目归属（可选）</span>
                <select value={agentProject} onChange={(event) => setAgentProject(event.target.value)}>
                  <option value="">未归属</option>
                  {projectNames.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="task-field">
                <span>岗位（可选）</span>
                <select
                  value={agentPositionId}
                  onChange={(event) => setAgentPositionId(event.target.value)}
                >
                  <option value="">未配置岗位</option>
                  {snapshot?.positions.map((position) => (
                    <option key={position.id} value={position.id}>
                      {position.name}
                      {position.isTemplate ? '（示例）' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <div className="task-field">
                <span>技能（可多选，纯描述）</span>
                <div className="org-skill-picker">
                  {(snapshot?.skills.length ?? 0) === 0 ? (
                    <span className="source-note">先到「技能」标签创建技能配置。</span>
                  ) : (
                    snapshot?.skills.map((skill) => (
                      <label key={skill.id} className="org-skill-item">
                        <input
                          type="checkbox"
                          checked={agentSkillIds.includes(skill.id)}
                          onChange={() => toggleSkill(skill.id)}
                        />
                        <span>
                          {skill.name}
                          {skill.isTemplate ? '（示例）' : ''}
                        </span>
                      </label>
                    ))
                  )}
                </div>
              </div>
              <label className="task-field">
                <span>直属上级（可选，单一）</span>
                <select value={agentManagerId} onChange={(event) => setAgentManagerId(event.target.value)}>
                  <option value="">无上级（顶层）</option>
                  {snapshot?.agents
                    .filter((candidate) => candidate.id !== selectedAgentId)
                    .map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.name}
                      </option>
                    ))}
                </select>
              </label>
              <label className="task-field">
                <span>角色标签（可选，纯配置，无调度含义）</span>
                <input
                  value={agentRoleLabel}
                  maxLength={ORG_LIMITS.maxRoleLabelLength}
                  onChange={(event) => setAgentRoleLabel(event.target.value)}
                  placeholder="例如：协调（不会任命 CEO，也无审批效果）"
                />
              </label>

              <div className="org-form-actions">
                <button
                  type="button"
                  className="button"
                  disabled={busy || agentName.trim().length === 0}
                  onClick={() => void submitAgent()}
                >
                  {busy ? '保存中…' : selectedAgentId ? '保存修改' : '创建 Agent'}
                </button>
                {selectedAgent && (
                  <>
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      disabled={busy}
                      onClick={() =>
                        void submitStatus(
                          selectedAgent,
                          selectedAgent.status === 'enabled' ? 'disabled' : 'enabled',
                        )
                      }
                    >
                      {selectedAgent.status === 'enabled' ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      disabled={busy}
                      onClick={() => void deleteAgent(selectedAgent)}
                    >
                      删除
                    </button>
                  </>
                )}
                <button type="button" className="button button-ghost button-small" onClick={resetAgentForm}>
                  清空表单
                </button>
              </div>
              <p className="source-note">
                被他人引用为直属上级的 Agent 不能停用或删除；引用方会一并提示，不做自动改派。
              </p>
            </div>
          </SectionCard>
        </div>
      )}

      {tab === 'positions' && (
        <div className="task-layout">
          <SectionCard
            title={`岗位（${snapshot?.positions.length ?? 0}）`}
            subtitle="岗位与技能分开保存；标注「示例」的是可编辑模板，不是已获批岗位"
          >
            {(snapshot?.positions.length ?? 0) === 0 ? (
              <EmptyState title="暂无岗位配置" detail="在右侧创建岗位。" />
            ) : (
              <ul className="doc-index">
                {snapshot?.positions.map((position) => (
                  <li key={position.id}>
                    <button
                      type="button"
                      className={`doc-index-row ${editingPositionId === position.id ? 'active' : ''}`}
                      onClick={() => {
                        setEditingPositionId(position.id);
                        setPositionName(position.name);
                        setPositionDescription(position.description);
                      }}
                    >
                      <span className="doc-index-title">
                        {position.name}
                        {position.isTemplate && <span className="org-tag">示例模板</span>}
                      </span>
                      <span className="doc-index-meta">{position.description || '（无描述）'}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {editingPositionId && (
              <button
                type="button"
                className="button button-ghost button-small"
                style={{ marginTop: 8 }}
                disabled={busy}
                onClick={() => {
                  const target = snapshot?.positions.find((item) => item.id === editingPositionId);
                  if (target) void deletePosition(target);
                }}
              >
                删除该岗位
              </button>
            )}
          </SectionCard>

          <SectionCard title={editingPositionId ? '编辑岗位' : '新建岗位'}>
            <div className="org-form">
              <label className="task-field">
                <span>岗位名称</span>
                <input
                  value={positionName}
                  maxLength={ORG_LIMITS.maxNameLength}
                  onChange={(event) => setPositionName(event.target.value)}
                />
              </label>
              <label className="task-field">
                <span>职责描述</span>
                <textarea
                  value={positionDescription}
                  maxLength={ORG_LIMITS.maxDescriptionLength}
                  rows={3}
                  onChange={(event) => setPositionDescription(event.target.value)}
                />
              </label>
              <div className="org-form-actions">
                <button
                  type="button"
                  className="button"
                  disabled={busy || positionName.trim().length === 0}
                  onClick={() => void submitPosition()}
                >
                  {editingPositionId ? '保存修改' : '创建岗位'}
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  onClick={() => {
                    setEditingPositionId(null);
                    setPositionName('');
                    setPositionDescription('');
                  }}
                >
                  清空表单
                </button>
              </div>
            </div>
          </SectionCard>
        </div>
      )}

      {tab === 'skills' && (
        <div className="task-layout">
          <SectionCard
            title={`技能（${snapshot?.skills.length ?? 0}）`}
            subtitle="技能只是描述性配置/ID：不加载代码、不授予工具权限"
          >
            {(snapshot?.skills.length ?? 0) === 0 ? (
              <EmptyState title="暂无技能配置" detail="在右侧创建技能。" />
            ) : (
              <ul className="doc-index">
                {snapshot?.skills.map((skill) => (
                  <li key={skill.id}>
                    <button
                      type="button"
                      className={`doc-index-row ${editingSkillId === skill.id ? 'active' : ''}`}
                      onClick={() => {
                        setEditingSkillId(skill.id);
                        setSkillName(skill.name);
                        setSkillDescription(skill.description);
                      }}
                    >
                      <span className="doc-index-title">
                        {skill.name}
                        {skill.isTemplate && <span className="org-tag">示例模板</span>}
                      </span>
                      <span className="doc-index-meta">{skill.description || '（无描述）'}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {editingSkillId && (
              <button
                type="button"
                className="button button-ghost button-small"
                style={{ marginTop: 8 }}
                disabled={busy}
                onClick={() => {
                  const target = snapshot?.skills.find((item) => item.id === editingSkillId);
                  if (target) void deleteSkill(target);
                }}
              >
                删除该技能
              </button>
            )}
          </SectionCard>

          <SectionCard title={editingSkillId ? '编辑技能' : '新建技能'}>
            <div className="org-form">
              <label className="task-field">
                <span>技能名称</span>
                <input
                  value={skillName}
                  maxLength={ORG_LIMITS.maxNameLength}
                  onChange={(event) => setSkillName(event.target.value)}
                />
              </label>
              <label className="task-field">
                <span>描述</span>
                <textarea
                  value={skillDescription}
                  maxLength={ORG_LIMITS.maxDescriptionLength}
                  rows={3}
                  onChange={(event) => setSkillDescription(event.target.value)}
                />
              </label>
              <div className="org-form-actions">
                <button
                  type="button"
                  className="button"
                  disabled={busy || skillName.trim().length === 0}
                  onClick={() => void submitSkill()}
                >
                  {editingSkillId ? '保存修改' : '创建技能'}
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  onClick={() => {
                    setEditingSkillId(null);
                    setSkillName('');
                    setSkillDescription('');
                  }}
                >
                  清空表单
                </button>
              </div>
            </div>
          </SectionCard>
        </div>
      )}

      {tab === 'org' && (
        <SectionCard title="组织关系预览" subtitle={snapshot?.preview.note ?? '连线只表示组织归属'}>
          {!snapshot || snapshot.agents.length === 0 ? (
            <EmptyState title="暂无组织关系" detail="创建 Agent 并设置直属上级后，这里会显示连线。" />
          ) : (
            <>
              <p className="source-note">
                顶层 Agent：{snapshot.preview.roots.length} 个 · 关系：
                {snapshot.preview.edges.length} 条 · 环检测：
                {snapshot.preview.hasCycle ? '存在环（异常）' : '无环'}
              </p>
              <ul className="org-edge-list">
                {snapshot.preview.roots.map((root) => (
                  <li key={root.id} className="org-root">
                    <Chip tone="cyan">顶层</Chip> {root.name}
                    {root.projectName ? `（${root.projectName}）` : '（未归属）'}
                  </li>
                ))}
                {snapshot.preview.edges.map((edge) => (
                  <li key={`${edge.agentId}-${edge.managerId}`} className="org-edge">
                    <span className="org-edge-line">
                      {edge.managerName} → {edge.agentName}
                    </span>
                    <Chip tone="muted">仅组织关系</Chip>
                    {edge.crossProject && <Chip tone="amber">跨项目归属</Chip>}
                  </li>
                ))}
              </ul>
              <p className="banner banner-warn" style={{ marginTop: 12 }}>
                连线只表示组织归属：<strong>不共享权限、上下文、档案或审批授权</strong>，
                跨项目连线同样不授予跨项目数据访问。身份绑定与权限执行属后续阶段，当前未实现。
              </p>
            </>
          )}
        </SectionCard>
      )}
      {tab === 'grants' && (
        <SectionCard
          title="资料策略（仅 Owner 可改）"
          subtitle="按 Agent + 项目 + 动作 + 文档限定；未配置默认拒绝"
        >
          <p className="banner banner-warn">
            这是 M2-B2A 的受控文本只读策略：只控制 Agent 能否 **list / read** 项目内的 Markdown 文本。
            {SECURITY_COPY.hardDeny}
          </p>
          <ul className="plain-list">
            <li>{SECURITY_COPY.defaultDeny}</li>
            <li>{SECURITY_COPY.projectScope}</li>
            <li>{SECURITY_COPY.noInheritance}</li>
            <li>{SECURITY_COPY.configOnly}</li>
          </ul>

          <div className="org-form" style={{ marginTop: 12 }}>
            <label className="task-field">
              <span>Agent</span>
              <select value={grantAgentId} onChange={(event) => setGrantAgentId(event.target.value)}>
                <option value="">选择 Agent</option>
                {snapshot?.agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                    {agent.status === 'disabled' ? '（停用）' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="task-field">
              <span>项目</span>
              <select value={grantProject} onChange={(event) => setGrantProject(event.target.value)}>
                <option value="">选择项目</option>
                {projectNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="task-field">
              <span>动作</span>
              <select
                value={grantAction}
                onChange={(event) => setGrantAction(event.target.value as 'list' | 'read')}
              >
                <option value="read">read（读取文本）</option>
                <option value="list">list（列出文档）</option>
              </select>
            </label>
            <label className="task-field">
              <span>文档（`*` 表示该项目全部）</span>
              <input
                value={grantResource}
                onChange={(event) => setGrantResource(event.target.value)}
                placeholder="02-项目档案/ProjectA/a1.md 或 *"
              />
            </label>
            <label className="task-field">
              <span>策略</span>
              <select
                value={grantEffect}
                onChange={(event) =>
                  setGrantEffect(event.target.value as 'allow' | 'require-approval' | 'deny')
                }
              >
                <option value="allow">allow（允许）</option>
                <option value="require-approval">require-approval（待审批，不读正文）</option>
                <option value="deny">deny（拒绝）</option>
              </select>
            </label>
            <div className="org-form-actions">
              <button
                type="button"
                className="button"
                disabled={busy || !grantAgentId || !grantProject || !grantResource.trim()}
                onClick={() => void submitGrant()}
              >
                {busy ? '保存中…' : '保存策略'}
              </button>
            </div>
          </div>

          <h3 className="task-section-title">当前策略（{grants.length} 条）</h3>
          {grants.length === 0 ? (
            <EmptyState
              title="尚无策略"
              detail="默认拒绝：没有任何 grant 时 Agent 不能读取任何项目文档。"
            />
          ) : (
            <ul className="doc-index">
              {grants.map((grant) => (
                <li key={grant.id}>
                  <div className="doc-index-row">
                    <span className="doc-index-title">
                      {snapshot?.agents.find((a) => a.id === grant.agentId)?.name ?? grant.agentId}
                      {' · '}
                      {grant.action}
                      {' · '}
                      <Chip
                        tone={
                          grant.effect === 'allow'
                            ? 'green'
                            : grant.effect === 'require-approval'
                              ? 'amber'
                              : 'rose'
                        }
                      >
                        {grant.effect}
                      </Chip>
                    </span>
                    <span className="doc-index-meta">
                      {grant.projectName} · {grant.resource}
                    </span>
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      disabled={busy}
                      onClick={() => void revokeGrant(grant.id)}
                    >
                      撤销
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      )}


      <SectionCard title="本包边界" subtitle="M2-B1 配置 + M2-B2A 受控文本只读，均不含执行能力">
        <ul className="plain-list">
          <li>B2A 只提供项目内 Markdown 文本的 list / read；没有写、搜索、图片、附件或任意路径。</li>
          <li>不实现审批通过工作流：require-approval 只返回待审批，不会自动批准（M2-B2B 及之后）。</li>
          <li>不接模型、网络、DSH 产品接口、终端、shell 或外部 Agent；不写回正式档案。</li>
          <li>配置条目与组织关系本身都不是权限授权；策略只由 Owner 通道修改。</li>
        </ul>
      </SectionCard>
    </div>
  );
}
