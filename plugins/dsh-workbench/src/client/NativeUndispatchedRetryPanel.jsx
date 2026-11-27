import React, { useEffect, useRef, useState } from 'react';
import { readWithDeadline } from './workspace-read.mjs';

function previewFailure(error) {
  if (error?.name === 'TimeoutError') return '检查超过 15 秒。可以重新检查。';
  switch (error?.message) {
    case 'native-retry-failed-native-task-required':
    case 'native-retry-original-session-binding-required':
    case 'native-retry-explicit-admission-denial-proof-required':
      return '暂时无法确认上次请求是否发出。请查看原任务的故障记录。';
    case 'native-retry-unused-inactive-grants-required':
    case 'native-retry-dispatch-receipt-present':
      return '原授权仍有效、已有用量或存在派发回执。请先核对任务的执行授权和回执。';
    case 'native-retry-terminal-queue-required':
    case 'native-retry-session-not-terminal':
    case 'native-retry-state-changed':
      return '原任务或会话状态尚未确认结束。请先核对当前任务状态。';
    case 'native-retry-owner-required':
      return '需要由工作台所有者核对这次准备。';
    case 'native-retry-execution-source-unsupported':
    case 'native-retry-os-grant-unsupported':
    case 'native-retry-specialized-task-unsupported':
    case 'native-retry-reused-session-unsupported':
      return '当前任务类型或会话配置不适用此操作。请查看原任务的故障记录。';
    default:
      return '暂时无法确认能否重新启动。可以重新检查。';
  }
}

