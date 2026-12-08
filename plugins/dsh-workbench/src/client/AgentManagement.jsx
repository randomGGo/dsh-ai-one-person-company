import { PresetSkillReferences, StaffingProposalPanel } from './StaffingProposalPanel.jsx';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AGENT_DESKTOP_LAYOUT_CSS } from './agent-desktop-layout.mjs';

import { AGENT_TEMPLATES, agentCreationDraft, agentManagementDraftDirty, applyAgentProfileVersionToDraft, eligibleAgentManagers } from './agent-management.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID, displayAgentDescription } from '../shared/default-organization.mjs';
import { normalizeAgentProfile, validAgentTemplateSource } from '../shared/agent-profile.mjs';
import { MAX_AGENT_SKILLS, resolveAgentPresetSkills } from '../shared/agent-preset-skills.mjs';
import { formatLocalDateTime } from '../shared/local-dates.mjs';
import { teamProposalForTemplate } from '../shared/team-workflows.mjs';
import { OrganizationSuggestionsPanel } from './OrganizationSuggestionsPanel.jsx';
import { agentDraftPreviewFromPresetFile, agentPresetProfileFromFile, presetFileFromAgentDraft } from './agent-preset-file.mjs';
import { AgentTemplateCatalog } from './AgentTemplateCatalog.jsx';
import { readWithDeadline } from './workspace-read.mjs';
import { matchesSkillCatalog, skillCatalogDraft, SkillCatalogDetails, SkillCatalogEditor, SkillCatalogSummary } from './SkillCatalogFields.jsx';
import { cardSelectionContexts, cardsForSearch } from './workspace-navigation.mjs';

function memberRosterSummary(agent, positions = []) {
  const role = positions.find((position) => position.id === agent.positionId)?.name
    || agent.roleLabel
    || (agent.positionId ? '当前岗位不可用' : '未配置岗位');
  return { role, scope: agent.projectName || '全局（未绑定项目）' };
}

const DEFAULT_PROJECT_MANAGER_AGENT_ID = 'dsh-workbench-default-org-v1-project-manager';
const DEFAULT_HR_AGENT_ID = 'dsh-workbench-preview-hr-v1';
const DEFAULT_TASK_WORKFLOW_AGENT_ID = 'dsh-workbench-preview-task-workflow-v1';

function roleProfile(agent, cards) {
  const ownedCards = cards.filter((card) => card.responsibleAgentId === agent.id).length;
  if (agent.id === DEFAULT_CEO_AGENT_ID) return {
    title: '公司统筹',
    summary: '接收用户目标，汇总各 Agent 的工作状态，并处理需要用户决定的事项。',
    scope: '组织关系：直属 Agent 与其负责的业务卡。当前工作台记录组织关系和交办，模型仍沿用 DSH 当前配置。',
  };
  if (agent.id === DEFAULT_ARCHIVE_AGENT_ID) return {
    title: '协作档案管理',
    summary: '维护协作档案，核对资料来源与版本，并将需要确认的变更交回待办。',
    scope: '按当前任务授权在指定档案目录内工作。目录范围可在权限设置中查看。',
  };
  if (agent.id === DEFAULT_PROJECT_MANAGER_AGENT_ID) return {
    title: '项目推进',
    summary: '整理项目目标、进度、阻塞和交办结果，推动项目成员完成计划。',
    scope: `当前负责 ${ownedCards} 张业务卡。任务执行仍按具体交办内容及其冻结项目卡信息进行。`,
  };
  if (agent.id === DEFAULT_HR_AGENT_ID || (agent.roleLabel === '人力资源' && !agent.projectName)) return {
    title: '人力与团队配置',
    summary: '按任务需求匹配岗位模板，协助创建团队成员并明确职责分工。',
    scope: '仅记录人员配置与组织关系；不会自动获得项目资料、档案、模型或执行权限。',
  };
  if (agent.id === DEFAULT_TASK_WORKFLOW_AGENT_ID) return {
    title: '任务拆分与验收',
    summary: '将目标拆成边界清晰的子任务，并按交付标准核对实际结果。',
    scope: '可记录缺项、证据缺口和返工要求；不代替用户批准，也不自行启动模型或外部执行。',
  };
  return {
    title: displayAgentDescription(agent) ? '自定义 Agent' : agent.roleLabel || '自定义 Agent',
    summary: displayAgentDescription(agent) || '请在职责中说明该 Agent 的工作目标。',
    scope: `当前负责 ${ownedCards} 张业务卡。直属上级只决定组织归属，不额外授予数据权限。`,
  };
}

function AgentLifecycleControls({ input, label, danger, busy, blocked, canConfirm = true, onConfirm, onClose }) {
  const [failure, setFailure] = useState(null);
  const submit = async (check = false) => {
    const attempt = failure?.input ?? input;
    const completed = await onConfirm(attempt, (message, state) => setFailure({ input: attempt, message, state }), check);
    if (completed) onClose();
  };
  return <>
    {failure && <p className="notice notice-error" role="alert">{failure.message}</p>}
    <div className="agent-management-actions">
      {failure?.state === 'check'
        ? <button className="button button-primary" type="button" disabled={busy || blocked} onClick={() => { void submit(true); }}>核对原回执</button>
        : <button className={`button ${danger ? 'button-danger' : 'button-primary'}`} type="button"
          disabled={busy || blocked || failure?.state === 'refresh' || (!canConfirm && failure?.state !== 'retry')} onClick={() => { void submit(); }}>
          {failure?.state === 'retry' ? '重试原确认' : label}
        </button>}
      <button className="button" type="button" disabled={busy} onClick={onClose}>关闭预览</button>
    </div>
  </>;
}

function AgentReactivationPanel({ agent, role, sameName, hidden, busy, blocked, onPreview, onReactivate, renderHistory }) {
  const [preview, setPreview] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const loadPreview = async () => {
    const next = await onPreview?.(agent.id);
    if (next) setPreview(next);
  };
  const identity = sameName ? `${agent.name} 重新启用 · ${agent.projectName || '全局'} · ${agent.id}` : `${agent.name} 重新启用`;
  return <section className="agent-retirement-preview" aria-label={identity} hidden={hidden}>
    <h4>{agent.name} · {agent.archivedAt ? '已归档' : '当前停用'}</h4>
    {agent.archivedAt && <p>归档于 <time dateTime={agent.archivedAt}>{formatLocalDateTime(agent.archivedAt)}</time></p>}
    <p>{agent.projectName || '全局'} · 上级：{agent.managerId || '无'} · 岗位：{role} · 技能：{(agent.skillIds ?? []).join('、') || '未设置'}</p>
    {sameName && <p>成员编号 <code>{agent.id}</code></p>}
    {renderHistory && <details onToggle={(event) => {
      if (event.target === event.currentTarget) setHistoryOpen(event.currentTarget.open);
    }}>
      <summary>查看历史交办</summary>
      {historyOpen && renderHistory(agent)}
    </details>}
    <div className="agent-management-actions"><button className="button" type="button" disabled={busy || blocked} onClick={() => { void loadPreview(); }}>预览重新启用</button></div>
    {preview && <>
      <p>此操作只把成员状态改为启用，不恢复之前的卡片、上级或权限，也不创建或启动任务。</p>
      <p>当前负责卡片：{preview.cards.length} 张；直属下级：{preview.reports.length} 人；未结束任务或待核对记录：{preview.blockers.length} 条。</p>
      <ul>{preview.cards.map((card) => <li key={card.id}>卡片：{card.title} · {card.projectName || '未绑定项目'}</li>)}
        {preview.reports.map((report) => <li key={report.id}>直属下级：{report.name} · {report.status}</li>)}
        {preview.blockers.map((item, index) => <li key={`${item.kind}-${item.id}-${index}`}>阻止项：{item.kind} · {item.id} · {item.status ?? ''}</li>)}</ul>
      {preview.blockers.length > 0 && <p role="alert">存在未结束任务或无效组织引用；当前不能重新启用。</p>}
      <details><summary>核验摘要</summary><code>{preview.previewDigest}</code></details>
      <AgentLifecycleControls key={preview.previewDigest} label="确认仅重新启用" busy={busy} blocked={blocked || !preview.reactivationAllowed}
        input={{ agentId: agent.id, expectedPreviewDigest: preview.previewDigest }} onConfirm={onReactivate} onClose={() => setPreview(null)} />
    </>}
  </section>;
}

export function ArchivedAgentRoster({ organizationCatalog, busy, blocked, onPreview, onReactivate, renderHistory }) {
  const [query, setQuery] = useState('');
  const inactiveAgents = organizationCatalog?.inactiveAgents ?? [];
  const nameCounts = new Map();
  const archivedMembers = inactiveAgents.map(agent => {
    nameCounts.set(agent.name, (nameCounts.get(agent.name) ?? 0) + 1);
    return { agent, ...memberRosterSummary(agent, organizationCatalog?.positions) };
  }).sort((left, right) => (right.agent.archivedAt ?? '').localeCompare(left.agent.archivedAt ?? ''));
  const needle = query.trim().toLocaleLowerCase();
  const matches = archivedMembers.filter(({ agent, role, scope }) => !needle
    || agent.id.toLocaleLowerCase() === needle
    || [agent.name, role, scope].some(value => value.toLocaleLowerCase().includes(needle)));
  return <details className="agent-profile-advanced agent-archived-roster" aria-label="已归档或已停用成员恢复" open>
    <summary>已归档 / 已停用 Agent</summary>
    <p>重新启用只恢复成员状态；当前卡片责任、上下级关系、配置声明、任务和授权保持原样。</p>
    <label className="archive-list-search">查找已归档或已停用成员
      <input type="search" placeholder="姓名、岗位、项目或完整成员编号" value={query}
        onChange={event => setQuery(event.target.value)} />
    </label>
    {needle && <p role="status">{matches.length
      ? `匹配 ${matches.length} 位归档或停用成员` : '没有匹配的归档或停用成员。'}</p>}
    {archivedMembers.length === 0 && <p className="empty">暂无已归档或已停用的 Agent。</p>}
    {archivedMembers.length > 0 && matches.length === 0 && <p className="empty">没有匹配的归档或停用成员。</p>}
    {archivedMembers.map(({ agent, role }) => <AgentReactivationPanel key={agent.id} agent={agent} role={role}
      hidden={!matches.some(match => match.agent.id === agent.id)} sameName={nameCounts.get(agent.name) > 1} busy={busy} blocked={blocked}
      onPreview={onPreview} onReactivate={onReactivate} renderHistory={renderHistory} />)}
  </details>;
}

function AgentCanvasReturn({ context, busy }) {
  return <div className="agent-canvas-return">
    <button className="button" type="button" disabled={busy} aria-disabled={context.blocked || undefined} onClick={context.onReturn}>
      <span aria-hidden="true">←</span> 返回关系画布
    </button>
    <span>{context.blocked ? '先保存或取消当前编辑，再返回画布。' : `来自关系画布 · ${context.name}`}</span>
  </div>;
}

function showEditorHeading(heading) {
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: 'start' });
}

