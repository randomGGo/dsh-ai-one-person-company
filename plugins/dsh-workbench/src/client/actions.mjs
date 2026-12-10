import { MANUAL_DELIVERY_LABEL, MANUAL_DELIVERY_STATUS } from '../shared/active-workflow-step.mjs';

export function readableNativeSessionSettingsError(error, fallback = 'DSH 原生服务暂不可用；任务未启动。') {
  const code = typeof error === 'string' ? error : error?.message ?? '';
  if (code.includes('native-retry-new-session-choice-required')) return '重新准备后需要为当前授权选择新会话，再启动任务。';
  if (code.includes('managed-session-native-settings-binding-changed')) return '当前执行模式不支持所选 DSH 原生设置；任务未启动。';
  if (/workspace-identity-changed|workspace-binding-changed|permission-preset-readback-mismatch|permission-preset-invalid|settings-binding-changed|settings-changed|settings-authorization-stale|permission-preset-unavailable/.test(code)) {
    return 'DSH 工作区或权限预设已变化，需要重新选择；任务未启动。';
  }
  if (/native-settings-precreated-session-unsupported|native-session-settings-reselection-required|continuation-native-session-settings-reselection-required|native-session-settings-invalid|selection-required/.test(code)) {
    return '历史或恢复会话需重新选择 DSH 原生工作区和权限预设；任务未启动。';
  }
  if (/native-session-settings-unavailable|native-session-title-(?:controls-unavailable|pin-unverified)|workspace-unavailable/.test(code)) return 'DSH 原生会话服务暂不可用；任务未启动。';
  return fallback;
}

export function messageOf(reason) {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message === 'native-retry-new-session-choice-required') return readableNativeSessionSettingsError(message);
  if (message === 'workflow-manual-delivery-already-accepted') return '本轮手工成果已终验，请从主任务查看回执。';
  if (message === 'workbench-start-database-busy') return '工作库正在写入。任务尚未启动，稍后可以再次点击启动。';
  if (message === 'manual-workflow-file-executor-workspace-required') return '有必交文件的手工分步需要文件授权和新会话。请选择目标 DSH 工作区及「工作区内修改」。任务尚未启动。';
  if (message === 'manual-workflow-file-review-workspace-required') return '独立复核需要文件授权和新会话。请选择原执行任务的 DSH 工作区及「仅可查看」。任务尚未启动。';
  if (message === 'manual-workflow-file-review-source-unavailable') return '原执行会话、工作区或文件授权当前无法核验。请先核对原任务的执行与授权记录。复核尚未启动。';
  if (message === 'manual-workflow-file-review-report-commit-mismatch') return '运行报告的 Git 提交号与当前任务绑定不一致。请填写报告中的提交号，并核对任务绑定是否已更新。';
  if (message === 'manual-workflow-file-review-report-changed') return '已登记的运行报告无法与本轮工作区、Git 提交和日志指纹匹配。请核对原报告与任务绑定。复核尚未启动。';
  if (message === 'goal-workflow-review-binding-changed') return '交付轮次或成果已变化。请核对当前轮次再创建独立复核。';
  if (message === 'goal-workflow-rework-files-binding-required') return '请为本轮执行任务登记原 Git 工作区和必交文件，再提交。';
  if (message === 'goal-workflow-rework-files-unverified') return '返工任务回执、撤回的授权或 Git 文件无法核验，交付未登记。';
  if (message === 'goal-workflow-rework-files-changed') return '已登记的返工文件或 Git 提交已变化。请先核对本轮交付。';
  return message === 'douyin-video-draft-version-changed' ? '创作草稿已更新。请取消本次交办草稿，再从抖音数据观察重新带入最新版本。' : message;
}

export function executionStatusText(status, handoff) {
  if (status === MANUAL_DELIVERY_STATUS) return MANUAL_DELIVERY_LABEL;
  if (handoff?.execution?.slotParkStatus === 'parked-awaiting-governance' || handoff?.execution?.slotPark?.status === 'parked') return '已让出执行槽，等待档案治理';
  if (status === 'interrupted') return '中断，状态待核实';
  return ({ pending: '待手动执行', queued: '排队', queued_paused: '排队已暂停', starting: '创建会话中', running: '执行中', completed: '已完成', failed: '失败', interrupted: '中断', cancelled: '已撤回' })[status] ?? status ?? '状态未知';
}

export function nativeTextAuthorizationStatus(authorization) {
  return authorization?.status === 'active' && Number.isSafeInteger(authorization.expiresAt) && authorization.expiresAt <= Date.now()
    ? 'expired' : authorization?.status;
}

export function nativeTextCompletionDisclosure(handoff, authorizations = [], permissions = []) {
  if (handoff?.execution?.status !== 'completed') return null;
  const hasNativeAuthorization = authorizations.some((item) => item.handoffId === handoff.id);
  const hasPendingPermission = permissions.some((item) => item.handoffId === handoff.id && item.status === 'recorded_unverified');
  return hasNativeAuthorization && hasPendingPermission
    ? '仅文本运行完成；其他动作仍需单独核验，目标待复核'
    : null;
}

