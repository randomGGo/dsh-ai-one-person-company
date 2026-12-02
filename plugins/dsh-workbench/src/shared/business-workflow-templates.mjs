const INSTALLATION_GUIDE = Object.freeze({
  templateId: 'installation-guide',
  title: '安装指南',
  description: '整理一份可复现、可核对并说明适用范围的安装指南。',
  steps: Object.freeze([
    Object.freeze({
      title: '确认安装对象与适用环境',
      recommendedRole: '业务负责人',
      acceptance: '责任：业务负责人确认产品名称、版本、目标用户和适用设备/系统。\n交付：安装前置条件、所需权限、来源及已知限制清单。\n复核：缺失或未经验证的信息明确标为待确认，不把推测写成要求。',
    }),
    Object.freeze({
      title: '编写逐步安装说明',
      recommendedRole: '安装执行者',
      acceptance: '责任：安装执行者按确认的环境编写从准备到完成的操作步骤。\n交付：每步包含操作、预期可见结果和失败时的处理或停止方式。\n复核：步骤中的版本、路径、权限和下载来源可核对；未经授权的外发、付费或系统变更不列为默认操作。',
    }),
    Object.freeze({
      title: '独立复核安装路径与风险',
      recommendedRole: '独立复核者',
      acceptance: '责任：独立复核者依据指南和同版证据逐步检查，不代替执行者或用户批准操作。\n交付：按步骤记录通过、返工或待验证项，并给出可定位依据。\n复核：覆盖全新安装前置条件、成功判据、常见失败处理及回退/恢复说明；未实际验证的环境清楚列明。',
    }),
    Object.freeze({
      title: '整理交付并确认使用范围',
      recommendedRole: '项目负责人',
      acceptance: '责任：项目负责人整合指南、复核结果和未解决事项。\n交付：带版本与适用环境的指南、验证记录、已知限制及用户验收入口。\n复核：用户能按文档判断是否适用、如何确认安装成功，以及何时停止并求助；指南完成不代表已安装或已获发布批准。',
    }),
  ]),
});

export const BUSINESS_WORKFLOW_TEMPLATES = Object.freeze([INSTALLATION_GUIDE]);

export function businessWorkflowTemplateForGoal(goal) {
  if (typeof goal !== 'string' || goal.length > 500) return null;
  const normalized = goal.trim();
  if (!/(?:安装指南|安装说明)/.test(normalized)
    || !/(?:写|编写|撰写|制作|整理|制定|完善|创建|准备)/.test(normalized)
    || /(?:怎么写|如何写|查询|搜索|调研|研究|比较|是否|要不要|可能|考虑)/.test(normalized)) return null;

  const template = BUSINESS_WORKFLOW_TEMPLATES.find(({ templateId }) => templateId === 'installation-guide');
  return template ? {
    kind: 'business',
    templateId: template.templateId,
    title: template.title,
    description: template.description,
    steps: template.steps.map((step) => ({ ...step })),
  } : null;
}