export function AgentManagement({ agents, teamProposalAgents = agents, initialTeamProposal, cards, organizationCatalog, draft, modelDraftStatus, busy, editSaveStatus, editConflictFields, onCheckEdit, retirementBlocked = false, previewHierarchy = false, archiveBindingId = null, archiveLocation = null, archiveReadStatus = 'ready', onRetryArchiveLocation, onOpenArchiveSettings, onOpenAgentArchive, renderCreationAssistant, renderExistingAgentSettings, onSelectCard, onDraftChange, onStartCreate, onStartEdit, onCancel, onSave, onPreviewAgentRetirement, onRetireAgent, onPreviewAgentReactivation, onReactivateAgent, onListAgentProfileVersions, onGetAgentProfileVersion, onOrganizationSuggestionEdit, onOrganizationSuggestionCreate, onOrganizationSuggestionTemporaryTask, onSavePosition, onSaveSkill, onCatalogDraftDirtyChange, onListPublicSkillSources, onPreviewPublicSkillSource, agentTemplateApi, canvasReturn, renderArchivedAgentHistory }) {
  const [creationOpen, setCreationOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [archiveRequestId, setArchiveRequestId] = useState(null);
  const [rosterQuery, setRosterQuery] = useState('');
  const [rosterScope, setRosterScope] = useState('');
  const createControl = useRef(null);
  const creationHeading = useRef(null);
  const assistantPanel = useRef(null);
  const assistantPanelId = useId();
  const returnControl = useRef(null);
  const previewControl = useRef(null);
  const templatePreviewControl = useRef(null);
  const previewHeading = useRef(null);
  const editorRegion = useRef(null);
  const editorHeading = useRef(null);
  const modelSettingsHeading = useRef(null);
  const modelSettingsDisclosure = useRef(null);
  const modelSettingsTitleId = useId();
  const editorWasOpen = useRef(false);
  const editControls = useRef(new Map());
  const rosterSearch = useRef(null);
  const memberSearch = rosterQuery.trim().toLocaleLowerCase();
  const rosterProjects = [...new Set(agents.map((agent) => agent.projectName).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, 'zh-CN'));
  const hasGlobalMembers = agents.some((agent) => !agent.projectName);
  const scopeAvailable = rosterScope === 'global' ? hasGlobalMembers : rosterProjects.some((project) => `project:${project}` === rosterScope);
  const hasModelSettings = Boolean(draft?.id && renderExistingAgentSettings);
  const activeScope = scopeAvailable ? rosterScope : '';
  const rosterFiltered = Boolean(memberSearch || activeScope);
  const nameCounts = new Map();
  const membersByIdentity = new Map();
  const membersById = new Map(agents.map((agent) => [agent.id, agent]));
  const memberRows = agents.map((agent) => {
    nameCounts.set(agent.name, (nameCounts.get(agent.name) ?? 0) + 1);
    const { role, scope } = memberRosterSummary(agent, organizationCatalog?.positions);
    const manager = membersById.get(agent.managerId);
    const managerName = manager?.name ?? (agent.managerId ? '上级配置不可用' : '无上级');
    const identity = JSON.stringify([agent.name, scope, role, managerName]);
    const matching = membersByIdentity.get(identity) ?? [];
    matching.push(agent.id);
    membersByIdentity.set(identity, matching);
    return { agent, role, scope, managerName, matching };
  });
  const shownAgents = memberRows.filter(({ agent, role, scope }) => {
    if (activeScope && activeScope !== (agent.projectName ? `project:${agent.projectName}` : 'global')) return false;
    if (!memberSearch) return true;
    return [agent.name, role, scope].some((value) => value.toLocaleLowerCase().includes(memberSearch));
  });
  const clearRoster = () => {
    setRosterQuery('');
    setRosterScope('');
    rosterSearch.current?.focus();
  };
  const rememberCreate = () => { returnControl.current = createControl.current; };
  const focusDraftSection = (disclosure, target) => {
    const section = editorRegion.current?.querySelector(disclosure);
    if (!section) return;
    section.open = true;
    showEditorHeading(section.querySelector(target));
  };
  const focusSkillCatalog = () => {
    const catalog = organizationCatalogRef.current;
    if (!catalog) return;
    catalog.open = true;
    showEditorHeading(catalog.querySelector('[aria-label="技能配置"] h4'));
  };
  const cancelPreview = () => {
    setPresetSelection(null);
    const source = previewControl.current;
    const collapsed = source?.isConnected ? source.closest('details:not([open])') : null;
    (collapsed?.querySelector('summary') ?? (source?.isConnected ? source : createControl.current))?.focus();
  };
  const teamCardProjectNames = [...new Set(cards.map((card) => card.projectName).filter(Boolean))].sort();
  const proposalRoster = [...teamProposalAgents.filter((agent) => agent.status !== 'enabled' && !agents.some((live) => live.id === agent.id)), ...agents];
  const inactiveAgents = organizationCatalog?.inactiveAgents ?? [];
  const suggestionAgents = [...new Map([...agents, ...inactiveAgents].map((agent) => [agent.id, agent])).values()];
  const teamProjectNames = [...new Set([...cards.map((card) => card.projectName), ...proposalRoster.map((agent) => agent.projectName)].filter(Boolean))].sort();
  const [teamTemplateId, setTeamTemplateId] = useState(initialTeamProposal?.templateId ?? 'software-build');
  const [teamProjectName, setTeamProjectName] = useState(() => initialTeamProposal?.projectName ?? (teamCardProjectNames.length === 1 ? teamCardProjectNames[0] : teamProjectNames.length === 1 ? teamProjectNames[0] : ''));
  const [teamGoal, setTeamGoal] = useState(initialTeamProposal?.goal ?? '');
  const [teamProposalOpen, setTeamProposalOpen] = useState(Boolean(initialTeamProposal));
  const [teamDraftNotice, setTeamDraftNotice] = useState('');
  const teamProposalRef = useRef(null);
  useEffect(() => {
    if (!initialTeamProposal) return;
    setTeamTemplateId(initialTeamProposal.templateId);
    setTeamProjectName(initialTeamProposal.projectName);
    setTeamGoal(initialTeamProposal.goal);
    setTeamProposalOpen(true);
    setTeamDraftNotice('');
    const summary = teamProposalRef.current?.querySelector(':scope > summary');
    summary?.focus({ preventScroll: true });
    summary?.scrollIntoView?.({ block: 'nearest' });
  }, [initialTeamProposal]);
  const [catalogDraft, setCatalogDraft] = useState(null);
  const [catalogSaving, setCatalogSaving] = useState(false);
  const [catalogSaveError, setCatalogSaveError] = useState('');
  const [skillSearch, setSkillSearch] = useState('');
  const [skillStatus, setSkillStatus] = useState('');
  const organizationCatalogRef = useRef(null);
  const catalogNameField = useRef(null);
  const catalogOpeningControl = useRef(null);
  const [readingSkillFile, setReadingSkillFile] = useState(false);
  const [skillError, setSkillError] = useState('');
  const [presetImport, setPresetImport] = useState(null);
  const presetReading = presetImport?.status === 'reading';
  const importingSkill = readingSkillFile || presetReading;
  const presetReadController = useRef(null);
  const presetFileControl = useRef(null);
  const [presetSelection, setPresetSelection] = useState(null);
  const [draftPresetOrigin, setDraftPresetOrigin] = useState(null);
  const presetPreview = presetSelection?.profile;
  const [templateBusy, setTemplateBusy] = useState(false);
  const skillImportSequence = useRef(0);
  const [publicSkillSources, setPublicSkillSources] = useState([]);
  const [publicSkillUrl, setPublicSkillUrl] = useState('');
  const [publicSkillPreview, setPublicSkillPreview] = useState(null);
  const [publicSkillError, setPublicSkillError] = useState('');
  const [publicSkillBusy, setPublicSkillBusy] = useState(false);
  const hasArchiveBinding = Boolean(archiveLocation?.root && archiveBindingId);
  const archiveIdentityValid = hasArchiveBinding && archiveLocation.identityValid === true;
  const archiveLocationMessage = {
    loading: '正在检查档案位置…',
    failed: '档案位置读取失败。可在此处重试。',
    timeout: '档案位置读取超时。可在此处重试。',
    unavailable: '当前宿主无法检查档案位置。',
  }[archiveReadStatus] ?? (archiveIdentityValid ? '' : archiveBindingId ? '暂无法确认档案目录可用。' : '当前未绑定协作档案。');
  const savedAgent = draft?.id ? agents.find((agent) => agent.id === draft.id) : null;
  const canEditCatalog = organizationCatalog && typeof onSavePosition === 'function' && typeof onSaveSkill === 'function';
  const catalogSkills = organizationCatalog?.skills ?? [];
  const visibleCatalogSkills = catalogSkills.filter((skill) => matchesSkillCatalog(skill, skillSearch, skillStatus));
  const presetSkillNames = draft?.id === null ? draftPresetOrigin?.skillNames ?? [] : [];
  const pendingPresetSkills = presetSkillNames.filter(name => !catalogSkills.some(skill => skill.name === name
    && skill.catalog?.status !== 'disabled' && draft.skillIds?.includes(skill.id)));
  useEffect(() => {
    if (presetSelection && presetSelection.focusPreview !== false) showEditorHeading(previewHeading.current);
  }, [presetSelection]);
  useEffect(() => {
    if (creationOpen && !draft) creationHeading.current?.focus();
  }, [creationOpen, Boolean(draft)]);
  useEffect(() => {
    if (assistantOpen) assistantPanel.current?.querySelector('h3')?.focus();
  }, [assistantOpen]);
  const editorOpen = Boolean(draft);
  useEffect(() => {
    if (editorOpen && !editorWasOpen.current) {
      editorRegion.current?.querySelector('[data-member-name]')?.focus();
    } else if (!editorOpen && editorWasOpen.current) {
      if (busy) return;
      const editingMember = typeof returnControl.current === 'string';
      const source = editingMember ? editControls.current.get(returnControl.current) : returnControl.current;
      const fallback = editingMember ? rosterSearch.current : null;
      (source?.isConnected ? source : fallback ?? createControl.current)?.focus();
      returnControl.current = null;
    }
    editorWasOpen.current = editorOpen;
  }, [editorOpen, busy]);
  useEffect(() => {
    if (!draft || draft.id) setDraftPresetOrigin(null);
  }, [draft?.id]);
  useEffect(() => () => { skillImportSequence.current += 1; }, []);
  useEffect(() => () => { presetReadController.current?.abort(); presetReadController.current = null; }, []);
  useEffect(() => {
    let active = true;
    if (typeof onListPublicSkillSources === 'function') onListPublicSkillSources().then((items) => {
      if (active && Array.isArray(items)) setPublicSkillSources(items);
    }).catch(() => { if (active) setPublicSkillSources([]); });
    return () => { active = false; };
  }, [onListPublicSkillSources]);
  const catalogEditorOpen = Boolean(catalogDraft);
  useEffect(() => {
    if (catalogEditorOpen) {
      catalogNameField.current?.focus();
    } else if (catalogOpeningControl.current) {
      const source = catalogOpeningControl.current;
      const collapsed = source.closest('details:not([open])');
      const fallback = organizationCatalogRef.current?.querySelector('summary');
      const target = source.isConnected ? (collapsed?.querySelector('summary') ?? source) : fallback;
      (target?.disabled ? fallback : target)?.focus();
      catalogOpeningControl.current = null;
    }
  }, [catalogEditorOpen]);
  useEffect(() => { onCatalogDraftDirtyChange?.(catalogEditorOpen); }, [catalogEditorOpen, onCatalogDraftDirtyChange]);
  useEffect(() => () => { onCatalogDraftDirtyChange?.(false); }, [onCatalogDraftDirtyChange]);

  const openCatalogDraft = (next, control) => {
    if (catalogDraft) return;
    catalogOpeningControl.current = control;
    setCatalogSaveError('');
    setCatalogDraft(next);
  };

  const closeCatalogDraft = () => {
    const editor = catalogNameField.current?.closest('fieldset');
    const active = editor?.ownerDocument.activeElement;
    if (editor && active !== editor.ownerDocument.body && !editor.contains(active)) catalogOpeningControl.current = null;
    setCatalogDraft(null);
  };

  const saveCatalogDraft = async () => {
    if (busy || !catalogDraft?.name?.trim()) return;
    const save = catalogDraft.kind === 'position' ? onSavePosition : onSaveSkill;
    if (typeof save !== 'function') return;
    const { kind, ...input } = catalogDraft;
    setCatalogSaveError('');
    setCatalogSaving(true);
    try {
      const saved = await save({ ...input, name: input.name.trim(), description: input.description ?? '', isTemplate: input.isTemplate === true }, setCatalogSaveError);
      if (saved === true) closeCatalogDraft();
    } finally {
      setCatalogSaving(false);
    }
  };

  const importSkill = async (event) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setSkillError('');
    if (file.size > 100_000) { setSkillError('请选择小于 100 KB 的技能文件。'); return; }
    const sequence = ++skillImportSequence.current;
    setReadingSkillFile(true);
    try {
      const { agentDraftFromSkillFile } = await import('./agent-skill-file.mjs');
      const imported = agentDraftFromSkillFile(await file.text());
      const initial = imported.license
        ? { ...imported, instructions: `${imported.instructions}\n\n许可证元数据：${imported.license}` }
        : imported;
      if (initial.instructions.length > 20000) throw new Error('技能正文及许可元数据超出指令字段的 20,000 字符上限。');
      if (sequence !== skillImportSequence.current) return;
      if (onStartCreate(initial)) { setCreationOpen(false); setAssistantOpen(false); }
    } catch (error) {
      if (sequence === skillImportSequence.current) setSkillError(error.message || '读取技能文件失败。');
    } finally {
      if (sequence === skillImportSequence.current) setReadingSkillFile(false);
    }
  };
  const previewPublicSkill = async (url = publicSkillUrl) => {
    if (typeof onPreviewPublicSkillSource !== 'function' || publicSkillBusy) return;
    setPublicSkillError(''); setPublicSkillPreview(null); setPublicSkillBusy(true);
    try {
      const source = await onPreviewPublicSkillSource(url);
      const { agentDraftPreviewFromPublicSkillSource } = await import('./agent-skill-file.mjs');
      setPublicSkillPreview(agentDraftPreviewFromPublicSkillSource(source));
      setPublicSkillUrl(source.sourceUrl);
    } catch (error) { setPublicSkillError(error.message || '获取公开技能文本失败。'); }
    finally { setPublicSkillBusy(false); }
  };
  const stopPresetRead = (restoreFocus = false) => {
    const controller = presetReadController.current;
    if (!controller) return;
    presetReadController.current = null;
    controller.abort();
    setPresetImport({ status: 'stopped' });
    if (restoreFocus) {
      const input = presetFileControl.current;
      (input?.disabled ? input.closest('details')?.querySelector('summary') : input)?.focus();
    }
  };
  const importPreset = async (event) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    presetReadController.current?.abort();
    presetReadController.current = null;
    if (file.size > 64 * 1024) {
      setPresetImport({ status: 'error', message: '配置包超过 64 KiB。请选择大小符合要求的 JSON 文件。' });
      return;
    }
    const controller = new AbortController();
    presetReadController.current = controller;
    setPresetImport({ status: 'reading' });
    try {
      const text = await readWithDeadline(() => file.text(), controller).catch((error) => {
        if (error.name === 'TimeoutError') throw new Error('读取配置包超过 15 秒。请重新选择文件。');
        throw new Error('无法读取配置包。请确认文件仍可访问后重新选择。');
      });
      if (presetReadController.current !== controller) return;
      const profile = agentPresetProfileFromFile(text);
      previewControl.current = input;
      setPresetSelection({ profile, origin: { kind: 'file', filename: file.name }, focusPreview: input.ownerDocument?.activeElement === input });
      setPresetImport(null);
    } catch (error) {
      if (presetReadController.current === controller) setPresetImport({ status: 'error', message: error.message });
    } finally {
      if (presetReadController.current === controller) presetReadController.current = null;
    }
  };
  // Resolve skills against the current catalogue again before creating a draft.
  let presetDraftPreview = null;
  let presetDraftError = '';
  if (presetPreview) {
    try { presetDraftPreview = agentDraftPreviewFromPresetFile(JSON.stringify({ schemaVersion: 1, type: 'agent-preset', profile: presetPreview }), suggestionAgents, organizationCatalog?.skills, { allowManualSelection: true }); }
    catch (error) { presetDraftError = error.message; }
  }
  return <section className="agent-management" aria-label="Agent 管理">
    <style>{AGENT_DESKTOP_LAYOUT_CSS}</style>
    <div className="section-title agent-desktop-heading"><div><h3>Agent 列表</h3><p className="agent-desk-context">查看成员的岗位、工作范围和卡片分工。岗位和归属不等于任务权限。</p></div><span className="agent-desk-count">{agents.length} 位成员</span>{!draft && <button ref={createControl} className="button button-primary" type="button" aria-expanded={previewHierarchy ? creationOpen : undefined} aria-controls={previewHierarchy ? 'agent-desktop-create' : undefined} onClick={() => { rememberCreate(); if (previewHierarchy) { setAssistantOpen(false); setCreationOpen(!creationOpen); if (creationOpen) { setPresetSelection(null); setPresetImport(null); } } else onStartCreate(); }} disabled={busy || importingSkill || templateBusy}>新增 Agent</button>}</div>
    {!draft && canvasReturn && <AgentCanvasReturn context={canvasReturn} busy={busy} />}
    {draft && <section ref={editorRegion} className="agent-management-editor" aria-label={draft.id === null ? '新增 Agent' : `编辑 ${draft.name}`}>
      {canvasReturn && <AgentCanvasReturn context={canvasReturn} busy={busy} />}
      <div className="agent-management-editor-heading"><h4 ref={editorHeading} tabIndex={-1}>{draft.id === null ? '新增 Agent' : '编辑 Agent'}</h4>{(modelDraftStatus || agentManagementDraftDirty(draft, agents)) && <span className="agent-management-dirty">未保存</span>}</div>
      {draft.id === null && draftPresetOrigin && <section className="agent-preset-draft-review" aria-label="配置包草稿核对">
        <PresetOrigin origin={draftPresetOrigin} />
        {presetSkillNames.length > 0 && <p role="status">
          配置包引用 {presetSkillNames.length} 项技能，已选 {presetSkillNames.length - pendingPresetSkills.length} 项。
          {pendingPresetSkills.length > 0 && <small>未选择：{pendingPresetSkills.join('、')}</small>}
        </p>}
        {presetSkillNames.length > 0 && <div className="button-row">
          <button className="button" type="button"
            onClick={() => focusDraftSection('.agent-desktop-organization', '.agent-profile-skills')}>核对技能</button>
          {pendingPresetSkills.length > 0 && canEditCatalog && <button className="button" type="button"
            onClick={focusSkillCatalog}>前往技能目录</button>}
        </div>}
      </section>}
      <AgentFields draft={draft} agents={agents} cards={cards} organizationCatalog={organizationCatalog} modelDraftStatus={modelDraftStatus}
        roleSettings={draft.id ? <AgentRoleSettings agent={{ ...draft, roleLabel: savedAgent?.roleLabel }} cards={cards} /> : null}
        onGoToModelSettings={hasModelSettings ? () => {
          modelSettingsDisclosure.current.open = true;
          showEditorHeading(modelSettingsHeading.current);
        } : undefined}
        busy={busy} editSaveStatus={editSaveStatus} editConflictFields={editConflictFields} onCheckEdit={onCheckEdit} retirementBlocked={retirementBlocked} previewHierarchy={previewHierarchy} archiveBindingId={archiveBindingId} archiveIdentityValid={archiveIdentityValid} archiveLocationMessage={archiveLocationMessage} archiveReading={archiveReadStatus === 'loading'} onRetryArchiveLocation={onRetryArchiveLocation} onOpenArchiveSettings={onOpenArchiveSettings} onDraftChange={onDraftChange} onCancel={onCancel} onSave={onSave} onPreviewAgentRetirement={onPreviewAgentRetirement} onRetireAgent={onRetireAgent} archivePreviewRequested={archiveRequestId === draft.id} onArchivePreviewRequestHandled={() => setArchiveRequestId(null)} onListAgentProfileVersions={onListAgentProfileVersions} onGetAgentProfileVersion={onGetAgentProfileVersion} />
      {draft.id && draft.id !== DEFAULT_CEO_AGENT_ID && savedAgent && typeof agentTemplateApi?.previewAgentTemplate === 'function' &&
        <AgentTemplateRevision key={draft.id} api={agentTemplateApi} draft={draft} savedAgent={savedAgent}
          busy={busy || Boolean(editSaveStatus) || Boolean(modelDraftStatus)}
          skills={organizationCatalog?.skills} onDraftChange={onDraftChange} />}
      {hasModelSettings && <details ref={modelSettingsDisclosure} className="agent-profile-advanced">
        <summary>模型设置{modelDraftStatus && <small> · 有待处理的模型更改</small>}</summary>
        <section className="agent-model-settings" aria-labelledby={modelSettingsTitleId}>
          <h4 ref={modelSettingsHeading} id={modelSettingsTitleId} tabIndex={-1}>模型设置</h4>
          {renderExistingAgentSettings(draft)}
          <button className="text-link agent-draft-return" type="button" onClick={() => showEditorHeading(editorHeading.current)}>返回成员资料</button>
        </section>
      </details>}
    </section>}
    {!draft && previewHierarchy && creationOpen && <div id="agent-desktop-create" className="agent-creation-options agent-desktop-create" aria-label="选择 Agent 创建方式" onClickCapture={(event) => {
      const button = event.target.closest('button');
      if (button?.getAttribute('aria-label')?.startsWith('预览模板：') || button?.textContent?.trim().startsWith('预览 v')) templatePreviewControl.current = button;
    }}>
      <header className="agent-desk-create-heading"><h4 ref={creationHeading} tabIndex={-1}>选择创建方式</h4><p>从空白、模板或配置包开始。预览与草稿都不会授予权限。</p></header>
      <div className="agent-desktop-create-actions">
        <button className="button" type="button" disabled={busy || importingSkill || templateBusy} onClick={() => { rememberCreate(); onStartCreate(); }}>空白创建</button>
        {renderCreationAssistant && <button className="button" type="button" aria-expanded={assistantOpen} aria-controls={assistantPanelId}
          disabled={busy || importingSkill || templateBusy} onClick={() => setAssistantOpen(!assistantOpen)}>Agent 创建助手</button>}
      </div>
      {renderCreationAssistant && <div id={assistantPanelId} ref={assistantPanel} className="agent-desktop-create-assistant" hidden={!assistantOpen}>
        {assistantOpen && renderCreationAssistant({
          agents, cards,
          onStartCreate: (initial) => {
            if (onStartCreate(initial) === false) return;
            rememberCreate();
            setAssistantOpen(false);
            setCreationOpen(false);
          },
          onStartEdit: (agent) => {
            if (onStartEdit(agent) === false) return;
            returnControl.current = agent.id;
            setAssistantOpen(false);
            setCreationOpen(false);
          },
        })}
      </div>}
      <StaffingProposalPanel api={agentTemplateApi} skills={organizationCatalog?.skills} busy={busy || importingSkill || templateBusy} onDraft={(proposal) => {
        const imported = agentDraftPreviewFromPresetFile(JSON.stringify({schemaVersion:1,type:'agent-preset',profile:proposal.profile}),suggestionAgents,organizationCatalog?.skills);
        const opened = onStartCreate({...imported.draft,projectName:proposal.projectName});
        if (opened) setDraftPresetOrigin({ kind: proposal.selected?.source?.kind,
          templateId: proposal.selected?.templateId, version: proposal.selected?.version,
          digest: proposal.selected?.digest, skillNames: imported.profile.skills });
        return opened;
      }} />
      <AgentTemplateCatalog api={agentTemplateApi} profile={presetPreview} busy={busy || importingSkill} onBusyChange={setTemplateBusy} onPreview={(profile, origin) => {
        setSkillError('');
        setPresetImport(null);
        const previewProfile = agentPresetProfileFromFile(JSON.stringify({ schemaVersion: 1, type: 'agent-preset', profile }));
        const source = templatePreviewControl.current;
        previewControl.current = source;
        const owner = source?.ownerDocument;
        const focusPreview = !owner || owner.activeElement === source || owner.activeElement === owner.body;
        setPresetSelection((previous) => ({ profile: previewProfile, origin, focusPreview,
          comparedWith: origin?.templateId && previous?.origin?.templateId === origin.templateId && previous.origin.version !== origin.version
            ? { version: previous.origin.version, profile: previous.profile } : null }));
        setAssistantOpen(false);
      }} />
      <details className="agent-desktop-skill-import agent-preset-import"><summary onClick={(event) => {
        if (event.currentTarget.parentElement.open) stopPresetRead();
      }}>导入已有配置</summary>
        <label className="agent-skill-import">选择 Agent 配置包<input ref={presetFileControl} type="file" accept=".json,application/json" disabled={busy || readingSkillFile || templateBusy} onChange={importPreset} /></label>
        <div className="button-row agent-preset-read-feedback">
          <p role="status">{presetReading ? '正在读取配置包…' : presetImport?.status === 'stopped'
            ? `已停止等待读取。${presetPreview ? '上一次预览仍可使用。' : '可重新选择文件。'}` : ''}</p>
          {presetReading && <button className="button" type="button" onClick={() => stopPresetRead(true)}>停止等待读取</button>}
        </div>
        {presetImport?.status === 'error' && <p className="notice notice-error" role="alert">{presetImport.message}{presetPreview && ' 上一次预览仍可使用。'}</p>}
      </details>
      {skillError && <p className="notice notice-error" role="alert">{skillError}</p>}
      {presetPreview && <section className="agent-recommendation agent-preset-preview" aria-label="Agent 配置包预览">
        <header className="agent-preset-preview-heading">
          <h4 ref={previewHeading} tabIndex={-1}>{presetPreview.name}</h4>
          <div className="agent-desktop-create-actions">
            <button className="button button-primary" type="button" disabled={busy || importingSkill || templateBusy || !presetDraftPreview} onClick={() => {
              rememberCreate();
              const { templateId, version, digest } = presetSelection.origin ?? {};
              const templateSource = { templateId, version, digest };
              if (onStartCreate({ ...presetDraftPreview.draft,
                ...(validAgentTemplateSource(templateSource) && { templateSource }) })) {
                setDraftPresetOrigin({ ...presetSelection.origin, skillNames: presetDraftPreview.profile.skills });
                setPresetSelection(null); setPresetImport(null); setCreationOpen(false); setAssistantOpen(false);
              }
            }}>{presetDraftPreview?.requiresSkillSelection ? '填入草稿，手动选技能' : '填入可编辑的 Agent 草稿'}</button>
            <button className="button" type="button" disabled={busy || importingSkill || templateBusy} onClick={cancelPreview}>取消预览</button>
          </div>
        </header>
        {presetDraftError && <p className="notice notice-error" role="alert">{presetDraftError}</p>}
        <p>{presetPreview.description}</p>
        <PresetOrigin origin={presetSelection.origin} />
        {presetSelection.comparedWith && <PresetVersionChanges profile={presetPreview} previous={presetSelection.comparedWith} />}
        {presetDraftPreview && presetDraftPreview.draft.name !== presetPreview.name && <p>草稿名称 · <b>{presetDraftPreview.draft.name}</b>（与现有成员同名，已加上新建标记，可在草稿中改名）</p>}
        <p>交付内容：{presetPreview.deliverables || '未填写'}</p>
        {presetDraftPreview?.requiresSkillSelection && <p>匹配到的技能超过 {MAX_AGENT_SKILLS} 项。草稿会保留配置文字，技能初始留空，可手动选择最多 {MAX_AGENT_SKILLS} 项。</p>}
        <PresetSkillReferences names={presetPreview.skills} skills={organizationCatalog?.skills} requiresSkillSelection={presetDraftPreview?.requiresSkillSelection} />
        <details><summary>查看完整指令</summary><pre className="agent-skill-public-preview">{presetPreview.instructions}</pre></details>
        <p>模板会带入名称、职责、交付要求、指令和技能名称。项目归属、上级、模型供应方、工作区、权限和历史记录保留在本机。模板中的技能只有在本机找到后才可选择。导入配置后请检查内容并手动保存为成员。模型设置仍在 DSH 管理，保存成员不会启动 Agent；模型是否可连接需单独确认。</p>
      </section>}
      <details className="agent-desktop-skill-import"><summary>更多创建与技能工具</summary>
      <details className="agent-desktop-skill-import"><summary>导入技能文件</summary><label className="agent-skill-import">选择 Markdown 技能文件<input type="file" accept=".md,text/markdown" disabled={busy || importingSkill || templateBusy} onChange={importSkill} /></label></details>
      {typeof onPreviewPublicSkillSource === 'function' && <details className="agent-skill-public-catalog">
        <summary>查看公开技能（来自 GitHub）</summary>
        <p>来源文本是不可信数据，只作内容预览；预览不会执行脚本或授予工具、资料权限。填入 Agent 草稿后还需你检查并手动保存。</p>
        {publicSkillSources.map((source) => <div className="agent-organization-catalog-row" key={source.url}><span><b>{source.name}</b><small>{source.description}</small></span><button className="button" type="button" disabled={busy || publicSkillBusy} onClick={() => { setPublicSkillUrl(source.url); void previewPublicSkill(source.url); }}>预览草稿</button></div>)}
        <label>公开 GitHub SKILL.md Blob URL<input type="url" value={publicSkillUrl} maxLength={2048} disabled={busy || publicSkillBusy} placeholder="https://github.com/owner/repo/blob/main/path/SKILL.md" onChange={(event) => { setPublicSkillUrl(event.target.value); setPublicSkillPreview(null); }} /></label>
        <button className="button" type="button" disabled={busy || publicSkillBusy || !publicSkillUrl.trim()} onClick={() => { void previewPublicSkill(); }}>{publicSkillBusy ? '正在安全读取…' : '读取并预览'}</button>
        {publicSkillError && <p className="notice notice-error" role="alert">{publicSkillError}</p>}
        {publicSkillPreview && <section aria-label="公开技能文本预览">
          <p>来源：<a href={publicSkillPreview.sourceUrl} target="_blank" rel="noreferrer">{publicSkillPreview.sourceUrl}</a></p>
          <p>版本指纹（SHA-256）：<code>{publicSkillPreview.fingerprint}</code></p>
          {publicSkillPreview.draft.license && <p>许可证元数据：{publicSkillPreview.draft.license}{publicSkillPreview.licenseSourceUrl && <> · 许可文件：<a href={publicSkillPreview.licenseSourceUrl} target="_blank" rel="noreferrer">{publicSkillPreview.licenseSourceUrl}</a></>}</p>}
          <details><summary>查看完整文本（{publicSkillPreview.text.length} 字符）</summary><pre className="agent-skill-public-preview">{publicSkillPreview.text}</pre></details>
          <button className="button button-primary" type="button" disabled={busy || importingSkill || templateBusy} onClick={() => {
            if (onStartCreate(publicSkillPreview.draft)) { setPublicSkillPreview(null); setCreationOpen(false); setAssistantOpen(false); }
          }}>填入可编辑的 Agent 草稿</button>
          {canEditCatalog && <button className="button" type="button" disabled={busy || catalogEditorOpen} onClick={(event) => {
            const { draft: source, sourceUrl, normalizedUrl, fingerprint } = publicSkillPreview;
            const revision = /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/([a-f0-9]{40})\//i.exec(normalizedUrl)?.[1];
            openCatalogDraft(skillCatalogDraft({
              name: source.name, description: source.description,
              catalog: {
                status: 'active', sourceKind: 'reference', sourceUrl, fingerprint,
                ...(revision ? { version: revision } : {}),
                ...(source.license ? { license: source.license } : {}),
              },
            }), event.currentTarget);
            if (organizationCatalogRef.current) organizationCatalogRef.current.open = true;
          }}>登记为技能目录草稿</button>}
        </section>}
      </details>}
      <details className="agent-desktop-skill-import"><summary>快捷模板</summary><div className="agent-template-options" aria-label="手动创建模板">{AGENT_TEMPLATES.map((template) => <button className="button" key={template.key} type="button" disabled={busy} onClick={() => { rememberCreate(); if (onStartCreate(agentCreationDraft(template, agents))) setCreationOpen(false); }}>{template.key === 'project-management' ? '项目管理' : '协作档案'}</button>)}</div></details>
      </details>
    </div>}
    {agents.length > 0 && <div className="agent-roster-search" role="group" aria-label="成员筛选">
      <label>查找成员 <input ref={rosterSearch} type="search" value={rosterQuery}
        placeholder="姓名、岗位或工作范围" onChange={(event) => setRosterQuery(event.target.value)} /></label>
      {rosterProjects.length + Number(hasGlobalMembers) > 1 && <label>工作范围 <select value={activeScope} onChange={(event) => setRosterScope(event.target.value)}>
        <option value="">全部范围</option>
        {hasGlobalMembers && <option value="global">全局（未绑定项目）</option>}
        {rosterProjects.map((project) => <option value={`project:${project}`} key={project}>{project}</option>)}
      </select></label>}
      {(rosterQuery || activeScope) && <button className="button" type="button" onClick={clearRoster}>清除筛选</button>}
      <small role="status">{rosterFiltered ? `匹配 ${shownAgents.length} 位成员` : ''}</small>
    </div>}
    {shownAgents.length ? <div className="agent-management-grid agent-desktop-roster">{shownAgents.map(({ agent, role, scope, managerName, matching }) => {
      const directCards = cards.filter((card) => card.responsibleAgentId === agent.id);
      const cardContexts = cardSelectionContexts(directCards);
      const duty = displayAgentDescription(agent);
      let number = '';
      if (matching.length > 1) {
        const suffix = agent.id.slice(-8);
        number = matching.some((id) => id !== agent.id && id.endsWith(suffix)) ? `编号 ${agent.id}` : `编号末尾 ${suffix}`;
      }
      const identity = nameCounts.get(agent.name) > 1 ? [agent.name, scope, role, `上级 ${managerName}`, number].filter(Boolean).join('，') : agent.name;
      return <article className={`agent-management-card agent-desktop-member${agent.status === 'enabled' ? ' is-enabled' : ' is-disabled'}`} key={agent.id}>
        <div className="agent-management-summary">
          <div className="agent-management-name-row"><b title={agent.name}>{agent.name}</b><span className={`agent-management-status${agent.status === 'enabled' ? ' is-enabled' : ''}`}>{agent.status === 'enabled' ? '已启用' : '已停用'}</span></div>
          {number && <small className="agent-desk-member-number">{number}</small>}
          <dl className="agent-desk-member-meta">
            <div><dt>岗位</dt><dd>{role}</dd></div>
            <div><dt>范围</dt><dd>{scope}</dd></div>
            <div><dt>上级</dt><dd>{managerName}</dd></div>
          </dl>
          {duty && <span className="agent-desktop-duty">{duty}</span>}
        </div>
        <footer className="agent-desktop-member-actions">
          {directCards.length > 0 ? <details className="agent-management-cards">
            <summary aria-label={`查看负责的 ${directCards.length} 张卡：${identity}`}>查看负责的 {directCards.length} 张卡</summary>
            <ul>{directCards.map((card) => {
              const context = cardContexts.get(card.id);
              return <li key={card.id}><button className="agent-management-card-link" type="button" disabled={busy}
                onClick={(event) => onSelectCard(card, event.currentTarget)}>
                {card.title}{context && <small>{context}</small>}
              </button></li>;
            })}</ul>
          </details> : <span className="agent-desk-card-empty">暂无负责卡片</span>}
          <div className="agent-desktop-member-buttons">
            <button ref={(node) => { if (node) editControls.current.set(agent.id, node); else editControls.current.delete(agent.id); }} className="button" type="button" aria-label={`继续配置成员：${identity}`} disabled={busy || importingSkill || templateBusy} onClick={() => {
              if (onStartEdit(agent) !== false) returnControl.current = agent.id;
            }}>继续配置</button>
            {agent.status === 'enabled' && agent.id !== DEFAULT_CEO_AGENT_ID && onPreviewAgentRetirement && onRetireAgent && <button className="button button-danger" type="button" aria-label={`归档 Agent：${identity}`} title="打开成员并自动预览任务与交接，再确认归档" disabled={busy || importingSkill || templateBusy} onClick={() => {
              if (onStartEdit(agent) !== false) { returnControl.current = agent.id; setArchiveRequestId(agent.id); }
            }}>归档 Agent</button>}
          </div>
        </footer>
      </article>;
    })}</div> : agents.length > 0
      ? <p className="empty">没有匹配的成员。可调整关键词或清除筛选。</p>
      : <p className="empty">还没有成员。可先用「新增 Agent」设置负责第一项工作的成员。</p>}
    <section className="agent-desk-tools" aria-label="团队与权限工具">
      <h4>团队与权限工具</h4>
    {onOpenAgentArchive ? <button className="button" type="button" onClick={onOpenAgentArchive}>查看归档</button>
      : onPreviewAgentReactivation && onReactivateAgent && organizationCatalog?.inactiveAgents?.length > 0 &&
        <ArchivedAgentRoster organizationCatalog={organizationCatalog} busy={busy} blocked={retirementBlocked}
          onPreview={onPreviewAgentReactivation} onReactivate={onReactivateAgent} renderHistory={renderArchivedAgentHistory} />}
    <details className="agent-management-info"><summary>档案与权限状态</summary><p aria-label="工作台档案绑定状态">{hasArchiveBinding ? <>档案目录：<code>{archiveLocation.root}</code> · {archiveIdentityValid ? '身份有效' : '身份无效，读取已锁定'}</> : archiveLocationMessage}</p><p aria-label="Agent 执行权限状态">下方目录是此 Agent 的读取声明；声明匹配有效绑定也不等于已授权，运行时仍由宿主按当前任务校验。新建、修改、删除声明待启用或审批，保存配置本身不会授予 Agent 权限。直属上级只表示组织关系；保存所选业务卡后，此 Agent 会成为这些卡片的负责人。</p></details>
    {previewHierarchy && organizationCatalog && <OrganizationSuggestionsPanel agents={suggestionAgents} cards={cards} organizationCatalog={organizationCatalog} busy={busy}
      onEditAgentDraft={onOrganizationSuggestionEdit} onCreateAgentDraft={onOrganizationSuggestionCreate} onPrepareTemporaryTask={onOrganizationSuggestionTemporaryTask} />}
    {previewHierarchy && <details className="agent-management-info" ref={teamProposalRef}
      open={teamProposalOpen} onToggle={(event) => setTeamProposalOpen(event.currentTarget.open)}>
      <summary>项目团队建议与补岗</summary>
      <TeamProposalBuilder agents={agents} proposalAgents={proposalRoster} busy={busy}
        projectNames={teamProjectNames} templateId={teamTemplateId} setTemplateId={setTeamTemplateId}
        projectName={teamProjectName} setProjectName={setTeamProjectName} goal={teamGoal} setGoal={setTeamGoal}
        draftNotice={teamDraftNotice} setDraftNotice={setTeamDraftNotice} onStartCreate={onStartCreate} />
    </details>}
    {canEditCatalog && <details className="agent-organization-catalog" ref={organizationCatalogRef}>
      <summary>岗位与技能配置</summary>
      <p>岗位和技能仅是任务说明，不授予模型、工具、档案或其他资料权限。样例只进入草稿，保存后才加入可选项。</p>
      <div className="agent-organization-catalog-grid">
        <section aria-label="岗位配置"><h4>岗位</h4>
          <button className="button agent-organization-sample" type="button" disabled={busy || catalogEditorOpen} title={catalogDraft ? '请先保存或放弃当前配置草稿' : undefined} onClick={(event) => openCatalogDraft({ kind: 'position', id: null, name: '', description: '', isTemplate: false }, event.currentTarget)}>新建岗位</button>
          {(organizationCatalog.positions ?? []).map((item) => <div className="agent-organization-catalog-row" key={item.id}><span><b>{item.name}</b><small>{item.description || '未填写说明'}{item.isTemplate ? ' · 模板' : ''}</small></span><button className="button" type="button" disabled={busy || catalogEditorOpen} title={catalogDraft ? '请先保存或放弃当前配置草稿' : undefined} aria-label={`编辑岗位 ${item.name}`} onClick={(event) => openCatalogDraft({ kind: 'position', id: item.id, name: item.name, description: item.description, isTemplate: item.isTemplate }, event.currentTarget)}>编辑</button></div>)}
          {(organizationCatalog.samplePositions ?? []).filter((item) => !(organizationCatalog.positions ?? []).some((saved) => saved.name === item.name)).map((item, index) => <button className="button agent-organization-sample" key={`position-${index}`} type="button" disabled={busy || catalogEditorOpen} title={catalogDraft ? '请先保存或放弃当前配置草稿' : undefined} onClick={(event) => openCatalogDraft({ kind: 'position', id: null, name: item.name, description: item.description, isTemplate: true }, event.currentTarget)}>岗位样例草稿：{item.name}</button>)}
        </section>
        <section aria-label="技能配置"><h4 tabIndex={-1}>技能</h4>
          {draft?.id === null && draftPresetOrigin && <button className="text-link agent-draft-return" type="button"
            onClick={() => focusDraftSection('.agent-desktop-organization', '.agent-profile-skills')}>返回草稿技能选择</button>}
          <button className="button agent-organization-sample" type="button" disabled={busy || catalogEditorOpen} title={catalogDraft ? '请先保存或放弃当前配置草稿' : undefined} onClick={(event) => openCatalogDraft(skillCatalogDraft(), event.currentTarget)}>新建技能</button>
          {catalogSkills.length > 0 && <>
            <label>搜索已保存技能<input type="search" placeholder="名称、适用场景或来源" value={skillSearch} onChange={(event) => setSkillSearch(event.target.value)} /></label>
            <label>目录状态<select value={skillStatus} onChange={(event) => setSkillStatus(event.target.value)}>
              <option value="">全部</option><option value="active">可选</option><option value="disabled">已停用</option>
            </select></label>
          </>}
          {!visibleCatalogSkills.length && <p>{catalogSkills.length ? '没有符合条件的技能。' : '尚未保存技能。'}</p>}
          {visibleCatalogSkills.map((item) => <div className="agent-organization-catalog-row" key={item.id}>
            <div className="agent-skill-catalog-item">
              <b>{item.name}{item.isTemplate && ' · 样例'}</b>
              <SkillCatalogSummary skill={item} />
              <SkillCatalogDetails skill={item} />
            </div>
            <button className="button" type="button" disabled={busy || catalogEditorOpen} title={catalogDraft ? '请先保存或放弃当前配置草稿' : undefined} aria-label={`编辑技能 ${item.name}`} onClick={(event) => openCatalogDraft(skillCatalogDraft(item), event.currentTarget)}>编辑</button>
          </div>)}
          {(organizationCatalog.sampleSkills ?? []).filter((item) => !catalogSkills.some((saved) => saved.name === item.name)).map((item) => <button className="button agent-organization-sample" key={item.name} type="button" disabled={busy || catalogEditorOpen} title={catalogDraft ? '请先保存或放弃当前配置草稿' : undefined} onClick={(event) => openCatalogDraft(skillCatalogDraft({ ...item, id: null, isTemplate: true, catalog: { sourceKind: 'sample' } }), event.currentTarget)}>技能样例草稿：{item.name}</button>)}
        </section>
      </div>
      {catalogDraft && <fieldset className="agent-organization-catalog-editor"><legend>{catalogDraft.id ? '编辑' : '新建'}{catalogDraft.kind === 'position' ? '岗位' : '技能'}草稿</legend>
        <p>保存或放弃草稿后，才能编辑其他项目。</p>
        <label>名称<input ref={catalogNameField} disabled={busy} maxLength={80} value={catalogDraft.name} onChange={(event) => setCatalogDraft({ ...catalogDraft, name: event.target.value })} /></label>
        <label>工作说明<textarea disabled={busy} maxLength={600} rows={3} value={catalogDraft.description} onChange={(event) => setCatalogDraft({ ...catalogDraft, description: event.target.value })} /></label>
        {catalogDraft.kind === 'skill' && <SkillCatalogEditor value={catalogDraft.catalog} disabled={busy} onChange={(catalog) => setCatalogDraft({ ...catalogDraft, catalog })} />}
        {catalogSaveError && <p className="notice notice-error" role="alert">保存未确认，草稿已保留。{catalogSaveError}</p>}
        <div className="agent-management-actions">
          <button className="button button-primary" type="button" disabled={!catalogDraft.name.trim()} aria-disabled={busy || undefined} onClick={() => { void saveCatalogDraft(); }}>保存配置</button>
          <button className="button" type="button" disabled={busy} onClick={closeCatalogDraft}>放弃草稿</button>
          <span role="status">{catalogSaving ? '正在保存配置…' : ''}</span>
        </div>
      </fieldset>}
    </details>}
    </section>

  </section>;
}

