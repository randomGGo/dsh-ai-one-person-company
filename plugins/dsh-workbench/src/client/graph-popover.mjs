export function positionGraphPopover(anchor, bounds, popup, gap = 12, margin = 8) {
  const minLeft = bounds.left + margin;
  const maxLeft = Math.max(minLeft, bounds.right - popup.width - margin);
  const minTop = bounds.top + margin;
  const maxTop = Math.max(minTop, bounds.bottom - popup.height - margin);
  const rightSpace = bounds.right - anchor.right;
  const leftSpace = anchor.left - bounds.left;
  const bottomSpace = bounds.bottom - anchor.bottom;

  let placement = 'right';
  let left = anchor.right + gap;
  if (rightSpace < popup.width + gap && leftSpace >= popup.width + gap) {
    placement = 'left';
    left = anchor.left - popup.width - gap;
  } else if (rightSpace < popup.width + gap && leftSpace < popup.width + gap) {
    placement = bottomSpace >= popup.height + gap ? 'bottom' : 'edge';
    left = anchor.left + (anchor.width - popup.width) / 2;
  }

  let top = placement === 'bottom' ? anchor.bottom + gap : anchor.top + (anchor.height - popup.height) / 2;
  return {
    left: Math.min(maxLeft, Math.max(minLeft, left)),
    top: Math.min(maxTop, Math.max(minTop, top)),
    placement,
  };
}

export function clearPopoverTimer(windowObject, timerRef) {
  if (timerRef.current !== null) windowObject.clearTimeout(timerRef.current);
  timerRef.current = null;
}

export function schedulePopoverTimer(windowObject, timerRef, callback, delay) {
  clearPopoverTimer(windowObject, timerRef);
  timerRef.current = windowObject.setTimeout(callback, delay);
}

export function attachPopoverEscape(windowObject, onDismiss) {
  const handler = (event) => { if (event.key === 'Escape') onDismiss(event); };
  windowObject.addEventListener('keydown', handler);
  return () => windowObject.removeEventListener('keydown', handler);
}

export function focusGraphPopoverAction(popover, selector = '.graph-open-agent-cards:not(:disabled), .graph-edit-agent:not(:disabled)') {
  const action = popover?.querySelector(selector);
  if (!action) return false;
  action.focus({ preventScroll: true });
  return true;
}

export function dismissGraphPopover(windowObject, timerRef, onDismiss) {
  clearPopoverTimer(windowObject, timerRef);
  onDismiss();
}

export function observePopoverResize(ResizeObserverClass, targets, onResize) {
  if (!ResizeObserverClass) return () => {};
  const observer = new ResizeObserverClass(onResize);
  for (const target of targets) if (target) observer.observe(target);
  return () => observer.disconnect();
}
