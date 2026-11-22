import React, { useEffect, useState } from 'react';

export function AgentLocalTextModel({ adapter, agentId, agentName, busy, hideWhenUnavailable = false }) {
  const [models, setModels] = useState(null);
  const [savedModelId, setSavedModelId] = useState(null);
  const [draftModelId, setDraftModelId] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let current = true;
    setLoading(true);
    setNotice('');
    Promise.all([adapter.listLocalTextModels(), adapter.getAgentLocalTextModel(agentId)]).then(([available, assigned]) => {
      if (!current) return;
      const modelId = assigned?.modelId ?? null;
      setModels(available ?? { providerId: null, defaultModelId: null, modelIds: [] });
      setSavedModelId(modelId);
      setDraftModelId(modelId ?? '');
    }).catch((error) => { if (current) setNotice(error.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [adapter, agentId]);

  const save = async () => {
    setSaving(true);
    setNotice('');
    try {
      const next = await adapter.setAgentLocalTextModel({ agentId, modelId: draftModelId || null, expectedModelId: savedModelId });
      setSavedModelId(next?.modelId ?? null);
      setDraftModelId(next?.modelId ?? '');
      setNotice('本机模型指派已保存。');
    } catch (error) {
      setNotice(error.message);
    } finally { setSaving(false); }
  };

  if (!agentId) return null;
  const modelIds = Array.isArray(models?.modelIds) ? models.modelIds : [];
  if (hideWhenUnavailable && !models?.providerId && modelIds.length === 0 && !savedModelId) return null;
  const currentValid = !draftModelId || modelIds.includes(draftModelId);
  return <section className="agent-local-text-model" aria-label={`${agentName} 的本机文本模型`}>
    <h4>本机文本模型</h4>
    {loading ? <p role="status">正在读取 Host 已允许的模型…</p> : models?.providerId && modelIds.length > 0 ? <>
      <p className="note">仅能选择 Host 允许的模型；保存不修改密钥或服务地址。</p>
      <label>模型<select disabled={busy || saving} value={draftModelId} onChange={(event) => setDraftModelId(event.target.value)}>
        {draftModelId && !currentValid && <option value={draftModelId} disabled>{draftModelId}（已不在允许列表）</option>}
        <option value="">使用默认模型{models.defaultModelId ? `（${models.defaultModelId}）` : ''}</option>
        {modelIds.map((modelId) => <option key={modelId} value={modelId}>{modelId}</option>)}
      </select></label>
      {draftModelId && !currentValid && <p role="alert">此 Agent 当前指派的模型已不在 Host 允许列表中；请选择可用模型或改用默认模型。</p>}
      <div className="button-row"><button className="button button-primary" type="button" disabled={busy || saving || loading || !currentValid || (draftModelId || null) === savedModelId} onClick={save}>保存本机模型指派</button></div>
    </> : <>
      <p className="execution-isolation-note">Host 尚未提供可选的本机文本模型；模型端点和凭据不在 Agent 设置中配置。</p>
      {savedModelId && <p role="alert">此 Agent 当前指派的模型 {savedModelId} 已不在 Host 允许列表中，执行会失败关闭；不会自动切换模型。</p>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
