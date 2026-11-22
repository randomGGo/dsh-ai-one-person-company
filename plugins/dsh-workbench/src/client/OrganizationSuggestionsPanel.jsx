import React, { useMemo, useState } from 'react';
import { suggestOrganizationForTask } from '../shared/organization-suggestions.mjs';

const MAX_AGENT_SKILLS = 12;

function matchedEvidence(item) {
  return [item.position?.name, ...(item.skills ?? []).map((skill) => skill.name), ...(item.cards ?? []).map((card) => card.title)]
    .filter(Boolean).join('、');
}

export function OrganizationSuggestionsPanel({ agents = [], cards = [], organizationCatalog = {}, busy = false,
  onEditAgentDraft, onPrepareTemporaryTask, onCreateAgentDraft } = {}) {
  const projects = useMemo(() => [...new Set(cards.map((card) => card.projectName).filter(Boolean))].sort(), [cards]);
  const [projectName, setProjectName] = useState('');
  const [goal, setGoal] = useState('');
  const [requestedPositionId, setRequestedPositionId] = useState('');
  const [requestedSkillIds, setRequestedSkillIds] = useState([]);
  const [reasonByCard, setReasonByCard] = useState({});
  const [analysis, setAnalysis] = useState(null);
  const [temporaryAgentByCard, setTemporaryAgentByCard] = useState({});
  const catalogChanged = analysis && (analysis.skills !== organizationCatalog.skills || analysis.positions !== organizationCatalog.positions);
  const result = catalogChanged ? null : analysis?.result;
  const selectableSkills = (organizationCatalog.skills ?? [])
    .filter((skill) => skill.catalog?.status !== 'disabled' || requestedSkillIds.includes(skill.id));

  const analyze = () => {
    if (!projectName || !goal.trim() || goal.length > 500) return;
    setAnalysis({ skills: organizationCatalog.skills, positions: organizationCatalog.positions,
      result: suggestOrganizationForTask({ projectName, goal: goal.trim(), agents, cards, organizationCatalog,
        requestedPositionIds: requestedPositionId ? [requestedPositionId] : [], requestedSkillIds }) });
  };
  const selectProject = (value) => {
    setProjectName(value);
    setAnalysis(null);
    setTemporaryAgentByCard({});
    setReasonByCard({});
    setRequestedPositionId('');
    setRequestedSkillIds([]);
  };
  const editAgent = (agentId, addSkillIds) => onEditAgentDraft?.({ agentId, ...(addSkillIds ? { addSkillIds } : {}) });

  return <details className="agent-assistant-presets organization-suggestions-panel">
    <summary>组织配置建议（依据现有配置）</summary>
    <p className="note">建议按已有岗位、技能和名称匹配；仅带入草稿或任务，不会写入数据，也不代表权限判断。</p>
    <details className="agent-management-info"><summary>匹配规则</summary><p>规则不代表AI语义理解、能力或权限判断；请核对下方依据与缺项。</p></details>
    <label>项目<select disabled={busy || !projects.length} value={projectName} onChange={(event) => selectProject(event.target.value)}>
      <option value="">选择项目</option>{projects.map((name) => <option key={name} value={name}>{name}</option>)}
    </select></label>
    {!projects.length && <p className="note">当前没有可选择的项目卡片。</p>}
    {projects.length > 0 && !projectName && <p className="note">先选择项目，再输入目标查看有依据的建议。</p>}
    <label>目标<textarea rows={3} maxLength={500} value={goal} disabled={busy}
      onChange={(event) => { setGoal(event.target.value.slice(0, 500)); setAnalysis(null); }}
      placeholder="描述本项目当前要完成的目标。" /></label>
    <label>明确岗位需求（可选）<select disabled={busy} value={requestedPositionId}
      onChange={(event) => { setRequestedPositionId(event.target.value); setAnalysis(null); }}>
      <option value="">不指定岗位</option>{(organizationCatalog.positions ?? []).map((position) =>
        <option key={position.id} value={position.id}>{position.name}</option>)}
    </select></label>
    <fieldset className="agent-profile-skills">
      <legend>明确技能需求（可多选）</legend>
      {selectableSkills.length ? selectableSkills.map((skill) =>
        <label className="agent-profile-check" key={skill.id}><input type="checkbox" disabled={busy}
          checked={requestedSkillIds.includes(skill.id)} onChange={(event) => {
            setRequestedSkillIds((current) => event.target.checked ? [...new Set([...current, skill.id])] : current.filter((id) => id !== skill.id));
            setAnalysis(null);
          }} /><span>{skill.name}<small>{skill.catalog?.status === 'disabled' ? '已停用，请取消选择' : skill.description || '未填写说明'}</small></span></label>)
        : <p className="note">暂无可用技能；可只按岗位或目标名称查看建议。</p>}
    </fieldset>
    {projectName && !goal.trim() && <p className="note">请描述目标；没有明确目标时不生成建议。</p>}
    <div className="agent-assistant-actions">
      <button className="button" type="button" disabled={busy || !projectName || !goal.trim()} onClick={analyze}>查看配置建议</button>
    </div>
    {catalogChanged && <p className="notice" role="status">岗位或技能目录已变化，请重新查看配置建议。</p>}
    {result?.needsClarification?.length > 0 && <p className="notice" role="status">{result.needsClarification.join(' ')}</p>}
    {result?.recommendations?.map((item, index) => {
      if (item.kind === 'reuse-agent') {
        const missing = [
          ...(item.evidence.missingPositionIds ?? []).map((id) => organizationCatalog.positions?.find((entry) => entry.id === id)?.name ?? id),
          ...(item.evidence.missingSkillIds ?? []).map((id) => organizationCatalog.skills?.find((entry) => entry.id === id)?.name ?? id),
        ];
        return <div className="agent-assistant-draft" key={`${item.kind}-${item.agentId}`}>
          <h4>{item.evidence.coverage === 'complete' ? '覆盖全部明确需求' : item.evidence.coverage === 'partial' ? '部分匹配，需复核缺项' : '可复用现有 Agent'}</h4><p>{item.evidence.agentName}</p>
          {matchedEvidence(item.evidence) && <p className="note">匹配证据：{matchedEvidence(item.evidence)}</p>}
          {item.evidence.coverage === 'partial' && <p className="note">尚未覆盖：{missing.join('、') || '部分明确需求'}。不要据此视为已满足全部职责。</p>}
          <details className="agent-management-info"><summary>查看记录 ID</summary><code>{item.agentId}</code></details>
          <button className="button" type="button" disabled={busy || !onEditAgentDraft} onClick={() => editAgent(item.agentId)}>打开现有Agent草稿</button>
        </div>;
      }
      if (item.kind === 'add-existing-skill') {
        const agent = agents.find((entry) => entry.id === item.agentId);
        const addSkillIds = item.evidence.skills.map((skill) => skill.id).filter((skillId) => !(agent?.skillIds ?? []).includes(skillId));
        const skillTotal = new Set([...(agent?.skillIds ?? []), ...addSkillIds]).size;
        const tooManySkills = skillTotal > MAX_AGENT_SKILLS;
        return <div className="agent-assistant-draft" key={`${item.kind}-${item.agentId}`}>
          <h4>补充已有技能</h4><p>{item.evidence.agentName} · {item.evidence.skills.map((skill) => skill.name).join('、')}</p>
          {item.evidence.cards.length > 0 && <p className="note">关联卡片：{item.evidence.cards.map((card) => `${card.title}（${card.id}）`).join('、')}</p>}
          {tooManySkills && <p className="notice" role="status">技能总数会超过12项，请在Agent草稿中由Owner调整后再采用。</p>}
          <details className="agent-management-info"><summary>查看记录 ID</summary><code>{item.agentId} · {item.evidence.skills.map((skill) => skill.id).join('、')}</code></details>
          <button className="button" type="button" disabled={busy || !onEditAgentDraft || !agent || tooManySkills || !addSkillIds.length}
            onClick={() => editAgent(item.agentId, addSkillIds)}>带入技能草稿并检查</button>
        </div>;
      }
      if (item.kind === 'review-disabled-agent') {
        return <div className="agent-assistant-draft" key={`${item.kind}-${item.agentId}`}>
          <h4>先复核停用角色</h4><p>{item.evidence.agentName}。此提示不会自动恢复 Agent。</p>
          <details className="agent-management-info"><summary>查看记录 ID</summary><code>{item.agentId}</code></details>
        </div>;
      }
      if (item.kind === 'temporary-executor') {
        const candidates = agents.filter((agent) => item.evidence.candidateAgentIds.includes(agent.id)
          && agent.projectName === projectName && agent.status === 'enabled');
        const selectedCandidate = temporaryAgentByCard[item.cardId];
        const selectedAgentId = candidates.some((agent) => agent.id === selectedCandidate) ? selectedCandidate : candidates[0]?.id || '';
        const reason = reasonByCard[item.cardId] ?? '';
        return <div className="agent-assistant-draft" key={`${item.kind}-${item.cardId}-${index}`}>
          <h4>仅为此卡片考虑临时执行者</h4>
          <p>{item.evidence.card.title} · 当前负责人：{agents.find((agent) => agent.id === item.evidence.card.responsibleAgentId)?.name ?? item.evidence.card.responsibleAgentId ?? '未配置'}</p>
          <details className="agent-management-info"><summary>查看岗位、技能与卡片 ID</summary><code>卡片 {item.cardId} · 负责人 {item.evidence.card.responsibleAgentId ?? '未配置'} · 岗位 {item.evidence.positionIds.join('、') || '无'} · 技能 {item.evidence.skillIds.join('、') || '无'}</code></details>
          <label>本次临时执行者<select disabled={busy || !candidates.length} value={selectedAgentId}
            onChange={(event) => setTemporaryAgentByCard((current) => ({ ...current, [item.cardId]: event.target.value }))}>
            <option value="">选择临时执行者</option>
            {candidates.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {agent.id}</option>)}
          </select></label>
          <label>临时安排理由<textarea rows={2} maxLength={240} value={reason} disabled={busy}
            onChange={(event) => setReasonByCard((current) => ({ ...current, [item.cardId]: event.target.value.slice(0, 240) }))} /></label>
          <button className="button" type="button" disabled={busy || !onPrepareTemporaryTask || !selectedAgentId || !reason.trim()}
            onClick={() => onPrepareTemporaryTask?.({ cardId: item.cardId, agentId: selectedAgentId, goal: goal.trim(), reason: reason.trim() })}>
            带入临时任务草稿
          </button>
        </div>;
      }
      if (item.kind === 'conditional-long-term-role') {
        const tooManySkills = item.draft.skillIds.length > MAX_AGENT_SKILLS;
        return <div className="agent-assistant-draft" key={`${item.kind}-${index}`}>
          <h4>可考虑长期岗位草稿</h4>
          <p>{item.rationale}</p>
          <p className="note">依据：{[...item.evidence.positions.map((position) => position.name), ...item.evidence.skills.map((skill) => skill.name)].join('、') || '暂无岗位或技能'}</p>
          <details className="agent-management-info"><summary>查看岗位与技能 ID</summary><code>{[...item.evidence.positions.map((position) => position.id), ...item.evidence.skills.map((skill) => skill.id)].join('、') || '无'}</code></details>
          {tooManySkills && <p className="notice" role="status">命中技能超过12项，请由Owner调整后再采用草稿。</p>}
          <button className="button button-primary" type="button" disabled={busy || !onCreateAgentDraft || tooManySkills}
            onClick={() => onCreateAgentDraft?.(item.draft)}>确认长期需求并采用草稿</button>
        </div>;
      }
      return null;
    })}
  </details>;
}
