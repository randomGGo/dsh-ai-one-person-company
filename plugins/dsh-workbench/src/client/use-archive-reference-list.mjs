import { useCallback, useEffect, useRef, useState } from 'react';
import { readWithDeadline } from './workspace-read.mjs';

export function useArchiveReferenceList(scope, readEntries, enabled, revision) {
  const [read, setRead] = useState(null);
  const pending = useRef(null);
  const reload = useCallback(async () => {
    if (!enabled) return;
    pending.current?.controller.abort();
    const controller = new AbortController();
    pending.current = { scope, controller };
    setRead((previous) => ({ scope, phase: 'loading', items: previous?.scope === scope ? previous.items : null }));
    try {
      const items = await readWithDeadline(readEntries, controller);
      if (pending.current?.controller === controller) setRead({ scope, phase: 'loaded', items });
    } catch (cause) {
      if (pending.current?.controller === controller) {
        setRead((previous) => ({ ...previous, phase: 'failed', timedOut: cause?.name === 'TimeoutError' }));
      }
    } finally {
      if (pending.current?.controller === controller) pending.current = null;
    }
  }, [enabled, readEntries, scope]);

  useEffect(() => {
    void reload();
    return () => {
      const previous = pending.current;
      pending.current = null;
      previous?.controller.abort();
    };
  }, [reload, revision]);

  const replace = (items) => {
    if (pending.current?.scope === scope) {
      pending.current.controller.abort();
      pending.current = null;
    }
    setRead((previous) => previous?.scope === scope ? { scope, phase: 'loaded', items } : previous);
  };
  const visible = enabled && read?.scope === scope ? read : { phase: enabled ? 'loading' : 'idle', items: null };
  return { ...visible, reload, replace };
}
