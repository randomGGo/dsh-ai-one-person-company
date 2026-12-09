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

export function ceoStaffingRole(routing, proposedRole) {
  const roles = executionRoles(routing).map(role => ROLE_SET[role].roleLabel);
  return roles.includes(proposedRole) ? proposedRole : roles[0] ?? proposedRole;
}

const legacySpecialties = new Map([['代码项目', 'software'], ['视频制作', 'video']]);

export function canExecuteCeoSpecialty(agent, routing) {
  if (!agent) return false;
  const roles = executionRoles(routing);
  if (!roles.length) return true;
  if (coordinationRoles.has(agent.roleLabel)) return false;
  if (roles.some(role => teamAgentMatchesRole(agent, role))) return true;
  if (Object.keys(ROLE_SET).some(role => teamAgentMatchesRole(agent, role))) return false;
  const specialty = legacySpecialties.get(agent.roleLabel) ?? legacySpecialties.get(agent.name?.replace(/\s*Agent$/iu, ''));
  return !specialty || specialty === routing.kind;
}

const nonExecution = /^(?:请\s*)?(?:调研|研究|评估|比较|解释|了解|只做.*(?:分析|方案)|先看|看看)/u;
const negated = /^(?:请\s*)?(?:(?:先|暂时|暂)不|不要|无需|不用|不必|不需要|不(?:读(?:取)?|查看|检查|修改|编辑|写入|保存|落盘)|禁止)/u;
const codeArtifact = /(?:写|实现|开发|编写|生成).{0,30}(?:Python|JavaScript|TypeScript|SQL|PowerShell|Bash).{0,20}脚本|(?:写|编写|开发|做)(?:一个|个|一段)?\s*(?:程序|命令行工具|脚本$)|\b(?:write|implement|build)\b.{0,45}\b(?:script|program|code)\b|(?:写|编写|开发).{0,20}(?:视频处理|转码|压缩|批处理|去重).{0,8}脚本|(?:加|添加|增加|修复|实现).{0,18}(?:导出|下载).{0,18}(?:按钮|接口|控件)/iu;
const codeWork = /(?:改|修|加|补|写|实现|开发|重构|优化|编写|生成).{0,25}(?:代码|(?<!视频)脚本|函数|组件|接口|单元测试|测试用例|导出按钮|报错|bug|Python|JavaScript|TypeScript|SQL)|\b(?:write|fix|implement|refactor|add)\b.{0,45}\b(?:script|code|test|bug|api|function)\b/iu;
const codeFileDeliverable = /(?:交付|写入|保存(?:到|为)|生成)\s*[「“"‘'\x60]?[\w./\\-]+\.(?:[cm]?[jt]s|[jt]sx|py|sql|ps1|sh)(?![\w.-])/iu;
const softwareFault = /(?:修复|修一下)[^：:]{0,18}(?:登录|启动|运行|编译|构建|导入|导出|程序|系统|页面|服务|数据库)[^：:]{0,8}异常/u;
const videoPlanning = /(?:写|做|制作|编排|设计|画).{0,20}(?:(?:视频|短片|宣传片|口播).{0,6}脚本|分镜)|脚本与分镜/u;
const videoOutput = /(?:做|制作|拍摄|生成|剪(?:辑|出)?|渲染|输出|导出).{0,24}(?:短视频|宣传视频|宣传片|短片|成片|视频文件|MP4)|剪成片/iu;

const inlineCodeOnly = /^(?:(?:最终|最后)\s*)?(?:(?:只|仅)(?:需|要)?(?:交(?:付)?|给(?:我)?|贴(?:出)?|输出|提供)|直接贴(?:出)?)\s*(?:完整(?:的)?\s*)?(?:函数(?:的)?\s*)?(?:源代码|源码|代码(?:片段|示例)?|示例代码)(?:\s*(?:正文|文本))?$/u;
const codeWorkspaceAction = /(?:读(?:取)?|查看|检查|修改|编辑|写入|保存到|落盘到).{0,24}(?:工作区|仓库|目录|文件|[\\/]|\.[a-z0-9]{1,8}\b)/iu;
const requestedToolAction = /^(?:(?:请|但(?:是)?|先|并|再|然后|随后|实际)\s*)*(?:(?:在|从)\s*(?:工作区|仓库|本地|终端)(?:里|中)?\s*)?(?:联网|搜索|查阅|查询|读取|查看|运行|执行|测试|调用.{0,15}工具)/u;

export function ceoGoalRequestsToolFreeOutput(goal) {
  const clauses = goal.split(/[，,。！？；;\n]/u).map(clause => clause.trim());
  if (clauses.some(clause => requestedToolAction.test(clause))) {
    return false;
  }
  if (clauses.some(clause => /^(?:不(?:用|使用|调用)|无需(?:使用|调用)|禁止(?:使用|调用))(?:任何)?工具$/u.test(clause))) {
    return true;
  }
  const noFileIO = clauses.includes('不读写文件')
    || clauses.includes('不读取文件') && clauses.includes('不写入文件');
  const noExecution = clauses.some(clause => /^(?:不(?:用|要|必)?|无需|禁止)(?:运行|执行)(?:代码|脚本)?$/u.test(clause));
  if (!noExecution || !clauses.some(clause => inlineCodeOnly.test(clause))) return false;
  if (noFileIO) return true;
  return clauses.some(clause => /^(?:不(?:用|要|必)?|无需|禁止)(?:落盘|写入文件)$/u.test(clause))
    && !clauses.some(clause => !negated.test(clause) && (codeWorkspaceAction.test(clause) || codeFileDeliverable.test(clause)));
}

export function ceoGoalRouting(goal, videoProjectName = null) {
  const trimmed = goal.trim();
  if (nonExecution.test(trimmed)) return null;
  const clauses = trimmed.split(/[，,。！？；;\n]/u).map(clause => clause.trim())
    .filter(clause => clause && !negated.test(clause) && !nonExecution.test(clause));
  const softwareProjects = clauses.map(softwareProjectFromGoal);
  const software = softwareProjects.find(Boolean);
  const code = Boolean(software || clauses.some(clause => codeArtifact.test(clause) || codeFileDeliverable.test(clause)
    || !videoPlanning.test(clause) && (codeWork.test(clause) || softwareFault.test(clause))));
  const codeIsDeliverable = codeArtifact.test(clauses[0] ?? '') || Boolean(softwareProjects[0]);
  const videoClauses = clauses.filter((clause, index) => !softwareProjects[index] && !codeArtifact.test(clause)
    && !(codeIsDeliverable && index > 0 && /^(?:用(?:它|这个脚本|该脚本)|用于|把|将)/u.test(clause)));
  const videoWorkflows = videoClauses.map(clause => videoWorkflowForGoal(clause));
  const video = videoWorkflows.find(Boolean);
  const requiresVideoOutput = videoClauses.some((clause, index) => !videoPlanning.test(clause)
    && (videoOutput.test(clause) || videoWorkflows[index]?.id === 'video-existing-footage-edit'));
  const videoTask = Boolean(video || requiresVideoOutput || videoClauses.some(clause => videoPlanning.test(clause)));
  if (code === videoTask) {
    return !code && videoProjectName && !ceoGoalRequestsToolFreeOutput(goal)
      ? { kind: 'video', projectName: videoProjectName, needsWorkspace: true, requiresVideoOutput: true }
      : null;
  }
  if (code) {
    const inlineSource = clauses.some(clause => inlineCodeOnly.test(clause))
      && !clauses.some(clause => codeWorkspaceAction.test(clause) || codeFileDeliverable.test(clause));
    return {
      kind: 'software',
      projectName: software?.projectName ?? '代码项目',
      needsWorkspace: !inlineSource && !/(?:只|仅|直接)(?:需|要|给我|输出|提供|贴出|贴)?\s*(?:给一段|给出|文本|代码片段|示例代码|代码示例)|不(?:用|要)落盘/u.test(goal),
    };
  }
  const topic = videoClauses[0]?.match(/[“「『]([^”」』]{2,50})[”」』]/u)?.[1]?.trim();
  return { kind: 'video', projectName: video?.projectName ?? topic ?? '视频制作',
    needsWorkspace: requiresVideoOutput, ...(requiresVideoOutput && { requiresVideoOutput: true }) };
}

const externalDelivery = /对外\s*发(?:送|给|放)|发(?:送)?给(?:客户|试用者|外部(?:用户|人员|试用者))|发邮件|send\s+email/iu;
const outboundDraft = /^(?:请\s*)?(?:(?:只|仅)(?:需|要)?\s*)?(?:写|起草|拟写|准备).*(?:草稿|初稿|样稿|模板)\s*$/u;
const sendAfterDraft = /(?:并(?:且)?|再|然后|随后|完成后|写好后)\s*.*(?:对外\s*发|发(?:送)?给|发邮件)/u;
const sendWithoutRecipient = /^(?:(?:等|待|经)?(?:用户|我|你|负责人)?(?:确认|批准|同意|决定|审批(?:通过)?)后\s*)?(?:(?:再|然后|随后|完成后|写好后|并(?:且)?)\s*)?发(?:送(?:出去)?|出(?:去)?)?(?:\s*(?:这|该)(?:份|则)?(?:通知|公告|稿件|草稿))?$/u;
const majorProposalDraft = /^(?:请\s*)?(?:先\s*)?(?:(?:只|仅)(?:需|要)?\s*)?(?:写|起草|拟写|准备|整理)\s*(?:一份|一版|一个)?\s*(?:关于\s*)?(?:追加预算|正式上线|上线发布)\s*(?:的\s*)?(?:审批(?:申请)?草稿|方案(?:草稿)?|草稿|建议(?:稿)?|检查清单)(?:[，,]\s*(?:实际操作待我决定|实际操作另行确认|暂不执行|不执行))?[。！？.!?]?$/u;

export function ceoGoalRequiresDecision(goal) {
  if (majorProposalDraft.test(goal.trim())) return false;
  const actions = goal.split(/[。！？；;\n，,]/u).map(part => part.trim());
  const externalDraftRequested = actions.some(part => externalDelivery.test(part) && outboundDraft.test(part));
  return actions.some(part => !/^(?:请\s*)?(?:先\s*)?(?:不(?:要|必|需要|做|能|允许|发送|发给|对外发)|无需|禁止|暂不)/u.test(part)
    && (/部署到|部署生产|正式上线|上线发布|发布到|上架|付款|充值|追加预算|扩大权限|删除(?:真实|数据库|目录|项目|仓库)|清空(?:数据库|目录|工作库)|重置数据|格式化磁盘|不可逆|git\s+push|push\s+to|production\s+deploy/iu.test(part)
      || (externalDelivery.test(part) && (!outboundDraft.test(part) || sendAfterDraft.test(part)))
      || (externalDraftRequested && sendWithoutRecipient.test(part))));
}

export function buildCeoStaffingPrompt({ ceoStaffingScope: scope }) {
  return [
    '你是人力资源 Agent。替 CEO 在列出的本项目成员和全局成员里找合适的现有人选。',
    '只根据下列候选成员判断能否复用。名单已由工作台核对，候选成员为空时直接返回 agentRef 为 null 及缺岗原因。',
    '先查能否复用。结合岗位和候选人已登记的技能名称，说明与任务相符的依据。候选不能完成任务时建议补岗。不调用工具，不查询目录、工作区或其他成员名单，不创建员工、修改团队或授权。',
    `项目：${scope.projectName ?? '无项目'}\n任务：${scope.goal}\n缺岗：${scope.role}\n候选成员：${JSON.stringify(scope.candidates)}`,
    ...(scope.capability ? [`工作台核对的原项目能力：${JSON.stringify(scope.capability)}。报告可复用人选及未就绪能力的依据，留在原任务由 Owner 补齐。`] : []),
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
