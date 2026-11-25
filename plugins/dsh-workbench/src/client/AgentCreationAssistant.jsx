import React, { useEffect, useMemo, useState } from 'react';
import { AGENT_PRESETS, BUILTIN_ASSISTANT_IDENTITY } from '../shared/agent-assistant.mjs';
import { cardSelectionContexts } from './workspace-navigation.mjs';
import { readWithDeadline } from './workspace-read.mjs';

export function AgentCreationAssistant({ adapter, agents = [], cards = [], busy = false, onUseDraft, onStartEdit }) {
  const [scopeKind, setScopeKind] = useState('none');
  const [scopeId, setScopeId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [profileDraft, setProfileDraft] = useState(null);
  const [draftMode, setDraftMode] = useState(null);
  const [modelRead, setModelRead] = useState({ phase: 'idle' });
  const [modelReadRevision, setModelReadRevision] = useState(0);
  const [generationMode, setGenerationMode] = useState(null);
  const [error, setError] = useState('');
  const projects = useMemo(() => [...new Set(cards.map((card) => card.projectName).filter(Boolean))].sort(), [cards]);
  const cardContexts = useMemo(() => cardSelectionContexts(cards, { showProject: true }), [cards]);
  const modelInfo = modelRead.info;
  const running = Boolean(generationMode);
  const modelLoading = modelRead.phase === 'loading';
  useEffect(() => {
    if (!adapter.getAssistantModelInfo) return;
    const controller = new AbortController();
    let active = true;
    setModelRead({ phase: 'loading' });
    readWithDeadline(() => adapter.getAssistantModelInfo(), controller).then((info) => {
      if (active) setModelRead({ phase: 'loaded', info });
    }).catch((cause) => {
      if (active) setModelRead({ phase: 'failed', timedOut: cause?.name === 'TimeoutError' });
    });
    return () => { active = false; controller.abort(); };
  }, [adapter, modelReadRevision]);

  const changeScopeId = (id) => {
    setScopeId(id);
    setProfileDraft(null);
    setDraftMode(null);
  };

  const scope = () => scopeKind === 'none' ? { kind: 'none' }
    : scopeKind === 'project' ? { kind: 'project', projectName: scopeId }
      : { kind: 'card', cardId: scopeId };

  const generate = async (mode) => {
    if (generationBlocked || running || mode === 'local-model' && !modelInfo?.localModelAvailable) return;
    setGenerationMode(mode); setError(''); setProfileDraft(null); setDraftMode(null);
    try {
      const authorizedTask = await adapter.createAssistantTask({ scope: scope() });
      const result = await adapter.generateAssistantProfile({ taskId: authorizedTask.taskId, prompt: prompt.trim(), requestId: globalThis.crypto.randomUUID(), mode });
      setProfileDraft(result.profile);
      setDraftMode(mode);
    } catch (cause) { setError(cause.message); }
    finally { setGenerationMode(null); }
  };

  const generationBlocked = busy || !prompt.trim() || scopeKind !== 'none' && !scopeId;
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
      <button className="button" type="button" disabled={generationBlocked} aria-disabled={running || undefined}
        onClick={() => generate('synthetic')}>用本地合成示例生成草稿</button>
      {modelInfo?.localModelAvailable && <button className="button" type="button" disabled={generationBlocked} aria-disabled={running || undefined}
        onClick={() => generate('local-model')}>用已配置模型生成</button>}
    </div>
    <div role="status">{running ? <p className="note">{generationMode === 'synthetic' ? '正在用本地合成示例生成草稿…' : '正在等待已配置模型生成草稿…'}</p>
      : profileDraft && <p className="note">草稿已生成，可在下方检查。</p>}</div>
    <div role="alert">{error && <p className="notice notice-error">未能生成草稿。职责和任务范围已保留。{error}</p>}</div>
    {adapter.getAssistantModelInfo && <div className="agent-assistant-model-info">
      <small className="note" role="status">{modelLoading ? '正在读取模型配置…'
        : modelRead.phase === 'failed' ? `模型配置读取${modelRead.timedOut ? '超时' : '失败'}。仍可使用本地合成示例。`
          : modelInfo?.modelConfigError ? `模型配置不可用：${modelInfo.modelConfigError}。仍可使用本地合成示例。`
            : modelInfo?.localModelAvailable ? `点击模型生成时才发送所选范围摘要；当前模型：${modelInfo.localModelId}。`
              : modelInfo && '未配置模型，仍可使用本地合成示例。'}</small>
      <button className="text-link" type="button" aria-disabled={modelLoading || running || busy || undefined}
        onClick={() => { if (!modelLoading && !running && !busy) setModelReadRevision((revision) => revision + 1); }}>重读模型配置</button>
    </div>}
    {profileDraft && <div className="agent-assistant-draft" aria-label="可编辑的 Agent 草稿">
      <h4>{draftMode === 'synthetic' ? '合成示例草稿（尚未创建）' : '模型草稿（尚未创建）'}</h4><p><b>{profileDraft.name}</b> · {profileDraft.projectName || '未关联项目'}</p><p>{profileDraft.description}</p><p><b>交付：</b>{profileDraft.deliverables}</p><p><b>说明：</b>{profileDraft.instructions}</p>
      {proposed && <p>已有同名 Agent「{proposed.name}」可复用。<button type="button" className="text-link" onClick={() => onStartEdit?.(proposed)}>打开现有配置</button></p>}
      {sameProject.length > 0 && <p>同项目已有 Agent：{sameProject.map((agent) => <button key={agent.id} type="button" className="text-link" onClick={() => onStartEdit?.(agent)}>{agent.name}</button>)}</p>}
      <button className="button button-primary" type="button" disabled={busy} onClick={() => onUseDraft(profileDraft)}>带入 Agent 配置表单并检查</button>
    </div>}
  </section>;
}
