import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LiveUpdateControls } from './LiveUpdateControls.jsx';

const INITIAL_CHECKS = 5;
const RETRY_DELAY_MS = 1250;
const CHECK_TIMEOUT_MS = 4000;
const HOST_UNAVAILABLE_CODES = new Set([
  'gateway/service-unavailable', 'gateway/method-unavailable',
  'gateway/definition-unavailable', 'gateway/invocation-unavailable',
]);

export function WorkbenchBuildGate({ clientBuildTime, readUpdateState, liveUpdate, children }) {
  const [status, setStatus] = useState('checking');
  const [checkRevision, setCheckRevision] = useState(0);
  const [mountedWorkbench, setMountedWorkbench] = useState(false);
  const host = useRef(null);

  const recheck = useCallback(() => {
    host.current = null;
    setStatus('checking');
    setCheckRevision((revision) => revision + 1);
  }, []);

  const withHost = useCallback(async (action) => {
    const connected = host.current;
    if (!connected) throw new Error('正在核对工作台连接，请稍后再操作。');
    try {
      return await action(connected.id);
    } catch (error) {
      if (error?.message === 'workbench-update-maintenance-active') {
        if (host.current === connected) recheck();
        throw new Error('工作台正在为更新做准备。请在维护完成后再操作。', { cause: error });
      }
      if (HOST_UNAVAILABLE_CODES.has(error?.code)
        || ['workbench-host-instance-changed', 'workbench-host-closing'].includes(error?.message)) {
        if (host.current === connected) recheck();
        throw new Error('工作台连接已切换。请核对上一次操作的结果。', { cause: error });
      }
      throw error;
    }
  }, [recheck]);

  useEffect(() => {
    let active = true;
    let retryTimer;
    let checkTimer;
    async function check(remaining) {
      let next = 'unavailable';
      let hostInstanceId;
      try {
        const state = await Promise.race([
          Promise.resolve().then(readUpdateState),
          new Promise((resolve) => { checkTimer = window.setTimeout(resolve, CHECK_TIMEOUT_MS); }),
        ]);
        if (clientBuildTime && typeof state?.runningBuildTime === 'string' && state.runningBuildTime) {
          if (state.runningBuildTime !== clientBuildTime) next = 'mismatch';
          else if (state.maintenance?.active === true) next = 'maintenance';
          else if (typeof state.hostInstanceId === 'string' && state.hostInstanceId
            && !['closing', 'closed'].includes(state.operationStatus)) {
            next = 'ready';
            hostInstanceId = state.hostInstanceId;
          }
        }
      } catch {
        // The Host can briefly disappear while DSH replaces the plugin.
      } finally {
        window.clearTimeout(checkTimer);
      }
      if (!active) return;
      if (next === 'ready') {
        host.current = { id: hostInstanceId };
        setMountedWorkbench(true);
      }
      setStatus(next);
      if (next !== 'ready' && remaining > 1) {
        retryTimer = window.setTimeout(() => { void check(remaining - 1); }, RETRY_DELAY_MS);
      }
    }
    void check(INITIAL_CHECKS);
    return () => {
      active = false;
      host.current = null;
      window.clearTimeout(checkTimer);
      window.clearTimeout(retryTimer);
    };
  }, [clientBuildTime, readUpdateState, checkRevision]);

  const ready = status === 'ready';
  const checking = status === 'checking';
  return <>
    {mountedWorkbench && <div hidden={!ready} style={ready ? { display: 'contents' } : undefined}>
      {children(withHost)}
    </div>}
    {!ready && <main className="workbench">
      <section className="workspace-page wb-ui-surface" aria-label="工作台版本检查">
        <h2>工作台版本检查</h2>
        <p role="status">{checking ? '正在核对工作台运行版本…' : status === 'mismatch'
          ? '页面与 Host 的构建版本暂未对齐。更新完成后，可刷新页面。'
          : status === 'maintenance' ? '工作台正在为更新做准备。请在维护完成后重新检查。'
            : '暂时无法确认 Host 运行版本。请稍后重试。'}</p>
        {!checking && <div className="button-row">
          <button className="button" type="button" onClick={recheck}>重新检查</button>
          {status === 'mismatch' && <button className="button" type="button" onClick={() => window.location.reload()}>刷新页面</button>}
        </div>}
        {!checking && liveUpdate && <LiveUpdateControls connection={liveUpdate} clientBuildTime={clientBuildTime} allowRefresh={status !== 'mismatch'} />}
      </section>
    </main>}
  </>;
}
