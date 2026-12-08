/**
 * 工作台自动结果刷新（纯逻辑，无 React、无 DOM、无 DSH 依赖，便于纯 Node 测试）。
 *
 * 边界：
 * - 只调用注入的只读工作区刷新入口。
 * - 不含也没有任何启动执行、重发提示词、创建任务、追读会话的入口：
 *   interrupted 仅通过 `loadWorkspace` 查询，恢复仍由用户手动点击。
 * - 定时器与清理函数均可注入，测试不需要真实计时器或浏览器。
 */

import { savedGoalAutomaticProgress } from '../shared/saved-goal.mjs';

/** 视为"需要自动刷新"的状态。interrupted 只查询，不恢复。 */
const ACTIVE_EXECUTION_STATUSES = ['starting', 'running', 'interrupted', 'queued'];

export const DEFAULT_POLL_INTERVAL_MS = 3000;
export const PARKED_POLL_INTERVAL_MS = 15_000;

/** 错误文案的短化上限；避免把整段 pnpm/网络错误堆进界面。 */
const MAX_ERROR_TEXT = 140;

export function getAutoRefreshInterval({ workspace, preview = false } = {}) {
  if (preview || !workspace) return null;
  if (workspace.unassignedTargets?.some(savedGoalAutomaticProgress)) return DEFAULT_POLL_INTERVAL_MS;
  // A native start updates the loaded task before the overview projection is refreshed.
  const handoffs = [workspace.overviewHandoffs, workspace.handoffs].filter(Array.isArray).flat();
  const expiry = workspace.workspaceAuthorizationExpiresAt;
  const canWatchExpiry = expiry === null || Number.isSafeInteger(expiry);
  let interval = null;
  for (const handoff of handoffs) {
    const execution = handoff?.execution;
    if (!ACTIVE_EXECUTION_STATUSES.includes(execution?.status)) continue;
    // Host 仅投影与当前会话、请求相符的让槽记录。旧 Host 无到期时间，仍按原频率读回。
    if (execution.status !== 'interrupted' || execution.slotPark?.status !== 'parked' || !canWatchExpiry) {
      return DEFAULT_POLL_INTERVAL_MS;
    }
    interval = PARKED_POLL_INTERVAL_MS;
  }
  return interval;
}

/**
 * 用一次只读读回结果合并进界面状态。
 *
 * 只替换：cards / agents / handoffs（已保存数据）以及选中卡片的 metrics。
 * 绝不替换：未保存的卡片标题、项目、负责 Agent、资料说明，指标输入草稿、交办目标。
 * 选中卡片已不存在（例如在别处被删除）时保持现状不动，避免把草稿替换成空卡。
 */
export function mergeAutoRefresh(state, next) {
  const { workspace, selectedId, draft } = state ?? {};
  if (!next || !Array.isArray(next.cards) || !Array.isArray(next.handoffs)) {
    return { workspace, selectedId, draft, changed: false };
  }
  const selected = selectedId ? next.cards.find((card) => card.id === selectedId) : null;
  const nextDraft = selected && draft && draft.id === selectedId && Array.isArray(selected.metrics)
    ? { ...draft, metrics: selected.metrics }
    : draft;
  return { workspace: next, selectedId, draft: nextDraft, changed: true };
}

/** 把任意错误压成一行短文案，供界面显示"自动刷新失败"。 */
function shortError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const firstLine = raw.split(/\r?\n/)[0].trim() || '未知错误';
  const text = firstLine.length > MAX_ERROR_TEXT ? `${firstLine.slice(0, MAX_ERROR_TEXT)}…` : firstLine;
  return `自动刷新失败：${text}`;
}

/**
 * 轮询控制器。
 *
 * @param {object} options
 * @param {() => Promise<object>} options.loadWorkspace 只读拉取
 * @param {(next: object) => void} [options.onSync]
 * @param {(message: string) => void} [options.onError]
 * @param {number} [options.intervalMs]
 * @param {() => boolean} [options.isPaused] 写操作进行中即暂停（不发起新请求）
 * @param {() => number} [options.getWriteEpoch] 写操作代号；请求过程中代号变化则丢弃结果
 * @param {(fn: () => void, ms: number) => unknown} [options.schedule]
 * @param {(handle: unknown) => void} [options.cancelSchedule]
 */
export function createAutoRefresh(options = {}) {
  const {
    loadWorkspace,
    onSync = () => {},
    onError = () => {},
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
    isPaused = () => false,
    getWriteEpoch = () => 0,
    schedule = (fn, ms) => setInterval(fn, ms),
    cancelSchedule = (handle) => clearInterval(handle),
  } = options;
  if (typeof loadWorkspace !== 'function') throw new Error('loadWorkspace-required');

  let timer = null;
  let scheduledInterval = null;
  let disposed = false;
  let generation = 0;
  let inFlight = false;

  async function tick() {
    if (disposed) return 'disposed';
    // 慢网络下不并发堆积：上一次未完成，本周期直接跳过（不排队）。
    if (inFlight) return 'in-flight';
    if (isPaused()) return 'paused';

    const runGeneration = generation;
    const runEpoch = getWriteEpoch();
    inFlight = true;
    try {
      const next = await loadWorkspace();
      // 页面已卸载 / 已 stop：丢弃迟到响应。
      if (disposed || runGeneration !== generation) return 'stale';
      // 请求期间发生过写操作（或正忙）：这次读可能早于写，丢弃，避免旧读覆盖刚保存的数据。
      if (getWriteEpoch() !== runEpoch || isPaused()) return 'stale';
      onSync(next);
      return 'synced';
    } catch (error) {
      if (disposed || runGeneration !== generation) return 'stale';
      if (getWriteEpoch() !== runEpoch) return 'stale';
      // 单槽位错误：覆盖而非追加，下一个正常周期成功后清空。
      onError(shortError(error));
      return 'failed';
    } finally {
      inFlight = false;
    }
  }

  function start(nextInterval = intervalMs) {
    if (disposed || (timer !== null && scheduledInterval === nextInterval)) return false;
    if (timer !== null) cancelSchedule(timer);
    timer = schedule(() => { void tick(); }, nextInterval);
    scheduledInterval = nextInterval;
    return true;
  }

  function stop() {
    if (timer !== null) {
      cancelSchedule(timer);
      timer = null;
    }
    generation += 1;
    return true;
  }

  return {
    tick,
    start,
    stop,
    dispose() {
      stop();
      disposed = true;
    },
  };
}
