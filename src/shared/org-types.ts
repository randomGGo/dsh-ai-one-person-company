/**
 * M2-B1 组织配置的数据合同。
 *
 * 范围：只做**配置记录**——Agent、岗位、技能、单一直属组织关系。
 * 本文件描述的数据**不授予任何执行能力、权限、上下文共享或档案访问**。
 * 身份绑定、资源/动作权限、CEO 调度、模型与工具接入属 M2-B2 及后续。
 */

/** 岗位：职责与汇报关系描述，独立于技能保存 */
export interface PositionConfig {
  id: string;
  name: string;
  description: string;
  /** 是否为可编辑示例模板（不代表已获批岗位） */
  isTemplate: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 技能：纯描述性配置/ID，不加载代码、不授予工具权限 */
export interface SkillConfig {
  id: string;
  name: string;
  description: string;
  isTemplate: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SkillCatalogDetails {
  status: 'active' | 'disabled';
  sourceKind: 'manual' | 'sample' | 'reference' | 'unknown';
  sourceUrl?: string;
  version?: string;
  fingerprint?: string;
  license?: string;
  applicability?: string;
  requirements?: string;
}

export type AgentStatus = 'enabled' | 'disabled';

/**
 * Agent 配置。
 *
 * 注意：`roleLabel` 只是普通配置文本，**没有任何调度效果**；
 * 本包不自动任命 CEO，也不因该字段产生上下级或审批含义。
 */
export interface AgentConfig {
  id: string;
  name: string;
  description: string;
  /** 项目归属：必须是已纳管项目名；null 表示未归属 */
  projectName: string | null;
  /** 岗位 ID：null 表示未配置 */
  positionId: string | null;
  /** 技能 ID 列表（可多项，按配置顺序保存） */
  skillIds: string[];
  /** 直属上级 Agent ID：null 表示顶层。单一上级，不支持多上级 */
  managerId: string | null;
  /** 普通配置标签，无调度/权限含义 */
  roleLabel: string | null;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
}

/** 组织关系预览：只表达归属，不表达权限 */
export interface OrgEdge {
  agentId: string;
  agentName: string;
  managerId: string;
  managerName: string;
  /** 跨项目关系：仅记录归属差异，不授予跨项目访问 */
  crossProject: boolean;
}

export interface OrgPreview {
  edges: OrgEdge[];
  roots: { id: string; name: string; status: AgentStatus; projectName: string | null }[];
  /** 组织内是否存在环（正常情况下不可能，因为保存时已拒绝） */
  hasCycle: boolean;
  /** 是否已做身份绑定/权限执行（M2-B1 恒为 false） */
  permissionBindingActive: false;
  note: string;
}

export interface OrgConfigSnapshot {
  agents: AgentConfig[];
  positions: PositionConfig[];
  skills: SkillConfig[];
  preview: OrgPreview;
  /** 配置记录状态声明（UI 与文档共用同一措辞） */
  status: {
    kind: 'config-only';
    label: string;
    detail: string;
  };
}

export interface CreateAgentInput {
  name: string;
  description?: string;
  projectName?: string | null;
  positionId?: string | null;
  skillIds?: string[];
  managerId?: string | null;
  roleLabel?: string | null;
}

export interface UpdateAgentInput extends CreateAgentInput {
  id: string;
}

export interface CreatePositionInput {
  name: string;
  description?: string;
  isTemplate?: boolean;
}

export interface UpdatePositionInput extends CreatePositionInput {
  id: string;
}

export interface CreateSkillInput {
  name: string;
  description?: string;
  isTemplate?: boolean;
  catalog?: SkillCatalogDetails;
}

export interface UpdateSkillInput extends CreateSkillInput {
  id: string;
}

export const ORG_LIMITS = {
  maxNameLength: 80,
  maxDescriptionLength: 600,
  maxProjectNameLength: 120,
  maxSkillRefs: 12,
  maxRoleLabelLength: 40,
  maxIdLength: 80,
  maxTemplateSeed: 4,
} as const;

/** UI 与文档必须一致使用的状态声明 */
export const CONFIG_ONLY_STATUS = {
  kind: 'config-only' as const,
  label: '配置记录，尚未接入执行/权限授权',
  detail:
    '这些记录只保存在本机任务库，用于未来身份绑定与权限执行的准备；当前不授予任何执行、工具、档案或审批能力。组织连线只表示归属关系。',
};

/** 可编辑示例模板：明确标注为示例，不代表用户已批准这些岗位/技能 */
export const SAMPLE_POSITIONS: { name: string; description: string }[] = [
  { name: '示例·项目负责人', description: '示例模板：统筹单个项目内的任务拆解与进度汇总（仅描述，无调度能力）' },
  { name: '示例·执行成员', description: '示例模板：按分配执行单个任务并提交结果（仅描述，无执行能力）' },
  { name: '示例·资料整理', description: '示例模板：整理文档与证据条目（仅描述，无文件访问能力）' },
  { name: '示例·任务交付复核', description: '目标：判断交付是否满足本任务约定。输入：任务目标、交付内容及可核验证据。交付：通过/未通过结论、依据和待补项。停止：目标不清、证据缺失或需要未授权资料/操作时，列明缺口并交回。验收：逐项对照目标，结论可由所列证据复核。仅为文字草稿，不授予权限。设计参考 gstack R01，自写。' },
];

export const SAMPLE_SKILLS: { name: string; description: string }[] = [
  { name: '示例·资料检索', description: '示例模板：描述"能做检索"这一类别，不加载任何代码或工具' },
  { name: '示例·文档写作', description: '示例模板：描述"能写文档"这一类别，不授予写档案能力' },
  { name: '示例·数据核对', description: '示例模板：描述"能核对数据"这一类别，不授予读取权限' },
  { name: '示例·轻量验收记录', description: '目标：把完成情况写成可复核记录。输入：已确认目标、实际结果和现有证据。交付：逐项状态、证据位置、未通过项及下一步。停止：缺少目标或证据时不推断通过，明确标记待补。验收：每项结论都有对应证据，未通过项单列。仅为文字草稿，不授予权限。设计参考 gstack R01，自写。' },
];
