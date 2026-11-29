const UPDATE_STATUSES = new Set(['available', 'downloaded-and-verified']);
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function actionableUpdate(state) {
  if (state?.updateAvailable !== true || state.releaseRetryAt
    || !['stable', 'test'].includes(state.channel)
    || state.latest?.channel !== state.channel
    || !UPDATE_STATUSES.has(state.latest.status)
    || !VERSION_PATTERN.test(state.latest.version ?? '')) return null;
  return { channel: state.channel, version: state.latest.version };
}

export function createActionableUpdateNoticeController() {
  let notice = null;
  let discovery = null;
  let discoverySequence = 0;
  const notified = new Set();
  const listeners = new Set();
  const discoveryListeners = new Set();
  const publish = () => listeners.forEach((listener) => listener());
  const publishDiscovery = () => discoveryListeners.forEach((listener) => listener());
  const observeState = (state) => {
    const update = actionableUpdate(state);
    const key = update && `${update.channel}:${update.version}`;
    if (!key || notified.has(key)) return;
    notified.add(key);
    notice = update;
    publish();
  };

  return {
    getSnapshot: () => notice,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getDiscoverySnapshot: () => discovery,
    subscribeDiscovery(listener) {
      discoveryListeners.add(listener);
      return () => discoveryListeners.delete(listener);
    },
    observe: observeState,
    observeAutomatic(state, startedAt = Date.now()) {
      discovery = { state, sequence: ++discoverySequence, startedAt };
      publishDiscovery();
      observeState(state);
    },
    dismiss() {
      if (!notice) return;
      notice = null;
      publish();
    },
  };
}
