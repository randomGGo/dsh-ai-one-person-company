import { DEFAULT_AGENTS } from '../shared/default-organization.mjs';
import { ROLE_SET, softwareProjectFromGoal, teamAgentMatchesRole, videoWorkflowForGoal } from '../shared/team-workflows.mjs';

const coordinationRoles = new Set([...DEFAULT_AGENTS.map(agent => agent.roleLabel), '任务拆分与验收']);
const specialistRoles = {
  software: ['developer', 'lead', 'backend', 'frontend', 'data', 'ops'],
  video: ['director', 'writer', 'storyboard'],
  editing: ['editor'],
};

function executionRoles(routing) {
  return specialistRoles[routing?.kind === 'video' && routing.needsWorkspace ? 'editing' : routing?.kind] ?? [];
}

export function ceoStaffingRole(routing) {
  return ROLE_SET[executionRoles(routing)[0]]?.roleLabel;
}

export function canExecuteCeoSpecialty(agent, routing) {
  if (!agent) return false;
  const roles = executionRoles(routing);
  if (!roles.length) return true;
  if (coordinationRoles.has(agent.roleLabel)) return false;
  return roles.some(role => teamAgentMatchesRole(agent, role))
    || !Object.keys(ROLE_SET).some(role => teamAgentMatchesRole(agent, role));
}

export function ceoGoalRouting(goal) {
  const software = softwareProjectFromGoal(goal);
  const video = videoWorkflowForGoal(goal);
  const researchOnly = /^(?:请\s*)?(?:调研|研究|评估|比较|解释|了解|只做.*(?:分析|方案)|先看|看看)/u.test(goal);
  const code = !researchOnly && (software
    || /(?:改|修|加|补|写|实现|开发|重构|优化|编写|生成).{0,25}(?:代码|(?<!视频)脚本|函数|组件|接口|单元测试|测试用例|导出按钮|报错|异常|bug|Python|JavaScript|TypeScript|SQL)|(?:\b(?:write|fix|implement|refactor|add)\b).{0,45}\b(?:script|code|test|bug|api|function)\b/iu.test(goal));
  const videoTask = !researchOnly && (video || /(?:写|做|剪|制作|编排).{0,20}(?:视频脚本|分镜|短视频|剪辑|成片)/u.test(goal));
  if (Boolean(code) === Boolean(videoTask)) return null;
  if (code) {
    return {
      kind: 'software',
      projectName: software?.projectName ?? '代码项目',
      needsWorkspace: !/(?:只|仅|直接)(?:需|要|给我|输出|提供|贴出|贴)?\s*(?:给一段|给出|文本|代码片段|示例代码|代码示例)|不(?:用|要)落盘/u.test(goal),
    };
  }
  return { kind: 'video', projectName: video?.projectName ?? '视频制作',
    needsWorkspace: /剪成片|输出视频文件|渲染成片|剪出|剪辑.*素材/u.test(goal) };
}

export function ceoGoalRequiresDecision(goal) {
  const actions = goal.split(/[。！？；;\n，,]/u);
  return actions.some(part => !/^(?:请)?(?:先)?(?:不要|无需|禁止|不必|不需要|不做|暂不|不能|不允许)/u.test(part.trim())
    && /部署到|部署生产|正式上线|上线发布|发布到|上架|对外发送|发给客户|发邮件|付款|充值|追加预算|扩大权限|删除(?:真实|数据库|目录|项目|仓库)|清空(?:数据库|目录|工作库)|重置数据|格式化磁盘|不可逆|git\s+push|push\s+to|send\s+email|production\s+deploy/iu.test(part));
}

export function buildCeoStaffingPrompt({ ceoStaffingScope: scope }) {
  return [
    '你是人力资源 Agent。替 CEO 在列出的本项目成员和全局成员里找合适的现有人选。',
    '先查能否复用。候选岗位不能完成任务时建议补岗，禁止创建员工、修改团队或授权。',
    `项目：${scope.projectName ?? '无项目'}\n任务：${scope.goal}\n缺岗：${scope.role}\n候选成员：${JSON.stringify(scope.candidates)}`,
    '仅输出 JSON，格式 {"agentRef":"M1","reason":"复用依据"}。无人适合填 {"agentRef":null,"reason":"缺口及建议"}。',
  ].join('\n');
}

export function normalizeCeoStaffingResponse(input, scope) {
  if (!input || !Object.hasOwn(input, 'agentRef') || typeof input.reason !== 'string'
    || !input.reason.trim() || input.reason.trim().length > 240) throw new Error('ceo-staffing-result-invalid');
  const candidate = scope.candidates.find(item => item.ref === input.agentRef);
  if (input.agentRef !== null && !candidate) throw new Error('ceo-staffing-candidate-invalid');
  return { agentId: candidate?.id ?? null, reason: input.reason.trim() };
}
