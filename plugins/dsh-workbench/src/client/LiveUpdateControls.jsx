import React, { useEffect, useRef, useState } from 'react';
import { UpdateProgress } from './UpdateProgress.jsx';

const POLL_DELAY = 1000;
const POLL_LIMIT = 7 * 60;
const CONSECUTIVE_READ_FAILURE_LIMIT = 3;
const STATUS_TEXT = {
  running: '正在升级，工作台将短暂不可用。',
  accepted: '更新已应用。请刷新 DSH 页面以使用新版。',
  restored: '已恢复到上一个版本，工作记录已保留。',
  cancelled: '本次升级已停止。请确认没有未完成的任务，再试一次。',
  'candidate-digest-mismatch': '更新包有变化。请刷新升级状态并确认版本。',
  'candidate-previously-restored': '此版本升级失败，已恢复旧版。请等待下一次更新。',
  'candidate-review-required': '此更新包暂不适用于当前安装。请查看发行说明或联系发布者。',
  'live-update-cold-install-required': '此版本新增数据库结构，请先备份工作库，并按发行说明从独立环境验证冷升级。',
  'initial-host-unavailable': '暂时无法确认当前版本。请刷新工作台后再试。',
  'launcher-already-running': '另一个更新或恢复操作正在运行。',
  'live-update-recovery-blocked': '升级未完成。请查看恢复指引。',
  'recovery-unavailable': '工作台的恢复记录需要核对。请查看回退指引。',
  'no-recovery-required': '当前没有需要恢复的升级。',
  'no-candidate': '当前没有可应用的新版本。',
  'invalid-archive-digest': '更新包校验失败。请重新下载。',
  'safe-start-recovery-pending': '安全启动的恢复尚未完成。请查看回退指引。',
  'same-build': '你已经在使用这个版本。',
  unavailable: '暂时无法在工作台内升级。请在插件管理中检查更新协调插件。',
};
const REASON_TEXT = {
  'live-update-work-in-progress': '工作台仍有正在执行、排队或收尾的任务。待任务处理完毕后再升级。',
  'live-update-work-or-host-not-ready': '暂时无法确认工作台或任务状态。请刷新升级状态后再试。',
  'live-update-queued-handoffs': '还有任务在排队，升级已停止。排队任务仍会继续，请等它们处理完毕后再升级。',
  'live-update-queue-checkpoint-unavailable': '还有任务无法安全暂停。请从下方打开原任务核对，再继续升级。',
  'live-update-queue-checkpoint-changed': '等待任务的状态已变化。请刷新升级状态并核对原任务。',
  'live-update-queue-checkpoint-resume-unverified': '工作台已切换，尚待确认原任务续作。请查看恢复指引。',
  'live-update-settling-tasks': '还有任务正在处理，升级已停止。请等任务完成后再升级。',
  'workbench-update-automation-active': '工作台的自动任务仍在运行。请停用相关计划后再升级。',
  'live-update-backup-not-accepted': '备份检查未通过，升级已停止。请保留现有工作记录并联系维护者。',
  'live-update-workspace-not-ready': '当前无法安全升级。请查看处理办法，确认本机工作记录和安装版本。',
  'live-update-desktop-runtime-unsupported': '当前 DSH 版本不支持此包的运行中升级。请查看发行页的兼容版本。',
  'live-update-required-bundle-not-selected': '工作台或更新协调插件尚未启用。请到插件管理检查。',
  'update-release-digest-mismatch': '发行包的 SHA-256 与已下载的包不同。请重新检查并下载。',
  'update-http-403': '发行源拒绝访问，暂时无法核对更新包。请稍后重新检查。',
  'update-release-rate-limited': 'GitHub 暂时限制更新查询。请稍后重新核对更新包。',
  'update-http-404': '暂时无法访问发行信息或更新包。请重新检查更新。',
  'update-network-timeout': '重新核验发行来源时连接超时。请检查网络后再试。',
  'update-network-unavailable': '暂时无法重新核验 GitHub 发行来源。请检查网络后再试。',
};
const ACTIVITY_REASONS = new Set([
  'live-update-work-in-progress', 'live-update-queued-handoffs', 'live-update-settling-tasks', 'live-update-queue-checkpoint-unavailable',
  'workbench-update-automation-active',
]);

