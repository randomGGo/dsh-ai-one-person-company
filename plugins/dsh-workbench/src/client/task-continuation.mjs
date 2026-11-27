export function buildTaskContinuationEvidence(review) {
  return Object.fromEntries(['bindingVersion','parkVersion','terminalSeq','terminalReason','terminalTurn','snapshotCursor',
    'sourceEvidenceDigest','originalTurnDigest','checkpointVersion','packetVersion','summaryDigest','controlledWait','controlledWaitReceipt']
    .map((key) => [key, review[key]]));
}

export function updateHandoffNativeTextAuthorization(workspace, handoffId, authorization) {
  return { ...workspace, nativeTextAuthorizations: (workspace.nativeTextAuthorizations ?? [])
    .filter((item) => item.handoffId !== handoffId).concat(authorization ? [authorization] : []) };
}

export function taskContinuationProgressIssue(reason = '') {
  switch (reason) {
    case 'task-continuation-checkpoint-missing':
    case 'checkpoint-missing':
      return { message: '此任务还没有保存进展。请先记录已经完成的工作和下一步，再重新检查续作条件。', action: '补充任务进展' };
    case 'checkpoint-incomplete':
      return { message: '进展记录缺少阶段、已完成事项或下一步。请补齐后重新检查续作条件。', action: '补齐任务进展' };
    case 'checkpoint-changed':
    case 'context-governance-version-conflict':
      return { message: '任务进展已更新。请核对最新进展，再检查续作条件。', action: '查看任务进展' };
    case 'archive-maintenance-not-integrated':
      return { message: '当前环境无法核对档案更新。可先查看已保存进展，待档案维护可用后再检查续作。', action: '查看任务进展' };
    case 'task-continuation-resume-packet-not-ready':
      return { message: '接续资料还未通过核对。请查看已保存的进展和待处理事项。', action: '查看接续资料' };
    default:
      if (/^archive-(?:maintenance-|source-|state-|transition-|owner-review-|independent-review-|proposed$|stale$|written$|writing$|write_uncertain$|uncertain$)/.test(reason)) {
        return { message: '此任务的档案更新未通过核对。请先查看接续资料，按提示处理档案建议。', action: '查看接续资料' };
      }
      if (reason === 'session-governance-event-pending' || reason === 'session-governance-event-blocked'
        || reason === 'session-governance-assessment-evidence-missing') {
        return { message: '还有会话记录待核对。请在接续资料中查看历史会话授权和相关记录。', action: '查看接续资料' };
      }
      return null;
  }
}
