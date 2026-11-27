export const DEFAULT_CEO_AGENT_ID = 'dsh-workbench-default-org-v1-ceo';
export const DEFAULT_ARCHIVE_AGENT_ID = 'dsh-workbench-default-org-v1-archive';
export const DEFAULT_ARCHIVE_CARD_ID = 'dsh-workbench-default-card-v1-archive';
export const BOUND_ARCHIVE_CARD_DESCRIPTION = '协作档案入口与分类索引。';
export const DEFAULT_PROJECT_MANAGER_AGENT_ID = 'dsh-workbench-default-org-v1-project-manager';
export const ACTIVE_PROJECT_NAME = 'AI一人公司';
export const LEGACY_ACTIVE_PROJECT_NAME = 'AI工作台';
export const LEGACY_ACTIVE_PROJECT_NAMES = Object.freeze([LEGACY_ACTIVE_PROJECT_NAME, 'AI 工作台']);
export const LEGACY_DEFAULT_ARCHIVE_AGENT_DESCRIPTION = '协作档案配置角色；当前未接入真实协作档案，不读取或写入档案。';
export const DEFAULT_ARCHIVE_AGENT_DESCRIPTION = '整理协作档案，核对资料来源与版本，汇总变更并提交审核。';

export function displayAgentDescription(agent) {
  return agent?.id === DEFAULT_ARCHIVE_AGENT_ID && agent.description === LEGACY_DEFAULT_ARCHIVE_AGENT_DESCRIPTION
    ? DEFAULT_ARCHIVE_AGENT_DESCRIPTION
    : agent?.description ?? '';
}

export function displayCardDescription(card) {
  const defaultCard = DEFAULT_CARDS.find((item) => item.id === card?.id && item.description === card.description);
  if (defaultCard?.id === DEFAULT_ARCHIVE_CARD_ID) return '在工作台设置中创建或导入协作档案。';
  if (defaultCard?.id === 'dsh-workbench-default-card-v1-workbench') return '跟进 AI一人公司项目的任务和交付。';
  if (defaultCard?.id === 'dsh-workbench-default-card-v1-project') return '填写项目名称和说明，开始跟进项目。';
  return card?.description ?? '';
}

export const DEFAULT_AGENTS = [
  {
    id: DEFAULT_CEO_AGENT_ID,
    name: 'CEO Agent',
    description: '默认组织负责人配置；只表示组织关系，不自动执行任务或调用模型。',
    projectName: null,
    positionId: null,
    skillIds: [],
    managerId: null,
    roleLabel: '默认组织负责人',
    status: 'enabled',
  },
  {
    id: DEFAULT_ARCHIVE_AGENT_ID,
    name: '协作档案 Agent',
    description: DEFAULT_ARCHIVE_AGENT_DESCRIPTION,
    projectName: null,
    positionId: null,
    skillIds: [],
    managerId: 'dsh-workbench-default-org-v1-ceo',
    roleLabel: '协作档案',
    status: 'enabled',
  },
  {
    id: DEFAULT_PROJECT_MANAGER_AGENT_ID,
    name: '项目管理 Agent',
    description: '工作台项目管理配置角色；当前不连接外部项目账号或数据源。',
    projectName: null,
    positionId: null,
    skillIds: [],
    managerId: 'dsh-workbench-default-org-v1-ceo',
    roleLabel: '项目管理',
    status: 'enabled',
  },
];

export const DEFAULT_CARDS = [
  {
    id: DEFAULT_ARCHIVE_CARD_ID,
    title: '协作档案',
    projectName: null,
    responsibleAgentId: 'dsh-workbench-default-org-v1-archive',
    description: '默认占位卡片；尚未连接真实协作档案或档案索引。',
  },
  {
    id: 'dsh-workbench-default-card-v1-workbench',
    title: ACTIVE_PROJECT_NAME,
    projectName: ACTIVE_PROJECT_NAME,
    responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID,
    description: 'AI一人公司默认项目卡片；不连接外部项目账号或数据源。',
  },
  {
    id: 'dsh-workbench-default-card-v1-project',
    title: '待配置项目',
    projectName: null,
    responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID,
    description: '占位卡片；请在用户配置实际项目名称与说明后再使用。',
  },
];