function PresetOrigin({ origin }) {
  if (origin?.kind === 'file') return <p>来源 · 本地文件 <b>{origin.filename}</b> · 配置包格式 v1</p>;
  if (!origin?.templateId) return <p>Agent 配置包格式 v1</p>;
  return <div>
    <p>来源 · {origin.kind === 'builtin' ? '内置模板' : '本机模板库'} · <code>{origin.templateId}</code> · v{origin.version}</p>
    {origin.digest && <details><summary>查看模板指纹</summary><code>{origin.digest}</code></details>}
  </div>;
}

function PresetVersionChanges({ profile, previous }) {
  const fields = [['name', '名称'], ['description', '职责'], ['deliverables', '交付内容'], ['instructions', '工作指令']];
  const changed = fields.filter(([field]) => profile[field] !== previous.profile[field]).map(([, label]) => label);
  const added = profile.skills.filter(name => !previous.profile.skills.includes(name));
  const removed = previous.profile.skills.filter(name => !profile.skills.includes(name));
  if (JSON.stringify(profile.skills) !== JSON.stringify(previous.profile.skills)) changed.push('技能引用');
  return <section aria-label="模板版本差异">
    <p>相对刚预览的 v{previous.version} · {changed.length ? `变更 ${changed.join('、')}` : '配置内容相同'}</p>
    {added.length > 0 && <small>新增技能引用 · {added.join('、')}</small>}
    {removed.length > 0 && <small>移除技能引用 · {removed.join('、')}</small>}
  </section>;
}

