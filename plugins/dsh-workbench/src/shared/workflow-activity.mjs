export function workflowExecutionActivity(status, assignee = '执行人') {
  return {
    pending: ['子任务待启动', '打开子任务核对执行范围，再决定是否启动', '你'],
    queued: ['子任务已排队', '等待系统领取子任务', '系统'],
    queued_paused: ['子任务排队已暂停', '打开子任务核对暂停原因', '你'],
    starting: ['子任务正在启动', '等待启动确认', assignee],
    running: ['子任务执行中', '打开子任务查看执行进度', assignee],
    completed: ['子任务已完成，待提交成果', '核对本轮执行结果并提交复核', '负责人'],
    failed: ['子任务失败，待核对', '打开子任务查看失败原因', '你'],
    interrupted: ['子任务中断，待核对', '打开子任务核对原会话和已保存结果', '你'],
    cancelled: ['子任务已撤回，待核对', '打开子任务核对撤回记录并决定下一步', '你'],
  }[status];
}

export function workflowReviewActivity(status, reviewer = '独立复核人') {
  return {
    pending: ['待复核人处理', `等待${reviewer}开始复核`, reviewer],
    queued: ['复核已排队', '等待复核任务启动', reviewer],
    starting: ['复核人正在启动', `等待${reviewer}确认复核启动`, reviewer],
    running: ['复核人正在复核', `查看${reviewer}的复核进度`, reviewer],
    completed: ['待负责人核对', '复核已结束，由负责人核对结果', '负责人'],
    failed: ['复核失败，待负责人核对', '核对复核失败原因并决定是否恢复', '负责人'],
    queued_paused: ['复核已暂停，待负责人恢复', '核对暂停原因并决定是否恢复', '负责人'],
    interrupted: ['复核中断，待负责人核对', '核对复核进度并决定是否恢复', '负责人'],
    cancelled: ['复核已取消，待负责人核对', '核对取消状态并决定下一步', '负责人'],
  }[status];
}

export const workflowStepActions = {
  planned: ['步骤待派发', '核对步骤的验收标准，选好执行人后派发。', '查看待派发步骤'],
  dispatched: ['步骤已派发', '打开步骤查看执行任务和交付进度', '查看已派发步骤'],
  submitted: ['交付待复核', '查看本轮成果并选择复核方式', '查看待复核步骤'],
  rework: ['步骤待返工', '打开步骤查看退回意见和返工要求', '查看待返工步骤'],
};

export function activeWorkflowStepLabel(step) {
  if (step?.status === 'dispatched' && step.executionProgress) {
    return workflowExecutionActivity(step.executionProgress.status)?.[0] ?? workflowStepActions.dispatched[0];
  }
  if (step?.status === 'submitted' && step.reviewProgress) {
    return workflowReviewActivity(step.reviewProgress.status)?.[0] ?? workflowStepActions.submitted[0];
  }
  return workflowStepActions[step?.status]?.[0];
}
