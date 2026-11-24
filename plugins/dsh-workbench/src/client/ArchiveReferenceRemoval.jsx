import React, { useId, useRef, useState } from 'react';

export function ArchiveReferenceRemoval({ label, source, busy, onRemove, returnFocus }) {
  const titleId = useId();
  const descriptionId = useId();
  const dialog = useRef(null);
  const trigger = useRef(null);
  const cancel = useRef(null);
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);

  const close = () => {
    dialog.current?.close();
    trigger.current?.focus();
  };

  const confirm = async () => {
    if (busy || inFlight.current || unconfirmed) return;
    inFlight.current = true;
    setPending(true);
    cancel.current?.focus();
    try {
      if (!(await onRemove())) {
        setUnconfirmed(true);
        return;
      }
      if (dialog.current?.open) dialog.current.close();
      requestAnimationFrame(() => returnFocus.current?.focus());
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return <>
    <button ref={trigger} className="button" type="button" aria-haspopup="dialog" aria-disabled={busy || pending || undefined}
      aria-label={`${label} ${source}`} onClick={() => {
        if (busy || inFlight.current) return;
        setUnconfirmed(false);
        dialog.current.showModal();
        cancel.current?.focus();
      }}>{label}</button>
    <dialog ref={dialog} className="archive-reference-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={(event) => { event.preventDefault(); if (!inFlight.current) close(); }}>
      <h3 id={titleId}>移除资料引用？</h3>
      <div id={descriptionId}>
        <p>{source}</p>
        <p>只解除这张业务卡片的引用，档案文件保留。</p>
      </div>
      {pending && <p role="status">正在移除引用…</p>}
      {unconfirmed && <p role="alert">未确认引用已移除。请关闭窗口并刷新引用核对。</p>}
      <div className="card-delete-dialog-actions">
        <button ref={cancel} className="button" type="button" aria-disabled={pending || undefined}
          onClick={() => { if (!inFlight.current) close(); }}>{unconfirmed ? '关闭' : '取消'}</button>
        <button className="button" type="button" disabled={busy || pending || unconfirmed} onClick={confirm}>确认移除</button>
      </div>
    </dialog>
  </>;
}