function TeamProposalBuilder({ agents, proposalAgents, busy, projectNames, templateId, setTemplateId, projectName, setProjectName, goal, setGoal, draftNotice, setDraftNotice, onStartCreate }) {
  const proposal = teamProposalForTemplate(templateId, projectName, goal, proposalAgents);
  const missingRoles = proposal?.roles.some((role) => role.canCreate);
  const projectManager = agents.find((agent) => agent.id === DEFAULT_PROJECT_MANAGER_AGENT_ID && agent.status === 'enabled')
    ?? agents.find((agent) => agent.roleLabel === '项目管理' && agent.projectName == null && agent.status === 'enabled');
  const beginDraft = (role) => {
    const opened = onStartCreate({
      name: role.name,
      description: role.description,
      projectName: projectName.trim(),
      managerId: projectManager?.id ?? null,
      deliverables: role.guide.deliverable,
      instructions: role.instruction,
    });
    setDraftNotice(opened === false ? '请先处理当前未保存的编辑。' : `已打开「${role.roleLabel}」草稿。保存后才会新增成员。`);
  };
  return <section className="hr-team-proposal" aria-label="人事团队模板与缺岗提案">
    <div><h4>按模板补充项目岗位</h4><p>从下方缺岗中选择一个岗位。成员草稿保存后才加入团队。</p></div>
    <div className="hr-team-proposal-fields">
      <label>团队模板<select disabled={busy} value={templateId} onChange={(event) => { setTemplateId(event.target.value); setDraftNotice(''); }}>
        <option value="software-build">软件开发</option>
        <option value="video-script-storyboard">脚本与分镜</option>
        <option value="video-existing-footage-edit">用已有素材剪成片</option>
      </select></label>
      <label>归属项目<input disabled={busy} list="hr-team-project-names" maxLength={80} value={projectName} placeholder="选择现有项目或填写新项目" onChange={(event) => { setProjectName(event.target.value); setDraftNotice(''); }} /></label>
      <datalist id="hr-team-project-names">{projectNames.map((name) => <option key={name} value={name} />)}</datalist>
      {templateId === 'software-build' && <label className="hr-team-proposal-goal">软件目标 / 需求<textarea disabled={busy} rows={2} maxLength={500} value={goal} placeholder="例如：预约系统需要登录和支付" onChange={(event) => { setGoal(event.target.value); setDraftNotice(''); }} /></label>}
    </div>
    {proposal ? <>
      {missingRoles && (projectManager ? <p><b>默认上级</b> {projectManager.name}（可在草稿中调整）</p>
        : <p className="note">需要一名可用的项目管理 Agent 才能从此处补岗。</p>)}
      <ul className="hr-team-proposal-roles">{proposal.roles.map((role) => <li key={role.key}>
        <div className="hr-team-role-header">
          <div className="hr-team-role-status"><b>{role.roleLabel}</b>
            <small>{role.candidates.length ? role.candidates.map(candidate => `${candidate.status === 'enabled' ? '已在岗' : candidate.status === 'disabled' ? '已停用' : '不可用'}：${candidate.name}`).join('、')
              : '缺岗 · 本项目暂无匹配成员'}</small>
            {role.existing && role.existing.status !== 'enabled' && <small>先在 Agent 列表确认现有成员状态。</small>}
          </div>
          {role.canCreate && projectManager && <button className="button" type="button" disabled={busy}
            aria-label={`准备成员草稿：${role.roleLabel}`} onClick={() => beginDraft(role)}>准备成员草稿</button>}
        </div>
        <details className="agent-management-info"><summary>职责与权限</summary>
          <p>{role.description}</p>
          <p>接收 {role.guide.input}</p><p>交付 {role.guide.deliverable}</p>
          <p>审核 {role.guide.review}</p><p>交用户决定 {role.guide.escalation}</p>
          <small>{role.permissionNote}</small><br />
          <small>岗位版本 {role.guide.version} · 参考 {role.guide.source}</small>
        </details>
      </li>)}</ul>
      {!missingRoles && (proposal.roles.some((role) => role.existing?.status !== 'enabled')
        ? <p className="note">模板岗位均有配置，但包含停用或不可用成员。请先在 Agent 列表中处理。</p>
        : <p className="note">模板岗位均已有人在岗。</p>)}
      {draftNotice && <p role="status">{draftNotice}</p>}
      <details className="agent-management-info"><summary>交接、验收与岗位匹配依据</summary>
        <p><b>输入</b> {proposal.workflow.input}</p><p><b>交付</b> {proposal.workflow.output}</p><p><b>验收</b> {proposal.workflow.acceptance}</p>
        <p>按项目内的岗位标签、模板标记和标准岗位名称匹配。任务启动和权限由各自的授权流程处理。</p>
      </details>
    </> : <p className="note">先填写项目名称，再查看岗位提案。</p>}
  </section>;
}

