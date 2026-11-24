import React, { useEffect, useRef, useState } from 'react';

export function TaskNumberControl({ id }) {
  const [feedback, setFeedback] = useState(null);
  const fallback = useRef(null);
  const copyAttempt = useRef(0);
  const reference = `任务编号：${id}`;

  useEffect(() => {
    if (feedback?.kind === 'manual' && feedback.attempt === copyAttempt.current && document.activeElement === feedback.trigger) {
      fallback.current?.focus();
      fallback.current?.select();
    }
  }, [feedback]);

  const copy = async ({ currentTarget: trigger }) => {
    const attempt = ++copyAttempt.current;
    try {
      await navigator.clipboard.writeText(reference);
      if (attempt === copyAttempt.current) setFeedback({ kind: 'copied', text: '已复制。可粘贴到待办搜索。' });
    } catch {
      if (attempt === copyAttempt.current) setFeedback({ kind: 'manual', attempt, trigger, text: '复制受限。可从编号框手动复制。' });
    }
  };

  return <div className="task-number-control">
    <button type="button" className="button" onClick={copy}>复制任务编号</button>
    {feedback?.kind === 'manual' && <input aria-label="任务编号" ref={fallback} value={reference} readOnly />}
    <small role="status">{feedback?.text}</small>
  </div>;
}
