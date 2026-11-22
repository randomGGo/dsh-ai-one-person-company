import React, { useEffect, useState } from 'react';

export function NativeUndispatchedRetryPanel({ adapter, handoff, busy, onPrepared }) {
  const [history, setHistory] = useState([]);
  const [review, setReview] = useState(null);
  const [confirmed, setConfirmed] = useState(false);
  const [pendingReadback, setPendingReadback] = useState(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState('');
  const supported = ['previewUndispatchedNativeRetry', 'prepareUndispatchedNativeRetry', 'listUndispatchedNativeRetryHistory']
    .every((method) => typeof adapter[method] === 'function');
  useEffect(() => {
    let active = true;
    setReview(null); setConfirmed(false);
    if (supported) Promise.resolve(adapter.listUndispatchedNativeRetryHistory(handoff.id))
      .then((value) => { if (active) setHistory(value); })
      .catch(() => { if (active) setMessage((current) => current || '历史尝试暂不可读取；请刷新后核对。'); });
    return () => { active = false; };
  }, [adapter, handoff.id, handoff.execution?.status, supported]);
  if (!supported || handoff.execution?.status !== 'failed' && history.length === 0 && !pendingReadback) return null;
  async function inspect() {
    setWorking(true); setReview(null); setConfirmed(false); setMessage('');
    try { setReview(await adapter.previewUndispatchedNativeRetry(handoff.id)); }
    catch (error) { setMessage(`暂不能重新准备：${error.message}`); }
    finally { setWorking(false); }
  }
  async function showPrepared(receiptId) {
    setPendingReadback({ receiptId });
    try {
      await onPrepared(handoff.id);
      setPendingReadback(null);
      setMessage('已保留旧失败并恢复待启动；本次准备未签发授权或启动任务。');
    } catch { setMessage('已确认重新准备；暂时无法读取当前任务状态。'); }
  }
  async function reconcilePreparation(digest) {
    let records;
    try { records = await adapter.listUndispatchedNativeRetryHistory(handoff.id); }
    catch { /* Keep the submitted attempt available for another read. */ }
    if (Array.isArray(records)) {
      setHistory(records);
      const receipt = records.find((record) => record.handoffId === handoff.id && record.previewDigest === digest && record.receiptId);
      if (receipt) {
        await showPrepared(receipt.receiptId);
        return;
      }
    }
    setPendingReadback({ digest });
    setMessage('重新准备结果尚未确认。可以继续核对原失败回执。');
  }
  async function checkPreparation() {
    setWorking(true);
    try {
      if (pendingReadback.receiptId) await showPrepared(pendingReadback.receiptId);
      else await reconcilePreparation(pendingReadback.digest);
    }
    finally { setWorking(false); }
  }
  async function prepare() {
    const digest = review.previewDigest;
    setWorking(true); setMessage(''); setReview(null); setConfirmed(false);
    let receipt;
    try {
      receipt = await adapter.prepareUndispatchedNativeRetry({ handoffId: handoff.id, expectedPreviewDigest: digest, reviewed: confirmed });
    } catch { /* The Host may have saved the receipt before the reply was lost. */ }
    try {
      if (receipt?.handoffId === handoff.id && receipt.receiptId && (receipt.started === false || receipt.alreadyPrepared === true)) {
        await showPrepared(receipt.receiptId);
      } else await reconcilePreparation(digest);
    }
    finally { setWorking(false); }
  }
  return <section className="workspace-form-section" aria-label="未派发任务重新准备">
    <h4>未派发任务重新准备</h4>
    <p>仅适用于可核实的 Native 模型准入拒绝，且原授权均未用、已失效。保留原任务和失败记录；恢复待启动后仍需重新授权并选择新会话，不会自动执行。</p>
    {history.map((item) => <details key={item.receiptId}>
      <summary>已保留的失败尝试 · {item.createdAt}</summary>
      <p>{item.previousExecution.error} · {item.terminalEvidence.errorCode}</p>
      <small>Session：{item.previousExecution.sessionId} · request：{item.previousExecution.requestId}</small>
    </details>)}
    {pendingReadback?.receiptId && <small>已确认准备回执 <code>{pendingReadback.receiptId}</code></small>}
    {pendingReadback ? <button className="button" type="button" disabled={busy || working} onClick={checkPreparation}>
      {pendingReadback.receiptId ? '重新读取任务状态' : '核对重新准备结果'}
    </button>
      : handoff.execution?.status === 'failed' && <button className="button" type="button" disabled={busy || working} onClick={inspect}>核对派发前失败</button>}
    {review && <div role="region" aria-label="重新准备核对结果">
      <p>原失败：{review.execution.error} · 已核实：{review.terminalEvidence.errorCode}</p>
      <p>原授权请求使用量均为 0；这不会重置原预算，也不代表供应方免费。</p>
      <label><input type="checkbox" checked={confirmed} disabled={busy || working} onChange={(event) => setConfirmed(event.target.checked)} />我已核对旧失败；本次只恢复待启动，不自动执行</label>
      <button className="button" type="button" disabled={busy || working || !confirmed} onClick={prepare}>保留失败并恢复待启动</button>
    </div>}
    {message && <p role="status">{message}</p>}
  </section>;
}