export function NativeUndispatchedRetryPanel({ adapter, handoff, busy, onPrepared }) {
  const [history, setHistory] = useState([]);
  const [review, setReview] = useState(null);
  const [confirmed, setConfirmed] = useState(false);
  const [pendingReadback, setPendingReadback] = useState(null);
  const [working, setWorking] = useState(null);
  const [message, setMessage] = useState('');
  const heading = useRef(null);
  const actionControl = useRef(null);
  const reviewRegion = useRef(null);
  const focusOrigin = useRef(null);
  const latestHistoryRead = useRef(0);
  const operationController = useRef(null);
  const supported = ['previewUndispatchedNativeRetry', 'prepareUndispatchedNativeRetry', 'listUndispatchedNativeRetryHistory']
    .every((method) => typeof adapter[method] === 'function');
  useEffect(() => {
    const controller = new AbortController();
    const read = ++latestHistoryRead.current;
    setReview(null); setConfirmed(false);
    if (supported) readWithDeadline(() => adapter.listUndispatchedNativeRetryHistory(handoff.id), controller)
      .then((value) => { if (latestHistoryRead.current === read && Array.isArray(value)) setHistory(value); })
      .catch(() => {
        if (latestHistoryRead.current === read && controller.signal.reason?.name !== 'AbortError') {
          setMessage((current) => current || '暂时无法读取失败历史。仍可检查能否重新启动。');
        }
      });
    return () => controller.abort();
  }, [adapter, handoff.id, handoff.execution?.status, supported]);
  useEffect(() => () => operationController.current?.abort(), [adapter, handoff.id]);
  useEffect(() => {
    const origin = focusOrigin.current;
    if (!origin || working) return;
    focusOrigin.current = null;
    if (document.activeElement === origin || document.activeElement === document.body) {
      (reviewRegion.current ?? actionControl.current ?? heading.current)?.focus();
    }
  }, [working]);
  if (!supported || handoff.execution?.status !== 'failed' && history.length === 0 && !pendingReadback) return null;
  function begin(event, phase) {
    focusOrigin.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
    setWorking(phase);
    setMessage('');
  }
  function readOperation(request) {
    const controller = new AbortController();
    operationController.current = controller;
    return readWithDeadline(request, controller);
  }
  async function inspect(event) {
    begin(event, 'preview');
    setReview(null); setConfirmed(false);
    try { setReview(await readOperation(() => adapter.previewUndispatchedNativeRetry(handoff.id))); }
    catch (error) {
      if (error?.name !== 'AbortError') setMessage(previewFailure(error));
    }
    finally { setWorking(null); }
  }
  async function showPrepared(receiptId) {
    setPendingReadback({ receiptId });
    try {
      await readOperation((signal) => onPrepared(handoff.id, signal));
      setPendingReadback(null);
      setMessage('已保留旧失败并恢复待启动；本次准备未签发授权或启动任务。');
    } catch (error) {
      if (error?.name !== 'AbortError') setMessage('已确认重新准备。暂时无法读取当前任务状态，可继续重新读取。');
    }
  }
  async function reconcilePreparation(digest) {
    let records;
    ++latestHistoryRead.current;
    try { records = await readOperation(() => adapter.listUndispatchedNativeRetryHistory(handoff.id)); }
    catch (error) {
      if (error?.name === 'AbortError') return;
    }
    if (Array.isArray(records)) {
      setHistory(records);
      const receipt = records.find((record) => record.handoffId === handoff.id && record.previewDigest === digest && record.receiptId);
      if (receipt) {
        await showPrepared(receipt.receiptId);
        return;
      }
    }
    setPendingReadback({ digest });
    setMessage('重新准备结果尚未确认。请核对本次准备回执。');
  }
  async function checkPreparation(event) {
    begin(event, pendingReadback.receiptId ? 'refresh' : 'check');
    try {
      if (pendingReadback.receiptId) await showPrepared(pendingReadback.receiptId);
      else await reconcilePreparation(pendingReadback.digest);
    }
    finally { setWorking(null); }
  }
  async function prepare(event) {
    const digest = review.previewDigest;
    begin(event, 'prepare');
    setPendingReadback({ digest }); setReview(null); setConfirmed(false);
    try {
      let receipt;
      try {
        receipt = await readOperation(() => adapter.prepareUndispatchedNativeRetry({ handoffId: handoff.id, expectedPreviewDigest: digest, reviewed: confirmed }));
      } catch (error) {
        if (error?.name === 'AbortError') return;
        // The Host may have saved the receipt before the reply was lost.
      }
      if (receipt?.handoffId === handoff.id && receipt.receiptId && (receipt.started === false || receipt.alreadyPrepared === true)) {
        setWorking('refresh');
        await showPrepared(receipt.receiptId);
      } else {
        setWorking('check');
        await reconcilePreparation(digest);
      }
    }
    finally { setWorking(null); }
  }
  const feedback = ({
    preview: '正在检查能否重新启动…',
    prepare: '正在提交重新准备…',
    check: '正在核对本次准备回执…',
    refresh: '正在读取当前任务状态…',
  })[working] ?? message;
  return <section className="workspace-form-section" aria-labelledby={`retry-task-${handoff.id}`}>
    <h4 id={`retry-task-${handoff.id}`} ref={heading} tabIndex={-1}>重新启动任务</h4>
    {handoff.execution?.status === 'failed' && <p>检查上次请求是否发出，以及是否需要重新授权。检查只读取原任务记录。</p>}
    {history.map((item) => <details key={item.receiptId}>
      <summary>已保留的失败尝试 · {item.createdAt}</summary>
      <p>{item.previousExecution.error} · {item.terminalEvidence.errorCode}</p>
      <small>Session：{item.previousExecution.sessionId} · request：{item.previousExecution.requestId}</small>
    </details>)}
    {pendingReadback?.receiptId && <small>已确认准备回执 <code>{pendingReadback.receiptId}</code></small>}
    {pendingReadback ? <button ref={actionControl} className="button" type="button" disabled={busy || Boolean(working)} onClick={checkPreparation}>
      {pendingReadback.receiptId ? '重新读取任务状态' : '核对重新准备结果'}
    </button>
      : handoff.execution?.status === 'failed' && <button ref={actionControl} className="button" type="button" disabled={busy || Boolean(working)} onClick={inspect}>检查能否重新启动</button>}
    {review && <div ref={reviewRegion} role="region" aria-label="重新准备核对结果" tabIndex={-1}>
      <p>已确认上次模型请求未发出，旧授权已失效。恢复待启动后，需要重新授权并选择新会话。</p>
      <details><summary>查看上次失败记录</summary><p>{review.execution.error} · {review.terminalEvidence.errorCode}</p></details>
      <label><input type="checkbox" checked={confirmed} disabled={busy || Boolean(working)} onChange={(event) => setConfirmed(event.target.checked)} />我已核对旧失败；本次只恢复待启动，不自动执行</label>
      <button className="button" type="button" disabled={busy || Boolean(working) || !confirmed} onClick={prepare}>保留失败并恢复待启动</button>
    </div>}
    {feedback && <p role="status">{feedback}</p>}
  </section>;
}
