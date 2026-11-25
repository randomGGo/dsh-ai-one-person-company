import React, { useEffect, useMemo, useState } from 'react';
import { AGENT_PRESETS, BUILTIN_ASSISTANT_IDENTITY } from '../shared/agent-assistant.mjs';
import { cardSelectionContexts } from './workspace-navigation.mjs';

export function AgentCreationAssistant({ adapter, agents = [], cards = [], busy = false, onUseDraft, onStartEdit }) {
  const [scopeKind, setScopeKind] = useState('none');
  const [scopeId, setScopeId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [profileDraft, setProfileDraft] = useState(null);
  const [draftMode, setDraftMode] = useState(null);
  const [modelInfo, setModelInfo] = useState(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const projects = useMemo(() => [...new Set(cards.map((card) => card.projectName).filter(Boolean))].sort(), [cards]);
  const cardContexts = useMemo(() => cardSelectionContexts(cards, { showProject: true }), [cards]);
  useEffect(() => { adapter.getAssistantModelInfo?.().then(setModelInfo).catch((cause) => setError(cause.message)); }, [adapter]);

  const changeScopeId = (id) => {
    setScopeId(id);
    setProfileDraft(null);
    setDraftMode(null);
  };

  const scope = () => scopeKind === 'none' ? { kind: 'none' }
    : scopeKind === 'project' ? { kind: 'project', projectName: scopeId }
      : { kind: 'card', cardId: scopeId };

  const generate = async (mode) => {
    if (busy || running || !prompt.trim()) return;
    setRunning(true); setError(''); setProfileDraft(null); setDraftMode(null);
    try {
      const authorizedTask = await adapter.createAssistantTask({ scope: scope() });
      const result = await adapter.generateAssistantProfile({ taskId: authorizedTask.taskId, prompt: prompt.trim(), requestId: globalThis.crypto.randomUUID(), mode });
      setProfileDraft(result.profile);
      setDraftMode(mode);
    } catch (cause) { setError(cause.message); }
    finally { setRunning(false); }
  };

  const proposed = profileDraft ? agents.find((agent) => agent.status === 'enabled' && agent.name.trim().toLocaleLowerCase() === profileDraft.name.trim().toLocaleLowerCase()) : null;
  const sameProject = profileDraft?.projectName ? agents.filter((agent) => agent.status === 'enabled' && agent.projectName === profileDraft.projectName && agent.id !== proposed?.id).slice(0, 3) : [];

  return <section className="agent-creation-assistant" aria-label="Agent 创建助手">
    <div className="section-title"><div><p className="eyebrow">内置助手</p><h3>{BUILTIN_ASSISTANT_IDENTITY.name}</h3></div></div>
    <p className="note">{BUILTIN_ASSISTANT_IDENTITY.role}只生成待检查草稿；创建仍使用上方 Agent 表单。</p>
    <details className="agent-assistant-presets"><summary>固定职责预设</summary><ul>{AGENT_PRESETS.map((preset) => <li key={preset.id}><b>{preset.label}</b><span>{preset.deliverables}</span></li>)}</ul></details>
    <label>任务范围<select disabled={running || busy} value={scopeKind} onChange={(event) => { setScopeKind(event.target.value); changeScopeId(''); }}>
      <option value="none">不关联项目或卡片（不读取工作区资料）</option><option value="project">选一个项目</option><option value="card">选一张业务卡</option>
    </select></label>
    {scopeKind === 'project' && <label>项目<select disabled={running || busy} value={scopeId} onChange={(event) => changeScopeId(event.target.value)}><option value="">选择项目</option>{projects.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>}
    {scopeKind === 'card' && <label>业务卡<select disabled={running || busy} value={scopeId} onChange={(event) => changeScopeId(event.target.value)}><option value="">选择业务卡</option>{cards.map((card) => <option key={card.id} value={card.id}>{[card.title, cardContexts.get(card.id)].filter(Boolean).join(' · ')}</option>)}</select></label>}
    <label>用一句话说明职责<textarea rows={3} maxLength={1200} value={prompt} disabled={running || busy} onChange={(event) => { setPrompt(event.target.value); setProfileDraft(null); setDraftMode(null); }} placeholder="例如：帮我整理项目资料，核对来源和缺失项，并把待确认内容列出来。" /></label>
    <div className="agent-assistant-actions">
      <button className="button" type="button" disabled={busy || running || !prompt.trim() || scopeKind !== 'none' && !scopeId} onClick={() => generate('synthetic')}>用本地合成示例生成草稿</button>
      {modelInfo?.localModelAvailable && <button className="button" type="button" disabled={busy || running || !prompt.trim() || scopeKind !== 'none' && !scopeId} onClick={() => generate('local-model')}>用已配置模型生成</button>}
    </div>
    <small className="note">合成示例为本地样例。{modelInfo?.localModelAvailable ? `点击模型生成时才发送所选范围摘要；当前模型：${modelInfo.localModelId}。` : '未配置模型，仍可使用合成示例。'}</small>
    {modelInfo?.modelConfigError && <p className="notice notice-error" role="status">模型配置不可用：{modelInfo.modelConfigError}。合成示例仍可使用。</p>}
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {profileDraft && <div className="agent-assistant-draft" aria-label="可编辑的 Agent 草稿">
      <h4>{draftMode === 'synthetic' ? '合成示例草稿（尚未创建）' : '模型草稿（尚未创建）'}</h4><p><b>{profileDraft.name}</b> · {profileDraft.projectName || '未关联项目'}</p><p>{profileDraft.description}</p><p><b>交付：</b>{profileDraft.deliverables}</p><p><b>说明：</b>{profileDraft.instructions}</p>
      {proposed && <p>已有同名 Agent「{proposed.name}」可复用。<button type="button" className="text-link" onClick={() => onStartEdit?.(proposed)}>打开现有配置</button></p>}
      {sameProject.length > 0 && <p>同项目已有 Agent：{sameProject.map((agent) => <button key={agent.id} type="button" className="text-link" onClick={() => onStartEdit?.(agent)}>{agent.name}</button>)}</p>}
      <button className="button button-primary" type="button" disabled={busy} onClick={() => onUseDraft(profileDraft)}>带入 Agent 配置表单并检查</button>
    </div>}
  </section>;
}
