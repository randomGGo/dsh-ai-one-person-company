export function reworkBounds(executor, reviewer, minutes) {
  const values = [executor, reviewer, minutes].map(Number);
  return values.every(Number.isSafeInteger) && values[0] >= 1 && values[0] <= 4
    && values[1] >= 1 && values[1] <= 4 && values[2] >= 1 && values[2] <= 1440;
}

export const reworkStatusText = (status) => ({
  'approval-only': '范围已确认，尚未准备任务。', reserved_not_activated: '任务已准备，尚未启动。',
  active: '返工流程已启动或排队。执行完成后会在本次额度内交给原独立审核者复核。',
  finished: '本轮已结束，请查看复核结论。结束不代表审核通过。', blocked: '本轮已停止，需要核对任务结果；不会自动重试。',
  revoked: '授权已撤销，不再允许后续调用。已发生的调用和文件改动不会撤回。',
  expired: '授权已到期，不能继续启动。请核对已有任务。',
}[status] ?? '状态尚未确认，请刷新核对；不会自动启动。');

export function createInitialReworkReader(api, handoffId, stepIds) {
  if (stepIds.length < 2 || stepIds.length > 12 || typeof api.getRecoveredReviewReworkStates !== 'function') return undefined;
  let pending;
  return async (stepId) => {
    pending ??= (async () => {
      const { states } = await api.getRecoveredReviewReworkStates({ handoffId, stepIds });
      if (!Array.isArray(states) || states.length !== stepIds.length) throw new Error('rework-state-batch-invalid');
      const byStep = new Map(states.map(state => [state?.stepId, state]));
      if (stepIds.some(id => {
        const state = byStep.get(id);
        return !state || (state.receipt !== null && typeof state.receipt?.receiptId !== 'string');
      })) throw new Error('rework-state-batch-invalid');
      return byStep;
    })();
    return (await pending).get(stepId);
  };
}

// Explicit user actions only. A failed write requires a successful read before
// another write, avoiding blind retries after a lost response.
export function createReworkUiController({ api, handoffId, stepId, onChange, now = Date.now, uuid = () => globalThis.crypto.randomUUID(), waitMs = 30000 }) {
  let state = { loading: false, receipt: null, preview: null, activationPreview: null, error: '', unknown: true };
  let disposed = false, locked = false, generation = 0, cancelWait = null;
  const scope = { handoffId, stepId };
  const emit = patch => { state = { ...state, ...patch }; if (!disposed) onChange({ ...state }); };
  const read = async (call, initialRead) => {
    const readStep = () => call('getRecoveredReviewReworkState', scope);
    const result = initialRead ? await initialRead(stepId).catch(readStep) : await readStep();
    if (call.current()) emit({ receipt: result.receipt, unknown: false });
  };
  const run = async (action, { write = false } = {}) => {
    if (disposed || locked || write && state.unknown) return false;
    const token = ++generation;
    let stopped = false;
    const ownsWait = () => !disposed && token === generation;
    const current = () => ownsWait() && !stopped;
    const call = async (method, input) => {
      if (!current()) throw new Error('rework-ui-obsolete-wait');
      const value = await api[method](input);
      // Late responses cannot change this panel or start the next RPC in a chain.
      if (!current()) throw new Error('rework-ui-obsolete-wait');
      return value;
    };
    call.current = current;
    let timer;
    const deadline = new Promise((_, reject) => {
      cancelWait = error => { stopped = true; reject(error); };
      timer = setTimeout(() => cancelWait?.(new Error('rework-ui-wait-timeout')), waitMs);
    });
    locked = true; emit({ loading: true, error: '' });
    try { await Promise.race([action(call), deadline]); return current(); }
    catch (error) {
      if (ownsWait()) emit({ error: ['rework-ui-wait-timeout', 'rework-ui-wait-stopped'].includes(error?.message)
        ? '已停止本地等待，未取消实际任务。操作结果仍待核对，请刷新状态，不要重复提交。'
        : write ? '操作结果尚需核对。请先刷新状态，不要重复提交。' : '无法完成核对，请刷新状态后重试。',
        detail: error?.message ?? String(error), activationPreview: null, preview: null, unknown: true });
      return false;
    } finally {
      clearTimeout(timer);
      if (token === generation) {
        generation += 1; cancelWait = null; locked = false;
        if (!disposed) emit({ loading: false });
      }
    }
  };
  return {
    getState: () => state,
    dispose() { disposed = true; generation += 1; cancelWait?.(new Error('rework-ui-disposed')); cancelWait = null; },
    stopWaiting() { cancelWait?.(new Error('rework-ui-wait-stopped')); },
    refresh: (initialRead) => run(async (call) => { emit({ preview: null, activationPreview: null }); await read(call, initialRead); }),
    preview: () => run(async (call) => {
      await read(call); if (!call.current() || state.receipt) return;
      const preview = await call('previewRecoveredReviewRework', scope);
      if (call.current()) emit({ preview });
    }),
    approve: ({ executor, reviewer, minutes, confirmed }) => run(async (call) => {
      if (!confirmed || !state.preview || state.receipt || !reworkBounds(executor, reviewer, minutes)) return;
      await call('approveRecoveredReviewRework', { ...scope, requestId: uuid(), expectedPreviewDigest: state.preview.previewDigest,
        executorModelRequests: Number(executor), reviewerModelRequests: Number(reviewer), expiresAt: now() + Number(minutes) * 60000 });
      if (!call.current()) return;
      emit({ preview: null }); await read(call);
    }, { write: true }),
    prepare: () => run(async (call) => {
      const receipt = state.receipt;
      if (!receipt || !['approval-only', 'reserved_not_activated'].includes(receipt.status) || receipt.expiresAt <= now()) return;
      if (receipt.status === 'approval-only') await call('reserveRecoveredReviewRework', { receiptId: receipt.receiptId });
      await read(call); if (!call.current() || state.receipt?.status !== 'reserved_not_activated') return;
      const activationPreview = await call('previewRecoveredReviewReworkActivation', { receiptId: receipt.receiptId });
      if (call.current()) emit({ activationPreview });
    }, { write: true }),
    start: (confirmed) => run(async (call) => {
      const preview = state.activationPreview;
      if (!confirmed || !preview || state.receipt?.status !== 'reserved_not_activated' || preview.expiresAt <= now()) return;
      emit({ activationPreview: null });
      await call('activateRecoveredReviewRework', { receiptId: preview.receiptId, expectedActivationPreviewDigest: preview.activationPreviewDigest, confirmed: true });
      await read(call);
    }, { write: true }),
    revoke: (confirmed) => run(async (call) => {
      if (!confirmed || !state.receipt || state.receipt.status === 'revoked') return;
      await call('revokeRecoveredReviewRework', { receiptId: state.receipt.receiptId, reason: '用户在返工面板撤销本轮授权' });
      if (!call.current()) return;
      emit({ activationPreview: null }); await read(call);
    }, { write: true }),
  };
}