export async function callRemote(call) {
  const result = await call();
  if (!result?.ok) {
    const remoteError = result?.error;
    if (remoteError instanceof Error) throw remoteError;
    const error = new Error(remoteError?.message ?? String(remoteError ?? 'remote-call-failed'));
    if (remoteError?.code) error.code = remoteError.code;
    throw error;
  }
  return result.value;
}

export async function submitHandoff(adapter, input, requestId) {
  return adapter.createHandoff({ ...input, requestId });
}

export function handoffsForCard(handoffs, cardId) {
  if (!cardId) return [];
  return handoffs.filter((handoff) => handoff.cardId === cardId)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
}

export function latestHandoffForCard(handoffs, cardId) {
  return handoffsForCard(handoffs, cardId)[0] ?? null;
}

export function buildCardInput(draft) {
  return {
    ...(draft.id ? { id: draft.id } : {}),
    title: draft.title,
    projectName: (draft.projectName ?? '').trim() || null,
    ...(draft.groupName !== undefined ? { groupName: (draft.groupName ?? '').trim() || null } : {}),
    responsibleAgentId: draft.responsibleAgentId || null,
    description: draft.description,
  };
}

export function cardSaveFields(card) {
  return {
    title: card.title?.trim(),
    projectName: card.projectName?.trim() || null,
    groupName: card.groupName?.trim() || null,
    responsibleAgentId: card.responsibleAgentId || null,
    description: card.description?.trim() ?? '',
  };
}

export function cardBaseline(card) {
  return { ...cardSaveFields(card), updatedAt: card.updatedAt };
}

export function matchesCardSave(card, input) {
  if (card?.id !== input.id || !Array.isArray(card?.metrics)) return false;
  const saved = cardSaveFields(card);
  return Object.entries(cardSaveFields(input)).every(([field, value]) =>
    (field === 'groupName' && input.groupName === undefined) || saved[field] === value);
}

export function matchesMetricSave(metric, input) {
  return metric?.id === input.id && metric.source === 'manual' && metric.name === input.name.trim()
    && (metric.value ?? null) === input.value && (metric.unit ?? '') === (input.unit?.trim() ?? '')
    && (metric.period ?? '') === (input.period?.trim() ?? '') && (metric.sourceLabel ?? '') === (input.sourceLabel?.trim() ?? '');
}

export function metricBaseline(metric) {
  return {
    name: metric.name,
    value: metric.value == null ? null : Number(metric.value),
    unit: metric.unit ?? '',
    period: metric.period ?? '',
    source: metric.source,
    sourceLabel: metric.sourceLabel ?? '',
    updatedAt: metric.updatedAt,
  };
}

export function buildMetricInput(draft, cardId, value, createRequestId = null) {
  return {
    ...(draft.id ? { id: draft.id } : createRequestId ? { id: createRequestId, createOnly: true } : {}),
    cardId,
    name: draft.name,
    value,
    unit: draft.unit,
    period: draft.period,
    source: 'manual',
    sourceLabel: draft.sourceLabel,
    ...(draft.expectedBaseline ? { expectedBaseline: draft.expectedBaseline } : {}),
  };
}

export function completedResultForHandoff(handoff) {
  if (handoff?.execution?.status !== 'completed' || !handoff.execution.result) return null;
  const frozenMetrics = new Map((handoff.snapshot?.card?.metrics ?? []).map((metric) => [metric.id, metric]));
  const metrics = (handoff.execution.result.metrics ?? []).flatMap((result) => {
    const frozen = frozenMetrics.get(result.id);
    return frozen ? [{ id: result.id, name: frozen.name, unit: frozen.unit, value: result.value, period: result.period }] : [];
  });
  return { summary: handoff.execution.result.summary, metrics };
}

export function failedExecutionDetails(handoff) {
  const status = handoff?.execution?.status;
  if (status !== 'failed' && status !== 'interrupted') return null;
  const diagnostic = handoff.execution.diagnostic ?? null;
  return {
    status,
    error: handoff.execution.error ?? null,
    reason: diagnostic?.code === 'RATE_LIMIT' ? '模型请求触发速率限制'
      : diagnostic?.reasonKind === 'completed' ? 'DSH 回合已结束，结果校验或写回未通过'
        : diagnostic?.reasonKind === 'error' ? null : diagnostic?.reasonKind ?? null,
    code: diagnostic?.code ?? null,
    retries: (Number.isInteger(diagnostic?.retry) && diagnostic.retry >= 0) || (Number.isInteger(diagnostic?.maxRetries) && diagnostic.maxRetries >= 0)
      ? `${Number.isInteger(diagnostic?.retry) && diagnostic.retry >= 0 ? diagnostic.retry : '未知'}/${Number.isInteger(diagnostic?.maxRetries) && diagnostic.maxRetries >= 0 ? diagnostic.maxRetries : '未知'}`
      : null,
  };
}
