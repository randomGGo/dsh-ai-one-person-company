const list = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];

export function loadTaskResumeContext({ handoff, packet, fromSessionId, toSessionId, instructions = '', sameSessionContinuation = false } = {}) {
  if (!handoff?.snapshot || packet?.status !== 'ready' || !packet.checkpoint
    || packet.handoffId !== handoff.id
    || packet.executionBinding?.sessionId !== fromSessionId
    || typeof toSessionId !== 'string' || !toSessionId
    || (sameSessionContinuation ? toSessionId !== fromSessionId : toSessionId === fromSessionId)) {
    throw new Error('task-resume-context-binding-invalid');
  }
  const snapshot = handoff.snapshot;
  const questionOnly = snapshot.purpose === 'query' && snapshot.card == null;
  if (questionOnly && (snapshot.queryScope?.version !== 1 || snapshot.queryScope?.kind !== 'question-only')) {
    throw new Error('task-resume-question-only-scope-invalid');
  }
  const metrics = (snapshot.card?.metrics ?? []).map(({ id, name, value, unit, period }) => ({ id, name, value, unit, period }));
  const checkpoint = packet.checkpoint;
  return [
    sameSessionContinuation
      ? '你正在同一正式任务的当前 DSH 会话中继续工作。只使用本任务冻结上下文、当前 checkpoint 与列出的证据引用，不重发旧提示，不加载或复述无关历史会话。'
      : '你正在同一正式任务的新 DSH 会话中继续工作。只使用本任务冻结上下文、当前 checkpoint 与列出的证据引用，不加载或复述无关历史会话。',
    `任务 ID：${handoff.id}`,
    `旧会话：${fromSessionId}`,
    `当前会话：${toSessionId}`,
    `任务目标：${snapshot.goal}`,
    `员工：${snapshot.agent.name}`,
    `员工职责：${snapshot.agent.description || '未填写'}`,
    ...(instructions ? [`员工规则：\n${instructions}`] : []),
    ...(questionOnly ? ['无业务卡片、项目资料、指标或档案正文；只使用原问题和冻结岗位上下文。'] : [
      `业务卡片：${snapshot.card.title}`,
      `项目：${snapshot.card.projectName || '未归属项目'}`,
      `任务资料与口径：${snapshot.card.description || '未填写'}`,
      `已有指标：${JSON.stringify(metrics)}`,
    ]),
    `接续阶段：${checkpoint.stage ?? ''}`,
    `已完成进度：${checkpoint.progress ?? ''}`,
    `阻塞项：${JSON.stringify(list(checkpoint.blockers))}`,
    `下一步：${checkpoint.nextStep ?? ''}`,
    `证据引用：${JSON.stringify(list(checkpoint.evidenceRefs))}`,
    ...(typeof packet.archive?.archiveSummary === 'string' && packet.archive.archiveSummary.trim()
      ? [`档案阶段摘要（经档案岗核对）：${packet.archive.archiveSummary.trim()}`] : []),
    ...(list(packet.archive?.archiveEvidenceRefs).length
      ? [`档案证据引用：${JSON.stringify(list(packet.archive.archiveEvidenceRefs))}`] : []),
    '不要重发旧会话中的原始提示词或假定旧操作失败。先核对上述 checkpoint 和证据引用，再从下一步继续；遵守当前权限与原任务范围。',
    questionOnly
      ? '只返回一个 JSON 对象，不要 Markdown 代码围栏或其它文字。格式：{"version":1,"summary":"直接回答","metrics":[]}。无法从获准上下文确认时，在 summary 中说明。'
      : '只返回一个 JSON 对象，不要 Markdown 代码围栏或其它文字。格式：{"version":1,"summary":"简短结果","metrics":[{"id":"已有指标ID","value":42,"period":"统计期间"}]}。',
    ...(questionOnly ? [] : ['metrics 只可引用已有指标 ID；没有可回写的指标时返回空数组。数值必须来自冻结上下文的计算或已验证事实，不得编造；无法确认时在 summary 中说明。']),
  ].join('\n');
}