export function LiveUpdateControls({ connection, candidate, clientBuildTime, disabled = false, allowRefresh = true,
  compactBeforeInstall = false, operationRequest = null, onOpenRecoveryGuide, onReviewTasks, needsTaskReview = false }) {
  const [state, setState] = useState(null);
  const [readProblem, setReadProblem] = useState(null);
  const [check, setCheck] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const current = useRef(null);
  const lastAppliedDigest = useRef(null);
  const operationPending = useRef(false);
  const reviewTasks = useRef(onReviewTasks);
  reviewTasks.current = onReviewTasks;

  useEffect(() => {
    const token = {};
    current.current = token;
    let timer;
    let consecutiveFailures = 0;
    async function read(remaining) {
      let retry;
      try {
        const value = await connection.getStatus();
        if (current.current !== token) return;
        consecutiveFailures = 0;
        retry = value?.status === 'running';
        operationPending.current = retry || value?.recoveryRequired === true;
        setState(value);
        setReadProblem(null);
        if (value?.needsTaskReview > 0 || value?.status === 'cancelled'
          && (value.reason === 'live-update-workspace-not-ready' || ACTIVITY_REASONS.has(value.reason))) {
          void reviewTasks.current?.();
        }
      } catch {
        if (current.current !== token) return;
        consecutiveFailures += 1;
        retry = consecutiveFailures < CONSECUTIVE_READ_FAILURE_LIMIT;
        setReadProblem(operationPending.current ? 'result' : 'connection');
      }
      if (retry && remaining > 1) {
        timer = window.setTimeout(() => { void read(remaining - 1); }, POLL_DELAY);
      }
    }
    void read(POLL_LIMIT);
    return () => {
      if (current.current === token) current.current = null;
      window.clearTimeout(timer);
    };
  }, [connection, check, operationRequest]);

  useEffect(() => {
    setState(null);
    setSubmitting(false);
    setReadProblem(null);
    lastAppliedDigest.current = null;
    operationPending.current = false;
  }, [connection]);

  const inProgress = submitting || state?.status === 'running';
  const recovery = state?.recoveryRequired === true;
  const previouslyRestored = Boolean(candidate?.archiveDigest && (state?.restoredArchiveDigest === candidate.archiveDigest
    || (state?.status === 'candidate-previously-restored' && lastAppliedDigest.current === candidate.archiveDigest)));
  const appliedBuildLoaded = clientBuildTime && state?.status === 'accepted' && state.appliedBuildTime === clientBuildTime;
  const outcome = appliedBuildLoaded ? '更新已应用，你正在使用新版。'
    : ['cancelled', 'live-update-recovery-blocked', 'unavailable'].includes(state?.status)
      ? REASON_TEXT[state.reason] ?? STATUS_TEXT[state.status]
      : state?.status === 'candidate-previously-restored' ? null : STATUS_TEXT[state?.status];
  const outcomeMessage = [outcome, previouslyRestored && STATUS_TEXT['candidate-previously-restored'],
    state?.needsTaskReview > 0 && needsTaskReview && '请打开下方原任务查看待核对事项。'].filter(Boolean).join(' ');
  const applyBlocked = ['unavailable', 'recovery-unavailable', 'safe-start-recovery-pending'].includes(state?.status);
  const workspaceCheckFailed = !inProgress && state?.reason === 'live-update-workspace-not-ready'
    && ['cancelled', 'live-update-recovery-blocked', 'unavailable'].includes(state.status);
  const showInstallationHelp = compactBeforeInstall && !candidate && !inProgress && !recovery
    && !workspaceCheckFailed && !lastAppliedDigest.current
    && (state?.status === 'unavailable' || (readProblem === 'connection' && !outcomeMessage));
  if (!state && !submitting && !readProblem) return null;
  if (!candidate && !recovery && !outcomeMessage && !readProblem) return null;

  async function run(action, digest = null) {
    const token = current.current;
    if (!token || token.submitting || inProgress || readProblem) return;
    token.submitting = true;
    lastAppliedDigest.current = digest;
    operationPending.current = true;
    setSubmitting(true);
    try {
      const reply = await action();
      if (current.current === token) setState(reply);
    } catch {
      if (current.current === token) setReadProblem('result');
    } finally {
      if (current.current === token) {
        token.submitting = false;
        setSubmitting(false);
        setCheck((value) => value + 1);
      }
    }
  }

  const waitingForWork = !inProgress && state?.status === 'cancelled' && ACTIVITY_REASONS.has(state.reason);
  const controls = <div className={`release-update-stage release-install-action${workspaceCheckFailed ? ' is-blocked' : ''}`} data-waiting-for-work={waitingForWork || undefined}>
    {workspaceCheckFailed && <b>升级暂缓</b>}
    {inProgress && !readProblem ? <UpdateProgress message={STATUS_TEXT.running} />
      : outcomeMessage || recovery || readProblem ? <span role="status">
      {readProblem === 'connection' ? '暂时无法连接更新服务。请在插件管理中确认更新协调插件已启用，再刷新升级状态。'
        : readProblem === 'result' ? '暂时无法确认升级结果。请刷新升级状态。'
        : needsTaskReview && (workspaceCheckFailed || waitingForWork) ? '请打开下方中断的原任务核对执行结果，再试升级。'
        : outcomeMessage || '有一项升级尚未完成，可恢复工作台。'}
    </span> : <span>升级期间工作台会短暂停止操作。请先保存其他窗口里的草稿。</span>}
    <div className="release-update-actions">
      {workspaceCheckFailed && onOpenRecoveryGuide && <button className="button button-primary" type="button" onClick={onOpenRecoveryGuide}>查看处理办法</button>}
      {candidate && !previouslyRestored && !recovery && !applyBlocked && !(state?.status === 'accepted' && (candidate.archiveDigest === lastAppliedDigest.current || candidate.archiveDigest === operationRequest?.digest)) && <button className={workspaceCheckFailed ? 'button' : 'button button-primary'} type="button"
        disabled={disabled || inProgress || readProblem}
        onClick={() => { void run(() => connection.applyStagedUpdate(candidate.archiveDigest), candidate.archiveDigest); }}>
        升级到 {candidate.version}
      </button>}
      {recovery && <button className="button" type="button" disabled={inProgress || readProblem}
        onClick={() => { void run(connection.recoverUpdate); }}>恢复工作台</button>}
      {allowRefresh && !appliedBuildLoaded && ['accepted', 'restored'].includes(state?.status) && <button className="button" type="button"
        onClick={() => window.location.reload()}>刷新 DSH 页面</button>}
      {(inProgress || readProblem || state?.status === 'unavailable' || (state?.reason === 'live-update-work-or-host-not-ready' || ACTIVITY_REASONS.has(state?.reason))) && <button className="button" type="button" disabled={submitting}
        onClick={() => setCheck((value) => value + 1)}>刷新升级状态</button>}
    </div>
  </div>;
  return showInstallationHelp
    ? <details className="release-install-help"><summary>安装与恢复</summary>{controls}</details>
    : controls;
}