function AgentRoleSettings({ agent, cards }) {
  const profile = roleProfile(agent, cards);
  return <section className="agent-role-settings" aria-label={`${agent.name} 的岗位信息`}>
    <div><small>岗位说明</small><h4>{profile.title}</h4><p>{profile.summary}</p></div>
    <p><b>工作范围</b>{profile.scope}</p>
    <details className="agent-role-settings-note"><summary>执行与权限说明</summary><p>通过任务权限校验后，执行会读取这个 Agent 当前保存的 Markdown 指令并带入任务上下文。指令只说明岗位要求，不授予工具或文件权限；协作档案读取仍需逐任务授权。</p></details>
  </section>;
}

const EDITABLE_FIELD_LABELS = {
  name: '名称', description: '职责', managerId: '直属上级', projectName: '项目', positionId: '岗位', skillIds: '技能', templateSource: '模板来源',
  deliverables: '交付内容', color: '画布颜色', cardIds: '负责的业务卡', archiveGrants: '档案目录权限', instructions: 'Agent 指令',
};

const ARCHIVE_GRANT_OPERATIONS = [['read', '读取'], ['create', '新建'], ['update', '修改'], ['delete', '删除']];

function archiveGrantChanges(savedGrants, draftGrants) {
  const summarize = (grants) => {
    const byDirectory = new Map();
    for (const { path, archiveBindingId, operations } of grants) {
      const key = JSON.stringify([archiveBindingId, path]);
      if (!byDirectory.has(key)) byDirectory.set(key, { path, archiveBindingId, operations: new Set(), count: 0 });
      const directory = byDirectory.get(key);
      operations.forEach(operation => directory.operations.add(operation));
      directory.count += 1;
    }
    return byDirectory;
  };
  const operationSummary = (directory) => directory
    ? ARCHIVE_GRANT_OPERATIONS.filter(([key]) => directory.operations.has(key)).map(([, label]) => label).join('、')
      + (directory.count > 1 ? `（${directory.count} 条声明）` : '')
    : '无声明';
  const saved = summarize(savedGrants);
  const draft = summarize(normalizeAgentProfile({ name: '权限预览', archiveGrants: draftGrants }).archiveGrants);
  return [...new Set([...saved.keys(), ...draft.keys()])].flatMap(key => {
    const before = operationSummary(saved.get(key));
    const after = operationSummary(draft.get(key));
    return before === after ? [] : [{ key, ...(draft.get(key) ?? saved.get(key)), before, after }];
  });
}

function archiveGrantDraftIssue(grant) {
  if (!grant.path.trim()) return { field: 'path', message: '请填写档案子目录。' };
  try {
    normalizeAgentProfile({ name: '权限预览', archiveGrants: [grant] });
  } catch (error) {
    if (error.message !== 'invalid-agent-archive-path') throw error;
    return { field: 'path', message: '请填写有效的相对目录，例如「02-项目档案/项目名」。' };
  }
  return grant.operations?.length ? null : { field: 'operations', message: '请至少选择一项操作，或移除此目录。' };
}

