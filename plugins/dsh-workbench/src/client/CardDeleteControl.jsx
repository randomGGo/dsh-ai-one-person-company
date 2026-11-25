import React, { useId, useRef, useState } from 'react';

export function CardDeleteControl({ title, busy, draftPending, onDelete }) {
  const titleId = useId();
  const explanationId = useId();
  const dialog = useRef(null);
  const trigger = useRef(null);
  const cancel = useRef(null);
  const pending = useRef(false);
  const [deletePending, setDeletePending] = useState(false);
  const [failed, setFailed] = useState(false);

  const close = () => {
    if (pending.current) return;
    dialog.current?.close();
    trigger.current?.focus();
  };

  const confirm = async () => {
    if (pending.current || busy || draftPending) return;
    pending.current = true;
    cancel.current?.focus();
    setDeletePending(true);
    setFailed(false);
    try {
      if (await onDelete()) dialog.current?.close();
      else {
        setFailed(true);
        requestAnimationFrame(() => cancel.current?.focus());
      }
    } finally {
      pending.current = false;
      setDeletePending(false);
    }
  };

  return <details className="card-danger-fold">
    <summary>更多操作</summary>
    <button ref={trigger} className="button button-danger card-delete-action" type="button" disabled={busy || draftPending}
      aria-haspopup="dialog" onClick={() => {
        setFailed(false);
        dialog.current.showModal();
        cancel.current.focus();
      }}>删除卡片</button>
    {draftPending && <small>请先保存或放弃当前草稿。</small>}
    <dialog ref={dialog} className="card-delete-dialog" aria-labelledby={titleId} aria-describedby={explanationId}
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <h3 id={titleId}>删除业务卡片？</h3>
      <div id={explanationId}>
        <p>「{title}」将从业务总览移除。</p>
        <p>卡片之间的关联将清理，关联目标回到「待归属」。已保存的任务和快照可在待办查看。</p>
      </div>
      <div role="status">{deletePending && <p>正在删除卡片…</p>}</div>
      {failed && <p className="card-delete-failure" role="alert">未确认卡片已删除。可关闭此窗口并刷新工作台核对。</p>}
      <div className="card-delete-dialog-actions">
        <button ref={cancel} className="button" aria-disabled={deletePending || undefined} type="button" onClick={close}>取消</button>
        <button className="button button-danger card-delete-action" disabled={busy || deletePending || draftPending} type="button" onClick={confirm}>确认删除卡片</button>
      </div>
    </dialog>
  </details>;
}
