import { runtimeCheckpointForRequest } from '../shared/runtime-checkpoint.mjs';

const executionStatusLabel = {
  pending: '待启动',
  queued: '排队中',
  queued_paused: '排队已暂停',
  starting: '正在启动',
  running: '执行中',
  interrupted: '已中断',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
};
const reviewStatusLabel = {
  pending_review: '待独立复核',
  pending_user: '待用户决策',
  accepted: '已接受',
  rejected: '已驳回',
  stale: '历史凭证（成果已变化）',
};

export function taskQueuePauseReason(execution) {
  const reason = execution?.queue?.pauseReason;
  if (reason === 'RATE_LIMIT' || reason === '模型请求频率超限；需用户明确继续') return '模型请求频率超限。';
  if (reason === 'Host 已重启；需用户明确继续') return 'DSH 服务已重启。';
  if (reason === 'Host 已停止；需用户明确继续') return 'DSH 服务曾停止。';
  return reason || '暂停原因尚未记录。';
}

export function buildTaskRecoveryModel({ handoff, checkpoint = null, checkpointLoaded = false,
  workspaceBinding = null, workspaceBindingLoaded = false, workspaceInspection = null,
  sessionObservation = null, continuationAvailable = false, reviewRequests = [] } = {}) {
  const execution = handoff?.execution ?? {};
  const checkpointSession = runtimeCheckpointForRequest(checkpoint, execution);
  const hasTaskState = typeof execution.status === 'string';
  const hasSessionId = typeof execution.sessionId === 'string' && execution.sessionId.length > 0;
  const historicalCheckpoints = hasSessionId
    ? (checkpoint?.runtimeSessions ?? []).filter(item => item.sessionId === execution.sessionId && item !== checkpointSession)
      .map(({ requestId, stage }) => ({ requestId: requestId ?? null, stage }))
    : [];
  const hasGitVersions = typeof workspaceBinding?.baseCommit === 'string' && typeof workspaceBinding?.currentCommit === 'string';
  const taskReviews = reviewRequests.filter((item) => item.handoffId === handoff?.id);
  const matchingObservation = sessionObservation?.handoffId === handoff?.id
    && sessionObservation?.sessionId === execution.sessionId && sessionObservation?.requestId === execution.requestId
    ? sessionObservation : null;

  return {
    task: {
      status: executionStatusLabel[execution.status] ?? execution.status ?? '未记录',
      evidence: hasTaskState ? '任务状态保存在工作台记录中，可刷新查看。' : '没有可核对的任务执行状态。',
      pauseReason: execution.status === 'queued_paused' ? taskQueuePauseReason(execution) : null,
      continuation: execution.status === 'queued_paused'
        ? '当前排队继续入口关闭。可核对暂停原因或撤回未启动任务。'
        : continuationAvailable
        ? '已有人工核对并续作入口；须检查原 Session 结果、检查点与授权后逐次批准。'
        : execution.status === 'interrupted' && !execution.result
          ? '当前未核实出可用的人工续作入口。'
          : '任务状态记录本身不能回滚或重新执行任务。',
    },
    session: {
      sessionId: hasSessionId ? execution.sessionId : null,
      runtimeStage: checkpointSession?.stage ?? null,
      historicalCheckpoints,
      observedAt: matchingObservation?.observedAt ?? null,
      executionHost: matchingObservation?.executionHost ?? null,
      availability: ({
        registered: '当前 Host 可找到原会话。继续前仍须核对请求终态和授权。',
        not_registered: '原会话当前未在 Host 中登记。',
        not_recorded: '任务尚无原会话记录。',
        unavailable: '当前 Host 无法核对原会话登记。',
        unverified_binding: '原会话与此任务的当前绑定未核验。',
        unverified_registration: '当前 Host 的会话登记与原会话身份未核验。',
      })[matchingObservation?.status] ?? null,
      evidence: !checkpointLoaded
        ? '会话检查点尚未读取。'
        : checkpointSession
          ? `找到与当前请求匹配的运行检查点（${checkpointSession.stage || '阶段未记录'}）；它记录进展，不代表 DSH Session 当前在线或可重新连接。`
          : historicalCheckpoints.length > 0
            ? '此 Session 有历史检查点，当前执行请求的阶段仍待核实。'
          : hasSessionId
            ? '没有找到与当前 Session 匹配的运行检查点；实时连接状态未核实。'
            : '没有已登记的 Session ID；连接状态未核实。',
    },
    files: {
      hasBinding: Boolean(workspaceBinding),
      versions: hasGitVersions ? { branch: workspaceBinding.branch, baseCommit: workspaceBinding.baseCommit,
        currentCommit: workspaceBinding.currentCommit, revision: workspaceBinding.revision } : null,
      inspectionStatus: workspaceInspection?.status ?? null,
      workspaceClean: workspaceInspection?.workspaceState?.clean ?? null,
      submodulesExcluded: workspaceInspection?.workspaceState?.submodulesExcluded === true,
      evidence: !workspaceBindingLoaded
        ? '工作区绑定尚未读取。'
        : hasGitVersions
          ? '已登记 Git 基线与提交版本；只有仓库仍可访问且提交对象存在时，才可在 Git 中检查对应提交。' + (workspaceInspection ? '' : '当前目录和文件状态尚未复核。') + '提交记录不是文件备份，未提交内容也未由检查点保存。'
          : '没有已登记的代码工作区版本凭证；无法据此恢复文件。',
    },
    resultEvidence: {
      hasResult: execution.result != null,
      summary: execution.result != null
        ? '此任务记录有已保存结果，可在成果区核对。'
        : '此任务记录暂无成果；需检查原会话及其回执，不能据此判断没有成果。',
      hasCheckpoint: Boolean(checkpoint),
      hasCurrentRequestCheckpoint: Boolean(checkpointSession),
      reviewCount: taskReviews.length,
      reviewStatuses: taskReviews.map((item) => reviewStatusLabel[item.resultBinding === 'stale' ? 'stale' : item.status]
        ?? item.status ?? '状态未记录'),
      evidence: '任务结果、审阅记录和检查点只覆盖各自登记的内容，不构成工作区文件备份。',
    },
  };
}
