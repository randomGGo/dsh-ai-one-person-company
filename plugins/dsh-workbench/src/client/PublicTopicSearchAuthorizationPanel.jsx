import React, { useEffect, useState } from 'react';

const ENDPOINT = 'https://api.deepseek.com/v1/tools';
const EMPTY = [];

function messageFor(error) {
  const code = String(error?.message ?? '');
  return ({
    'public-topic-search-authorization-owner-required': '仅项目 Owner 可以管理此授权。',
    'public-topic-search-authorization-preview-stale': '授权预览已变化或过期，请重新预览。',
    'public-topic-search-authorization-confirmations-required': '请完成全部确认后再签发。',
    'public-topic-search-authorization-preview-required': '请先查看授权预览。',
    'public-topic-search-authorization-input-invalid': '主题、来源域名或有效期不符合要求。',
  })[code] ?? '操作未完成，请刷新授权状态后重试。';
}

export function PublicTopicSearchAuthorizationPanel({ adapter, busy = false, previewMode = false, onUpdated }) {
  const [topic, setTopic] = useState('');
  const [hosts, setHosts] = useState('');
  const [ttlMinutes, setTtlMinutes] = useState('60');
  const [confirmations, setConfirmations] = useState({ synthetic: false, network: false, fees: false });
  const [preview, setPreview] = useState(null);
  const [rows, setRows] = useState(EMPTY);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  const refresh = async () => {
    if (previewMode) { setRows(EMPTY); return; }
    if (typeof adapter?.getPublicTopicSearchAuthorizations !== 'function') {
      setRows(EMPTY);
      return;
    }
    const result = await adapter.getPublicTopicSearchAuthorizations();
    setRows(Array.isArray(result) ? result : EMPTY);
  };

  useEffect(() => { void refresh().catch((reason) => setError(messageFor(reason))); }, [adapter, previewMode]);

  const run = async (action) => {
    setWorking(true);
    setError('');
    try {
      await action();
      await refresh();
      await onUpdated?.();
    } catch (reason) {
      setError(messageFor(reason));
    } finally { setWorking(false); }
  };

  const currentProposal = () => ({
    topic,
    allowedHosts: hosts.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean),
    ttlMinutes: Number(ttlMinutes),
  });
  const clearPreview = () => {
    setPreview(null);
    setConfirmations({ synthetic: false, network: false, fees: false });
  };
  const previewAuthorization = () => run(async () => {
    if (typeof adapter?.previewPublicTopicSearchAuthorization !== 'function') throw new Error('preview-unavailable');
    clearPreview();
    setPreview(await adapter.previewPublicTopicSearchAuthorization(currentProposal()));
  });
  const issueAuthorization = () => run(async () => {
    if (!preview || typeof adapter?.issuePublicTopicSearchAuthorization !== 'function') throw new Error('preview-required');
    await adapter.issuePublicTopicSearchAuthorization({
      expectedPreviewDigest: preview.previewDigest,
      syntheticInputConfirmed: confirmations.synthetic,
      allowNetwork: confirmations.network,
      acknowledgePossibleFees: confirmations.fees,
    });
    setPreview(null);
    setConfirmations({ synthetic: false, network: false, fees: false });
  });
  const revoke = (row) => run(async () => {
    if (typeof adapter?.revokePublicTopicSearchAuthorization !== 'function') throw new Error('revoke-unavailable');
    await adapter.revokePublicTopicSearchAuthorization({ approvalId: row.approvalId, expectedScopeDigest: row.scopeDigest });
  });

  const activeConfirmations = confirmations.synthetic && confirmations.network && confirmations.fees;
  const disabled = busy || working || previewMode;
  return <section className="public-topic-search-authorization" aria-label="公开主题搜索授权">
    <h3>公开主题搜索授权</h3>
    <p>仅提交你在此输入的合成主题。请求发往固定端点 <code>{ENDPOINT}</code>，不附带原会话、任务或业务正文。</p>
    <p>来源域名仅限制结果链接，不改变搜索服务端点。最多允许一次搜索请求；服务可能收费。请求次数不代表金额或 Token 硬上限，当前没有已核实报价。</p>
    {error && <p role="alert">{error}</p>}
    <label>合成搜索主题
      <input disabled={disabled} value={topic} maxLength={120} onChange={(event) => { setTopic(event.target.value); clearPreview(); }} />
    </label>
    <label>允许的结果来源域名（每行一个）
      <textarea disabled={disabled} value={hosts} rows={3} onChange={(event) => { setHosts(event.target.value); clearPreview(); }} />
    </label>
    <label>有效期（分钟，1–1440）
      <input disabled={disabled} type="number" min="1" max="1440" value={ttlMinutes} onChange={(event) => { setTtlMinutes(event.target.value); clearPreview(); }} />
    </label>
    <div className="button-row">
      <button type="button" className="button" disabled={disabled}
        onClick={previewAuthorization}>预览授权范围</button>
    </div>
    {preview && <article className="public-topic-search-authorization__preview">
      <h4>本次授权预览</h4>
      <p>主题：{preview.topic}</p>
      <p>固定端点：{preview.endpointBaseUrl}</p>
      <p>来源域名：{preview.allowedHosts.join('、')}</p>
      <p>有效至：{new Date(preview.expiresAt).toLocaleString()}</p>
      <p>合成输入；不包含原会话；最多一次请求；可能收费，无金额或 Token 硬上限。</p>
      <label><input disabled={disabled} type="checkbox" checked={confirmations.synthetic} onChange={(event) => setConfirmations((value) => ({ ...value, synthetic: event.target.checked }))} />我确认主题是合成输入，不含会话或业务资料。</label>
      <label><input disabled={disabled} type="checkbox" checked={confirmations.network} onChange={(event) => setConfirmations((value) => ({ ...value, network: event.target.checked }))} />我明确允许向上述固定服务发送这一次搜索请求。</label>
      <label><input disabled={disabled} type="checkbox" checked={confirmations.fees} onChange={(event) => setConfirmations((value) => ({ ...value, fees: event.target.checked }))} />我同意这一次搜索可能产生费用；没有已核实报价，也不保证金额或 Token 硬上限。</label>
      <div className="button-row">
        <button type="button" className="button button-primary" disabled={disabled || !activeConfirmations}
          onClick={issueAuthorization}>签发一次性主题授权</button>
      </div>
    </article>}
    <h4>已签发授权</h4>
    {!rows.length ? <p>尚无主题授权。</p> : <ul>
      {rows.map((row) => <li key={row.approvalId}>
        <strong>{row.topic}</strong> · {row.status} · {row.consumed ? `已消费${row.consumedAt ? `（${new Date(row.consumedAt).toLocaleString()}）` : ''}` : '未消费'}
        <span> · 来源：{row.allowedHosts.join('、')}</span>
        {row.status === 'active' && <button type="button" className="button" disabled={disabled}
          onClick={() => revoke(row)}>撤回</button>}
      </li>)}
    </ul>}
  </section>;
}