function AgentFields({ draft, agents, cards, organizationCatalog, modelDraftStatus, roleSettings, onGoToModelSettings, busy: workbenchBusy, editSaveStatus, editConflictFields = [], onCheckEdit, retirementBlocked, previewHierarchy, archiveBindingId, archiveIdentityValid, archiveLocationMessage, archiveReading, onRetryArchiveLocation, onOpenArchiveSettings, onDraftChange, onCancel, onSave, onPreviewAgentRetirement, onRetireAgent, archivePreviewRequested, onArchivePreviewRequestHandled, onListAgentProfileVersions, onGetAgentProfileVersion }) {
  const busy = workbenchBusy || Boolean(editSaveStatus);
  const saveNeedsCheck = Boolean(editSaveStatus && editSaveStatus !== 'saving');
  const editConflict = editSaveStatus?.includes('conflict');
  const choosingConflictFields = editSaveStatus === 'resolve-conflict';
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const saveBlocked = busy || confirmDiscard || Boolean(modelDraftStatus) || !draft.name.trim();
  const continueEditing = useRef(null);
  const saveControl = useRef(null);
  const checkSaveControl = useRef(null);
  const moveToSaveCheck = useRef(false);
  const returnFromConflict = useRef(false);
  const cancelControl = useRef(null);
  const nameControl = useRef(null);
  const instructionsControl = useRef(null);
  const instructionsDisclosure = useRef(null);
  const beforeDiscard = useRef(null);
  const permissionsDisclosure = useRef(null);
  const cardAssignmentsDisclosure = useRef(null);
  const returnFromInvalidCard = useRef(false);
  const grantFocusIndex = useRef(null);
  const cardSearch = useRef(null);
  const [cardQuery, setCardQuery] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [presetExport, setPresetExport] = useState(null);
  const presetExportControl = useRef(null);
  const presetExportHeading = useRef(null);
  const presetExportId = useId();
  const retirementAction = useRef(null);
  const retirementHeading = useRef(null);
  const archiveRequestStarted = useRef(false);
  const [retirementPreview, setRetirementPreview] = useState(null);
  const [retirementSuccessorId, setRetirementSuccessorId] = useState('');
  const managers = eligibleAgentManagers(draft.id, agents);
  const ceo = agents.find((agent) => agent.id === DEFAULT_CEO_AGENT_ID);
  const isCeo = draft.id === DEFAULT_CEO_AGENT_ID;
  const selectedCards = new Set(draft.cardIds ?? []);
  const selectedSkills = draft.skillIds ?? [];
  const savedAgent = agents.find((agent) => agent.id === draft.id);
  const savedSkills = savedAgent?.skillIds ?? [];
  const grants = draft.archiveGrants ?? [];
  const savedGrants = savedAgent?.archiveGrants ?? [];
  const hasPreviousBinding = (grant) => Boolean(archiveBindingId && grant.archiveBindingId !== archiveBindingId);
  const previousBindingCount = grants.filter(hasPreviousBinding).length;
  const permissionId = useId();
  const grantHintId = useId();
  const modelDraftHintId = useId();
  const grantIssues = grants.map((grant) => {
    if (hasPreviousBinding(grant) && !savedGrants.some(saved => saved.path === grant.path
      && saved.archiveBindingId === grant.archiveBindingId && JSON.stringify(saved.operations) === JSON.stringify(grant.operations))) {
      return { field: 'remove', message: '档案绑定已更换。请移除此未保存声明，再为当前档案添加目录。' };
    }
    return archiveGrantDraftIssue(grant);
  });
  const incompleteGrant = grantIssues.findIndex(Boolean);
  const permissionDirty = JSON.stringify(grants) !== JSON.stringify(savedGrants);
  const permissionChanges = permissionDirty && incompleteGrant === -1 ? archiveGrantChanges(savedGrants, grants) : [];
  const matchingReadGrants = grants.filter((grant, index) => !grantIssues[index]
    && grant.archiveBindingId === archiveBindingId && grant.operations?.includes('read')).length;
  const permissionSummary = [
    grants.length ? `${grants.length} 条目录声明` : '未配置档案目录',
    archiveReading ? '正在检查档案位置' : !archiveIdentityValid ? '档案位置需核对'
      : grants.length ? `${matchingReadGrants} 条读取声明匹配当前档案` : null,
    previousBindingCount ? `${previousBindingCount} 条旧档案声明` : null,
    permissionDirty ? '权限草稿未保存' : null,
    incompleteGrant !== -1 ? '有未完成项' : null,
  ].filter(Boolean).join(' · ');
  const project = draft.projectName?.trim();
  const cardsInScope = useMemo(() => project ? cards.filter(card => card.projectName === project) : cards, [cards, project]);
  const cardsById = useMemo(() => new Map(cards.map(card => [card.id, card])), [cards]);
  const unavailableCards = [...selectedCards].filter(id => !cardsById.has(id));
  const selectedOutsideProject = project ? cards.filter(card => selectedCards.has(card.id) && card.projectName !== project) : [];
  const invalidCardIds = [...unavailableCards, ...selectedOutsideProject.map(card => card.id)];
  const matchedCards = useMemo(() => cardQuery.trim() ? cardsForSearch(cardsInScope, agents, cardQuery) : cardsInScope, [cardsInScope, agents, cardQuery]);
  const cardContexts = useMemo(() => cardSelectionContexts(cards, { showProject: true }), [cards]);
  useEffect(() => setCardQuery(''), [draft.id, project]);
  useEffect(() => {
    if (!returnFromInvalidCard.current) return;
    returnFromInvalidCard.current = false;
    if (document.activeElement !== document.body) return;
    const disclosure = cardAssignmentsDisclosure.current;
    (disclosure?.querySelector('[data-invalid-card]') ?? cardSearch.current ?? disclosure?.querySelector('summary'))?.focus();
  }, [unavailableCards.length, selectedOutsideProject.length]);
  const draftDirty = Boolean(modelDraftStatus) || agentManagementDraftDirty(draft, agents);
  const position = organizationCatalog?.positions?.find((item) => item.id === draft.positionId);
  const manager = agents.find((item) => item.id === draft.managerId);
  const organizationSummary = [
    position?.name ? `岗位：${position.name}` : null,
    manager ? `上级：${manager.name}` : null,
    selectedSkills.length ? `${selectedSkills.length} 项技能` : null,
  ].filter(Boolean).join(' · ');
  const requestDiscard = () => {
    if (!draftDirty && !saveNeedsCheck) return onCancel();
    beforeDiscard.current = document.activeElement;
    setConfirmDiscard(true);
  };
  const returnToDraft = () => {
    setConfirmDiscard(false);
    const source = beforeDiscard.current;
    (source?.isConnected ? source : cancelControl.current)?.focus();
  };
  useEffect(() => {
    if (confirmDiscard) continueEditing.current?.focus();
  }, [confirmDiscard]);
  useEffect(() => {
    if (!saveNeedsCheck || !moveToSaveCheck.current) return;
    moveToSaveCheck.current = false;
    if (document.activeElement === saveControl.current || document.activeElement === document.body) checkSaveControl.current?.focus();
  }, [saveNeedsCheck]);
  useEffect(() => {
    if (editSaveStatus || workbenchBusy || !returnFromConflict.current) return;
    returnFromConflict.current = false;
    if (document.activeElement === document.body) nameControl.current?.focus();
  }, [editSaveStatus, workbenchBusy]);
  const checkEdit = (choice) => {
    if (workbenchBusy || confirmDiscard) return;
    returnFromConflict.current = editConflict;
    onCheckEdit(choice);
  };
  useEffect(() => {
    setRetirementPreview(null); setRetirementSuccessorId('');
  }, [draft.id]);
  useEffect(() => {
    const index = grantFocusIndex.current;
    if (index === null) return;
    grantFocusIndex.current = null;
    const disclosure = permissionsDisclosure.current;
    const target = disclosure?.querySelectorAll('.agent-profile-grant')[index]?.querySelector('[data-agent-grant-path]:enabled, [data-agent-grant-remove]:enabled')
      ?? disclosure?.querySelector('[data-agent-grant-add]:enabled') ?? disclosure?.querySelector('summary');
    target?.focus();
  }, [grants.length]);
  const updateGrant = (index, grant) => onDraftChange({ ...draft, archiveGrants: grants.map((item, itemIndex) => itemIndex === index ? grant : item) });
  const downloadSkill = async () => {
    setDownloadError('');
    try {
      const { skillFileFromAgentDraft } = await import('./agent-skill-file.mjs');
      const url = URL.createObjectURL(new Blob([skillFileFromAgentDraft(draft)], { type: 'text/markdown;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'SKILL.md';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setDownloadError('暂时无法导出技能文件。请重试。');
    }
  };
  useEffect(() => {
    if (presetExport) showEditorHeading(presetExportHeading.current);
  }, [presetExport]);
  const closePresetExport = () => {
    setPresetExport(null);
    presetExportControl.current?.focus();
  };
  const previewPresetExport = () => {
    setDownloadError('');
    try {
      const text = presetFileFromAgentDraft(draft, organizationCatalog?.skills);
      setPresetExport({ agentId: draft.id, text, profile: JSON.parse(text).profile });
    } catch (error) { setDownloadError(error.message || '暂时无法预览配置包。'); }
  };
  const downloadPreset = () => {
    setDownloadError('');
    let currentText;
    try { currentText = presetFileFromAgentDraft(draft, organizationCatalog?.skills); } catch { /* The current draft no longer matches a valid preview. */ }
    if (presetExport.agentId !== draft.id || currentText !== presetExport.text) {
      closePresetExport();
      setDownloadError('拟导出的配置已变化，请重新预览后再下载。');
      return;
    }
    try {
      const url = URL.createObjectURL(new Blob([presetExport.text], { type: 'application/json;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'agent-preset.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      closePresetExport();
    } catch (error) { setDownloadError(error.message || '暂时无法导出配置包。'); }
  };
  const previewRetirement = async () => {
    const result = await onPreviewAgentRetirement?.(draft.id);
    if (result) { setRetirementPreview(result); setRetirementSuccessorId(''); }
    return result;
  };
  useEffect(() => {
    if (!archivePreviewRequested) { archiveRequestStarted.current = false; return; }
    if (archiveRequestStarted.current) return;
    archiveRequestStarted.current = true;
    void previewRetirement().then((result) => {
      if (!result) retirementAction.current?.focus();
    }).finally(() => onArchivePreviewRequestHandled?.());
  }, [archivePreviewRequested, draft.id]);
  useEffect(() => {
    if (retirementPreview) showEditorHeading(retirementHeading.current);
  }, [retirementPreview]);
  return <div className="agent-management-form" onKeyDown={(event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || workbenchBusy
      || event.target.closest('select,[role="dialog"]')) return;
    event.preventDefault();
    if (confirmDiscard) returnToDraft();
    else requestDiscard();
  }}>
    <div className="agent-management-actions agent-desktop-draft-actions">
      <button ref={saveControl} className="button button-primary" type="button"
        disabled={!workbenchBusy && saveBlocked} aria-disabled={workbenchBusy || undefined}
        aria-describedby={modelDraftStatus ? modelDraftHintId : undefined}
        onClick={() => {
          if (saveBlocked) return;
          if (incompleteGrant !== -1) {
            const disclosure = permissionsDisclosure.current;
            disclosure.open = true;
            const row = disclosure.querySelectorAll('.agent-profile-grant')[incompleteGrant];
            const field = grantIssues[incompleteGrant].field;
            const control = row?.querySelector(field === 'remove' ? '[data-agent-grant-remove]' : field === 'path' ? '[data-agent-grant-path]' : 'input[type="checkbox"]');
            (control?.disabled ? row?.querySelector('[data-agent-grant-remove]') : control)?.focus();
            return;
          }
          if (invalidCardIds.length) {
            const disclosure = cardAssignmentsDisclosure.current;
            disclosure.open = true;
            disclosure.querySelector('[data-invalid-card]')?.focus();
            return;
          }
          moveToSaveCheck.current = document.activeElement === saveControl.current;
          onSave({ ...draft, managerId: draft.managerId ?? (!isCeo ? ceo?.id ?? null : null), projectName: draft.projectName ?? null, deliverables: draft.deliverables ?? '', color: draft.color ?? null, cardIds: draft.cardIds ?? [], archiveGrants: draft.archiveGrants ?? [], instructions: draft.instructions ?? '' });
        }}>{draft.ceoStaffing?.approvalRole ? '批准并新增 Agent' : '保存'}</button>
      <button ref={cancelControl} className="button" type="button" disabled={workbenchBusy} aria-expanded={confirmDiscard} onClick={requestDiscard}>取消</button>
      <button className="text-link agent-draft-return" type="button" aria-controls={permissionId} disabled={confirmDiscard}
        onClick={() => {
          const section = permissionsDisclosure.current;
          section.open = true;
          showEditorHeading(section.querySelector(':scope > summary'));
        }}>查看权限设置</button>
      {onGoToModelSettings && <button className="text-link agent-draft-return" type="button" disabled={confirmDiscard} onClick={onGoToModelSettings}>转到模型设置</button>}
    </div>
    {modelDraftStatus && <p className="note agent-model-draft-note" id={modelDraftHintId}>{modelDraftStatus === 'saving'
      ? '正在等待模型保存结果，完成后可继续保存成员资料。'
      : '请先在模型设置中保存或放弃模型更改，再保存成员资料。'}</p>}
    {editSaveStatus && <div className="notice agent-edit-save-feedback">
      <p role="status">{{ saving: '正在等待 Agent 保存回执…', checking: '正在读取该 Agent 的当前配置…',
        unconfirmed: '保存结果待核对。已保留本次草稿。', different: '当前配置与提交内容仍有差异。已保留草稿，可继续核对。',
        'read-failed': '暂时无法读取该 Agent 的当前配置。可在原处重试。',
        conflict: '此 Agent 有较新的配置。本次未保存，草稿已保留。',
        'checking-conflict': '正在读取最新配置…',
        'conflict-read-failed': '暂时无法读取可编辑的当前配置。草稿已保留，可以重试。',
        'resolve-conflict': `以下字段被双方修改：${editConflictFields.map((field) => EDITABLE_FIELD_LABELS[field]).join('、')}。请选择带回表单的值，其他草稿修改会保留。`,
      }[editSaveStatus]}</p>
      {saveNeedsCheck && <div className="agent-management-actions">
        <button ref={checkSaveControl} className="button" type="button" aria-disabled={workbenchBusy || confirmDiscard}
          onClick={() => checkEdit('current')}>{choosingConflictFields ? '采用当前字段值' : editConflict ? '读取当前配置' : '核对保存结果'}</button>
        {choosingConflictFields && <button className="button" type="button" disabled={workbenchBusy || confirmDiscard}
          onClick={() => checkEdit('mine')}>保留我的字段值</button>}
      </div>}
    </div>}
    {confirmDiscard && <div className="notice agent-discard-draft" role="group" aria-label="放弃成员草稿">
      <p>{modelDraftStatus === 'saving' ? '模型保存仍在等待回执。放弃会关闭编辑页，已提交的保存仍可能完成。'
        : saveNeedsCheck && !editConflict ? '保存结果仍待确认。放弃会清除本地草稿，服务端请求仍可能完成。'
          : '这次修改尚未保存。放弃后将清除本次编辑内容。'}</p>
      <div className="agent-management-actions">
        <button ref={continueEditing} className="button" type="button" onClick={returnToDraft}>继续编辑</button>
        <button className="button button-danger" type="button" onClick={onCancel}>放弃未保存修改</button>
      </div>
    </div>}
    <label>名称<input ref={nameControl} data-member-name disabled={busy} maxLength={80} value={draft.name} onChange={(event) => onDraftChange({ ...draft, name: event.target.value })} /></label>
    {draft.ceoStaffing?.approvalRole && <p>建议岗位 · {draft.ceoStaffing.approvalRole}。批准并新增后，成员会接回原任务。</p>}
    <label>项目<select disabled={busy || Boolean(draft.ceoStaffing?.approvalRole)} value={draft.projectName ?? ''} onChange={(event) => onDraftChange({ ...draft, projectName: event.target.value || null })}>
      <option value="">不绑定项目</option>{draft.projectName && !cards.some((card) => card.projectName === draft.projectName) && <option value={draft.projectName}>{draft.projectName}{draft.ceoStaffing?.projectName === draft.projectName ? '（方案待建）' : '（已有配置）'}</option>}
      {[...new Set(cards.map((card) => card.projectName).filter(Boolean))].sort().map((name) => <option key={name} value={name}>{name}</option>)}
    </select></label>
    <label className="agent-management-core-text">职责<textarea disabled={busy} maxLength={600} rows={3} value={draft.description} onChange={(event) => onDraftChange({ ...draft, description: event.target.value })} /></label>
    <label className="agent-management-core-text">交付内容<textarea disabled={busy} maxLength={2000} rows={3} value={draft.deliverables ?? ''} onChange={(event) => onDraftChange({ ...draft, deliverables: event.target.value })} /></label>
    <details ref={cardAssignmentsDisclosure} className="agent-profile-advanced"><summary>负责的业务卡
      {selectedCards.size > 0 && <small> · 已选 {selectedCards.size} 张</small>}
      {unavailableCards.length > 0 && <small> · {unavailableCards.length} 张已选卡片不可用</small>}
      {selectedOutsideProject.length > 0 && <small> · {selectedOutsideProject.length} 张已选卡片超出项目</small>}</summary>
      <fieldset className="agent-profile-cards"><legend>选择业务卡</legend>
        <p>保存后，此 Agent 将负责已选卡片。{project && `当前项目「${project}」。`}</p>
        {invalidCardIds.length > 0 && <p role="status">请取消以下不可用或超出当前项目的选择，再保存成员。</p>}
        {invalidCardIds.map(id => {
          const card = cardsById.get(id);
          return <label className="agent-profile-check" key={id}>
            <input type="checkbox" disabled={busy} checked data-invalid-card="" onChange={event => {
              returnFromInvalidCard.current = document.activeElement === event.target;
              onDraftChange({ ...draft, cardIds: [...selectedCards].filter(cardId => cardId !== id) });
            }} /><span>{card ? [card.title, cardContexts.get(id)].filter(Boolean).join(' · ') : '不可用的已选卡片'}
              <small>{card ? '已选 · 超出当前项目' : `卡片编号：${id}`}</small></span>
          </label>;
        })}
        {cardsInScope.length > 1 && <div className="agent-assignment-search">
          <label>查找业务卡片<input ref={cardSearch} type="search" value={cardQuery} disabled={busy}
            placeholder="名称、项目、分组、负责人或卡片编号" onChange={event => setCardQuery(event.target.value)} /></label>
          {cardQuery && <button type="button" className="text-link" disabled={busy} onClick={() => {
            setCardQuery('');
            cardSearch.current?.focus();
          }}>清除搜索</button>}
        </div>}
        {!matchedCards.length && <p role="status">{cardsInScope.length ? '没有匹配的可选卡片。' : project ? '此项目暂无业务卡。' : '当前没有业务卡。'}</p>}
        {matchedCards.length > 0 && <div className="agent-assignment-list">
          {matchedCards.map(card => <label className="agent-profile-check" key={card.id}>
            <input type="checkbox" disabled={busy} checked={selectedCards.has(card.id)} onChange={(event) => {
              const next = new Set(selectedCards);
              if (event.target.checked) next.add(card.id); else next.delete(card.id);
              onDraftChange({ ...draft, cardIds: [...next] });
            }} /><span>{[card.title, cardContexts.get(card.id)].filter(Boolean).join(' · ')}
              <small>当前负责人：{agents.find((agent) => agent.id === card.responsibleAgentId)?.name ?? '无'}</small></span>
          </label>)}
        </div>}
      </fieldset>
    </details>
    <details id={permissionId} ref={permissionsDisclosure} className="agent-profile-advanced agent-permission-disclosure">
      <summary>权限设置 <small>· {permissionSummary}</small></summary>
      <fieldset>
        <legend>档案目录权限声明</legend>
        <p>填写相对于协作档案根目录的路径。读取需核对对应任务的授权。新建、修改和删除只保存为声明，仍待启用或审批。</p>
        <p role="status">{archiveLocationMessage || '已连接协作档案。'}</p>
        {(onRetryArchiveLocation || onOpenArchiveSettings) && <div className="agent-management-actions">
          {onRetryArchiveLocation && <button className="button" type="button" aria-disabled={busy || archiveReading || undefined}
            onClick={() => { if (!busy && !archiveReading) onRetryArchiveLocation(); }}>重新检查档案位置</button>}
          {onOpenArchiveSettings && <>
            <button className="button" type="button" disabled={busy || draftDirty} onClick={onOpenArchiveSettings}>打开协作档案设置</button>
            {draftDirty && <small>请先保存或放弃当前修改，再打开档案设置。</small>}
          </>}
        </div>}
        {permissionChanges.length > 0 && <section className="notice agent-permission-changes" aria-label="本次目录声明变更">
          <b>本次目录声明变更</b>
          <ul>{permissionChanges.map(change => <li key={change.key}>
            <span>{change.path}{hasPreviousBinding(change) && <small> · 旧档案</small>}</span>
            <small>已保存 {change.before} → 草稿 {change.after}</small>
          </li>)}</ul>
        </section>}
        {!grants.some((grant, index) => !grantIssues[index] && grant.operations?.includes('read')) && <small>暂无完整的读取声明。</small>}
        {grants.map((grant, index) => {
          const issue = grantIssues[index];
          const hint = `${grantHintId}-${index}`;
          const invalidPath = issue?.field === 'path';
          const previousBinding = hasPreviousBinding(grant);
          return <div className="agent-profile-grant" key={index}>
            <label>档案子目录<input data-agent-grant-path="" disabled={busy || previousBinding} maxLength={300} value={grant.path} placeholder="例如：02-项目档案/项目名"
              aria-invalid={invalidPath || undefined} aria-describedby={hint}
              onChange={(event) => updateGrant(index, { ...grant, path: event.target.value })} /></label>
            <small id={hint}>{issue?.message ?? (previousBinding ? '此声明属于旧档案。可以保留或移除；当前档案请另加目录。'
              : !grant.operations?.includes('read') ? '此目录未声明读取' : !archiveBindingId ? '未绑定档案，声明未生效'
              : !archiveIdentityValid ? '档案目录身份未确认，读取已锁定' : '声明匹配当前档案绑定，读取需核对任务授权')}</small>
            <div className="agent-profile-operations">{ARCHIVE_GRANT_OPERATIONS.map(([value,label]) => <label className="agent-profile-check" key={value}><input type="checkbox" disabled={busy || previousBinding}
              aria-describedby={value === 'read' && issue?.field === 'operations' ? hint : undefined}
              checked={(grant.operations ?? []).includes(value)} onChange={(event) => updateGrant(index, { ...grant, operations: event.target.checked ? [...new Set([...(grant.operations ?? []), value])] : (grant.operations ?? []).filter((item) => item !== value) })} />{label}</label>)}</div>
            <button data-agent-grant-remove="" className="button" type="button" disabled={busy} aria-describedby={previousBinding ? hint : undefined} aria-label={`移除目录：${grant.path || `第 ${index + 1} 项`}`} onClick={() => {
              grantFocusIndex.current = Math.max(0, Math.min(index, grants.length - 2));
              onDraftChange({ ...draft, archiveGrants: grants.filter((_, itemIndex) => itemIndex !== index) });
            }}>移除目录</button>
          </div>;
        })}
        <button data-agent-grant-add="" className="button" type="button" disabled={busy || !archiveBindingId || !archiveIdentityValid} onClick={() => {
          grantFocusIndex.current = grants.length;
          onDraftChange({ ...draft, archiveGrants: [...grants, { path: '', archiveBindingId, operations: [] }] });
        }}>添加档案目录</button>
      </fieldset>
    </details>
    <details className="agent-profile-advanced agent-desktop-organization"><summary>岗位与组织{organizationSummary && <small> · {organizationSummary}</small>}</summary>
      <div className="agent-desktop-organization-fields">
    <label>岗位<select disabled={busy} value={draft.positionId ?? ''} onChange={(event) => onDraftChange({ ...draft, positionId: event.target.value || null })}>
      <option value="">未配置岗位</option>{(organizationCatalog?.positions ?? []).map((position) => <option key={position.id} value={position.id}>{position.name}</option>)}
      {draft.positionId && !organizationCatalog?.positions?.some((item) => item.id === draft.positionId) && <option value={draft.positionId}>当前岗位不可用</option>}
    </select><small>岗位说明用于介绍工作，不改变权限。</small></label>
    <fieldset className="agent-profile-skills" tabIndex={-1}><legend>技能（可多选）</legend>
      {(organizationCatalog?.skills?.length ?? 0) > MAX_AGENT_SKILLS && <p role="status">已选 {selectedSkills.length} / {MAX_AGENT_SKILLS} 项{selectedSkills.length >= MAX_AGENT_SKILLS ? '。取消一项后可以换选。' : '。'}</p>}
      {(organizationCatalog?.skills ?? []).map((skill) => {
        const checked = selectedSkills.includes(skill.id);
        const saved = savedSkills.includes(skill.id);
        const inactive = skill.catalog?.status === 'disabled';
        return <label className="agent-profile-check" key={skill.id}>
          <input type="checkbox" disabled={busy || (!checked && (selectedSkills.length >= MAX_AGENT_SKILLS || (inactive && !saved)))} checked={checked} onChange={(event) => onDraftChange({
            ...draft, skillIds: event.target.checked ? [...new Set([...selectedSkills, skill.id])] : selectedSkills.filter((id) => id !== skill.id),
          })} />
          <span>{skill.name}<SkillCatalogSummary skill={skill} />
            {inactive && checked && !saved && <small>目录状态已变化，请取消勾选再保存。</small>}
            <small>{skill.description || '未填写说明'}</small></span>
        </label>;
      })}
      {!organizationCatalog?.skills?.length && <p>尚无已保存技能。可在「岗位与技能配置」登记并保存。</p>}
      <small>技能可留空。技能说明只介绍能力，不加载文件或脚本，也不授予权限。</small>
    </fieldset>
    <label>上级<select disabled={busy || (previewHierarchy && isCeo)} value={draft.managerId ?? (previewHierarchy && !isCeo ? ceo?.id ?? '' : !isCeo ? ceo?.id ?? '' : '')} onChange={(event) => onDraftChange({ ...draft, managerId: event.target.value || null })}>
      {(!previewHierarchy || isCeo) && <option value="">{isCeo && previewHierarchy ? 'CEO 固定组织根节点' : '无上级'}</option>}
      {previewHierarchy && !isCeo && ceo && !managers.some((manager) => manager.id === ceo.id) && <option value={ceo.id}>{ceo.name}</option>}
      {managers.map((manager) => <option key={manager.id} value={manager.id}>{manager.name}</option>)}
      {draft.managerId && !managers.some((manager) => manager.id === draft.managerId) && <option value={draft.managerId}>{agents.find((item) => item.id === draft.managerId)?.name ?? '当前上级配置不可用'}</option>}
    </select></label>
      </div>
      {roleSettings}
    </details>
    <details ref={instructionsDisclosure} className="agent-profile-advanced"><summary>指令与配置包</summary>
      <label>画布颜色<input disabled={busy} type="color" value={draft.color ?? '#6cb6b3'} onChange={(event) => onDraftChange({ ...draft, color: event.target.value })} /><small>未选颜色时沿用画布默认配色。</small></label>
      <label>指令 / 说明 Markdown<textarea ref={instructionsControl} disabled={busy} maxLength={20000} rows={8} value={draft.instructions ?? ''} onChange={(event) => onDraftChange({ ...draft, instructions: event.target.value })} /><small>原文保存在专用 Agent 档案目录，数据库仅保存相对引用和结构化配置。交办时会将本 Agent 的指令一同发送给模型；指令只提供岗位要求，不会授予额外权限。</small></label>
      {previewHierarchy && <button className="button" type="button" disabled={busy || !draft.name.trim()} onClick={downloadSkill}>导出 SKILL.md</button>}
      {previewHierarchy && <button ref={presetExportControl} className="button" type="button"
        aria-expanded={Boolean(presetExport)} aria-controls={presetExport ? presetExportId : undefined}
        disabled={busy || !draft.name.trim()} onClick={presetExport ? closePresetExport : previewPresetExport}>预览导出 Agent 配置包</button>}
      {previewHierarchy && presetExport && <section className="agent-preset-export-preview" id={presetExportId} aria-label="Agent 配置包导出预览" onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        closePresetExport();
      }}>
        <h4 ref={presetExportHeading} tabIndex={-1}>确认导出内容</h4>
        <p>本地 JSON 文件 · 配置包格式 v1 · 来自当前编辑内容，含未保存的修改。</p>
        <dl>
          <dt>名称</dt><dd>{presetExport.profile.name}</dd>
          <dt>职责说明</dt><dd>{presetExport.profile.description || '未填写'}</dd>
          <dt>交付要求</dt><dd>{presetExport.profile.deliverables || '未填写'}</dd>
          <dt>工作指令</dt><dd>{presetExport.profile.instructions
            ? <details><summary>查看拟导出的完整指令</summary><pre className="agent-skill-public-preview">{presetExport.profile.instructions}</pre></details>
            : '未填写'}</dd>
          <dt>技能名称</dt><dd>{presetExport.profile.skills.join('、') || '无'}</dd>
        </dl>
        <p>留在本机的设置包括项目、上级、岗位、业务卡、模型设置、工作区、授权、身份和历史记录。技能仅携带名称。</p>
        <div className="button-row">
          <button className="button button-primary" type="button" disabled={busy} onClick={downloadPreset}>确认下载配置包</button>
          <button className="button" type="button" onClick={closePresetExport}>取消导出</button>
        </div>
      </section>}
      {downloadError && <p className="notice notice-error" role="alert">{downloadError}</p>}
    </details>
    {draft.id && typeof onListAgentProfileVersions === 'function' && typeof onGetAgentProfileVersion === 'function' && <AgentProfileHistory
      key={draft.id} draft={draft} savedAgent={savedAgent} organizationCatalog={organizationCatalog} busy={busy} draftBlocked={retirementBlocked || draftDirty}
      onDraftChange={(restoredDraft) => { onDraftChange(restoredDraft); nameControl.current?.focus(); }}
      onUseInstructions={(instructions) => {
        onDraftChange({ ...draft, instructions });
        instructionsDisclosure.current.open = true;
        instructionsControl.current?.focus();
      }}
      onList={onListAgentProfileVersions} onRead={onGetAgentProfileVersion} />}
    {previewHierarchy && isCeo && <p className="note">CEO 是固定组织根节点，不能停用或设置上级。</p>}
    <div className="agent-management-actions agent-desktop-retirement">{onPreviewAgentRetirement && onRetireAgent && !isCeo && draft.id && <button ref={retirementAction} className="button button-danger" type="button" disabled={busy || retirementBlocked || draftDirty} onClick={() => { void previewRetirement(); }}>预览归档与交接</button>}</div>
    {retirementPreview && <section className="agent-retirement-preview" aria-label="Agent 停用与交接预览">
      <h4 ref={retirementHeading} tabIndex={-1}>归档 Agent · 停用与交接预览</h4>
      {draftDirty && <p role="status">Agent 草稿有未保存修改；请先保存或放弃，再重新预览。</p>}
      <p>{retirementPreview.retirementAllowed ? '当前没有未处理任务，可以确认停用。' : '发现未处理活动；停用已阻止。先在待办中处理或取消允许取消的未启动任务，再重新预览。'}</p>
      <ul>
        {retirementPreview.cards.map((card) => <li key={card.id}>业务卡：{card.title} · {card.projectName || '未绑定项目'} <small>卡片 ID：{card.id}</small></li>)}
        {retirementPreview.reports.map((report) => <li key={report.id}>直属下级：{report.name} · {report.projectName || '全局'} · {report.status} <small>Agent ID：{report.id}</small></li>)}
        {retirementPreview.handoffs.map((task) => <li key={task.id}>任务：{task.id} · {task.status === 'workflow-completed' ? '分步任务已完成'
          : task.status === 'workflow-archived' ? '分步任务已归档'
          : task.status === 'workflow-manual-delivery' ? '本轮已由负责人手动交付' : task.status}</li>)}
        {retirementPreview.subagentRuns.map((task) => <li key={task.delegationId}>子任务：{task.delegationId} · {task.status}</li>)}
        {retirementPreview.continuationReceipts.map((receipt) => <li key={receipt.receiptId}>续作回执：{receipt.receiptId} · {receipt.status} · {receipt.handoffStatus}</li>)}
      </ul>
      {retirementPreview.requiresSuccessor ? <label>接任 Agent<select value={retirementSuccessorId} disabled={busy || draftDirty || !retirementPreview.retirementAllowed} onChange={(event) => setRetirementSuccessorId(event.target.value)}>
        <option value="">请选择接任 Agent</option>{retirementPreview.successorCandidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name} · {candidate.projectName || '全局'}</option>)}
      </select></label> : <p>该 Agent 没有负责卡片或直属下级，可在明确确认后直接停用。</p>}
      {retirementPreview.requiresSuccessor && retirementPreview.successorCandidates.length === 0 && <p role="alert">没有同时符合项目负责范围与组织关系要求的接任 Agent；当前配置保持不变。</p>}
      <details><summary>核验摘要</summary><code>{retirementPreview.previewDigest}</code></details>
      <AgentLifecycleControls key={retirementPreview.previewDigest} label="确认归档并交接（停用）" danger busy={busy}
        blocked={retirementBlocked || draftDirty || !retirementPreview.retirementAllowed}
        canConfirm={!retirementPreview.requiresSuccessor || retirementPreview.successorCandidates.some((candidate) => candidate.id === retirementSuccessorId)}
        input={{ agentId: draft.id, successorAgentId: retirementSuccessorId || null, expectedPreviewDigest: retirementPreview.previewDigest }}
        onConfirm={onRetireAgent} onClose={() => { setRetirementPreview(null); setRetirementSuccessorId(''); }} />
    </section>}
    {draftDirty && <button className="text-link agent-draft-return" type="button"
      onClick={() => (confirmDiscard ? continueEditing.current : saveControl.current?.disabled ? cancelControl.current : saveControl.current)?.focus()}>转到保存与取消</button>}
  </div>;
}

function AgentTemplateRevision({ api, draft, savedAgent, skills, busy, onDraftChange }) {
  const [candidate, setCandidate] = useState(null);
  const [selected, setSelected] = useState([]);
  const current = draft.templateSource === undefined ? savedAgent.templateSource : draft.templateSource;
  const detail = candidate && resolveAgentPresetSkills(candidate.profile.skills, skills, { allowManualSelection: true });
  const resolvedSkills = detail && [...new Set([...(draft.skillIds ?? []), ...detail.skillIds])];
  const fields = candidate && [
    ['description', '职责', candidate.profile.description],
    ['deliverables', '交付要求', candidate.profile.deliverables],
    ['instructions', '岗位指令', candidate.profile.instructions],
    ['skillIds', '匹配技能', resolvedSkills],
  ].filter(([field, , incoming]) => JSON.stringify(draft[field]) !== JSON.stringify(incoming)
    && (field !== 'skillIds' || resolvedSkills.length <= MAX_AGENT_SKILLS));
  return <section className="agent-profile-advanced" aria-label="Agent 模板版本">
    <p>配置来源：{current ? current.templateId + ' v' + current.version : '手动配置'}</p>
    <AgentTemplateCatalog api={api} application busy={busy} onPreview={(profile, origin) => {
      const { templateId, version, digest } = origin;
      const source = { templateId, version, digest };
      if (!validAgentTemplateSource(source)) return;
      setCandidate({ profile, source }); setSelected([]);
    }} />
    {candidate && <fieldset>
      <legend>{candidate.profile.name} · v{candidate.source.version}</legend>
      <p>选择要带入的字段。保存前可在当前成员核对分工、工具和权限。</p>
      {fields.map(([field, label, incoming]) => <details key={field}>
        <summary>{label}</summary>
        <p>当前：{field === 'skillIds' ? (draft.skillIds ?? []).map(id => skills?.find(skill => skill.id === id)?.name || id).join('、') : (draft[field] || '未填写')}</p>
        <p>模板：{field === 'skillIds' ? incoming.map(id => skills?.find(skill => skill.id === id)?.name || id).join('、') : (incoming || '未填写')}</p>
        <label><input type="checkbox" checked={selected.includes(field)} disabled={busy}
          onChange={event => setSelected(old => event.target.checked ? [...old, field] : old.filter(item => item !== field))} />带入{label}</label>
      </details>)}
      {detail.unresolvedSkills.length > 0 && <p>待核对技能：{detail.unresolvedSkills.join('、')}</p>}
      {resolvedSkills.length > MAX_AGENT_SKILLS && <p>技能超出上限。请在岗位与组织中手动选择。</p>}
      <button className="button" type="button" disabled={busy || (fields.length > 0 && !selected.length)} onClick={() => {
        const values = fields.filter(([field]) => selected.includes(field)).map(([field, , value]) => [field, value]);
        onDraftChange({ ...draft, ...Object.fromEntries(values), templateSource: candidate.source });
        setCandidate(null);
      }}>带入模板版本</button>
    </fieldset>}
  </section>;
}

function AgentProfileHistory({ draft, savedAgent, organizationCatalog, busy, draftBlocked, onDraftChange, onUseInstructions, onList, onRead }) {
  const [versions, setVersions] = useState(null);
  const [selectedId, setSelectedId] = useState('');
  const [loaded, setLoaded] = useState(null);
  const [phase, setPhase] = useState('');
  const [error, setError] = useState('');
  const request = useRef(null);
  const listButton = useRef(null);
  const readButton = useRef(null);
  const stopButton = useRef(null);
  useEffect(() => () => {
    const pending = request.current;
    request.current = null;
    pending?.abort();
  }, []);

  const readHistory = async (kind) => {
    if (request.current || busy || draftBlocked) return;
    const isList = kind === 'list';
    if (!isList && !selectedId) return;
    const controller = new AbortController();
    request.current = controller;
    setPhase(kind);
    setError('');
    if (!isList) setLoaded(null);
    try {
      if (isList) {
        const list = await readWithDeadline(() => onList(draft.id), controller);
        if (request.current !== controller) return;
        if (!Array.isArray(list) || list.some((version) => version?.agentId !== draft.id || !version.versionId)) throw new Error('agent-profile-version-list-invalid');
        const nextId = list.some((version) => version.versionId === selectedId) ? selectedId : list[0]?.versionId ?? '';
        setVersions(list);
        setSelectedId(nextId);
        if (nextId !== selectedId) setLoaded(null);
      } else {
        const version = await readWithDeadline(() => onRead({ agentId: draft.id, versionId: selectedId }), controller);
        if (request.current !== controller) return;
        if (version?.agentId !== draft.id || version.versionId !== selectedId
          || !Array.isArray(version.profile?.skillIds) || typeof version.instructions !== 'string') {
          throw new Error('agent-profile-version-mismatch');
        }
        setLoaded(version);
      }
    } catch (reason) {
      if (request.current !== controller || reason?.name === 'AbortError') return;
      const target = isList ? '版本列表' : '所选版本';
      const action = isList ? '查看保存版本' : '读取所选版本';
      setError(`${target}${reason?.name === 'TimeoutError' ? '读取超过 15 秒' : '读取失败'}。可在原处重新选择「${action}」。`);
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (document.activeElement === stopButton.current) (isList ? listButton : readButton).current?.focus();
        setPhase('');
      }
    }
  };

  const restore = () => {
    if (!loaded || busy || request.current || draftBlocked) return;
    try {
      onDraftChange(applyAgentProfileVersionToDraft(draft, loaded, organizationCatalog, savedAgent?.templateSource));
      setError('');
    } catch (reason) {
      const code = reason?.message;
      setError(code === 'agent-profile-version-position-unavailable' || code === 'agent-profile-version-skill-unavailable'
        ? '历史版本引用了当前不可用的岗位或技能。请先核对配置，当前草稿未更改。'
        : '所选版本与当前 Agent 不匹配。当前草稿未更改。');
    }
  };

  const fieldValue = (field, value) => {
    if (field === 'positionId') return organizationCatalog?.positions?.find((item) => item.id === value)?.name ?? (value ? `当前不可用（${value}）` : '未配置');
    if (field === 'skillIds') return (value ?? []).map((id) => organizationCatalog?.skills?.find((item) => item.id === id)?.name ?? `当前不可用（${id}）`).join('、') || '未配置';
    if (field === 'color') return value || '未设置';
    return value || '未填写';
  };
  const differences = loaded && savedAgent ? [
    ['name', '名称', savedAgent.name, loaded.profile.name],
    ['description', '职责', savedAgent.description, loaded.profile.description],
    ['deliverables', '交付内容', savedAgent.deliverables, loaded.profile.deliverables],
    ['positionId', '岗位', savedAgent.positionId ?? null, loaded.profile.positionId ?? null],
    ['skillIds', '技能', savedAgent.skillIds ?? [], loaded.profile.skillIds],
    ['color', '颜色', savedAgent.color ?? null, loaded.profile.color ?? null],
    ['instructions', '岗位指令', savedAgent.instructions ?? '', loaded.instructions],
  ].filter(([field, , current, historical]) => Array.isArray(current)
    ? current.length !== historical.length || current.some((value, index) => value !== historical[index])
    : current !== historical) : null;
  const instructionsDiffer = Boolean(loaded && savedAgent && (savedAgent.instructions ?? '') !== loaded.instructions);

  return <details className="agent-profile-advanced agent-profile-history">
    <summary>已保存的版本</summary>
    <p>版本记录从后续手动保存开始。选择「带入编辑草稿」后可先检查内容，再保存为新版。带入前后的权限和启用状态相同。</p>
    <div className="agent-management-actions"><button ref={listButton} className="button" type="button" disabled={busy || draftBlocked} aria-disabled={Boolean(phase)} onClick={() => { void readHistory('list'); }}>查看保存版本</button></div>
    {versions && (versions.length ? <>
      <label>选择版本<select disabled={busy || Boolean(phase) || draftBlocked} value={selectedId} onChange={(event) => { setSelectedId(event.target.value); setLoaded(null); setError(''); }}>
        {versions.map((version) => <option key={version.versionId} value={version.versionId}>第 {version.versionNumber} 版 · {version.name} · {version.createdAt}</option>)}
      </select></label>
      <div className="agent-management-actions"><button ref={readButton} className="button" type="button" disabled={busy || draftBlocked || !selectedId} aria-disabled={Boolean(phase)} onClick={() => { void readHistory('version'); }}>读取所选版本</button>
        <button className="button" type="button" disabled={busy || Boolean(phase) || draftBlocked || !loaded} onClick={restore}>带入编辑草稿</button></div>
    </> : <p>还没有保存版本。手动保存后可在这里查看。</p>)}
    <div role="status" aria-live="polite">{phase ? (phase === 'list' ? '正在读取版本列表…' : '正在读取所选版本…') : loaded ? `已读到第 ${loaded.versionNumber} 版。` : ''}</div>
    {phase && <button ref={stopButton} className="button" type="button" onClick={() => request.current?.abort()}>停止等待</button>}
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {draftBlocked && <p className="note">请先保存或放弃当前草稿，再使用已保存的版本。</p>}
    {loaded && <section className="agent-profile-history-preview" aria-label="所选保存版本内容">
      <h5>第 {loaded.versionNumber} 版：{loaded.profile.name}</h5>
      {loaded.profile.templateSource && <p>配置来源：{loaded.profile.templateSource.templateId} v{loaded.profile.templateSource.version}</p>}
      <p>职责：{loaded.profile.description || '未填写'}</p>
      <p>交付内容：{loaded.profile.deliverables || '未填写'}</p>
      <p>岗位：{organizationCatalog?.positions?.find((item) => item.id === loaded.profile.positionId)?.name ?? (loaded.profile.positionId ? `当前不可用（${loaded.profile.positionId}）` : '未配置')}</p>
      <p>技能：{loaded.profile.skillIds.map((id) => organizationCatalog?.skills?.find((item) => item.id === id)?.name ?? `当前不可用（${id}）`).join('、') || '未配置'}</p>
      <details><summary>查看该版本的岗位指令</summary>
        {instructionsDiffer ? <div><small>当前已保存</small><pre>{savedAgent.instructions || '未填写'}</pre><small>所选历史版本</small><pre>{loaded.instructions || '未填写'}</pre>
          <button className="button" type="button" disabled={busy || Boolean(phase) || draftBlocked} onClick={() => {
            setError('');
            onUseInstructions(loaded.instructions);
          }}>仅带入岗位指令</button>
          <p>只替换草稿里的指令。核对后可手动保存为新版。</p></div>
          : <pre>{loaded.instructions || '未填写'}</pre>}
      </details>
      <section className="agent-profile-history-differences" aria-label="与当前已保存配置的差异">
        <h5>与当前已保存配置的差异</h5>
        {differences !== null && <p>对照以本页读取的已保存配置为准。</p>}
        {differences === null ? <p>未取得当前已保存配置，暂无法比较差异。</p> : differences.length ? <ul>{differences.map(([field, label, current, historical]) => <li key={field}>
          <strong>{label}</strong>
          {field === 'instructions' ? <p><small>当前已保存与所选历史版本不同，内容见上方指令预览</small></p>
            : <p><small>当前已保存</small> {fieldValue(field, current)}<br /><small>所选历史版本</small> {fieldValue(field, historical)}</p>}
        </li>)}</ul> : <p>所选版本与当前已保存配置一致。</p>}
      </section>
    </section>}
  </details>;
}
