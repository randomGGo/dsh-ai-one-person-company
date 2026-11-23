import React, { useEffect, useRef, useState } from 'react';

export function TaskNumberControl({ id }) {
  const [feedback, setFeedback] = useState(null);
  const fallback = useRef(null);
  const reference = `任务编号：${id}`;

  useEffect(() => {
    if (feedback?.kind === 'manual') {
      fallback.current?.focus();
      fallback.current?.select();
    }
  }, [feedback]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(reference);
      setFeedback({ kind: 'copied', text: '已复制。可粘贴到待办搜索。' });
    } catch {
      setFeedback({ kind: 'manual', text: '复制受限。已选中编号，可手动复制。' });
    }
  };

  return <div className="task-number-control">
    <button type="button" className="button" onClick={copy}>复制任务编号</button>
    {feedback?.kind === 'manual' && <input aria-label="任务编号" ref={fallback} value={reference} readOnly />}
    <small role="status">{feedback?.text}</small>
  </div>;
}
