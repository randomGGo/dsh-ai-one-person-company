/**
 * M2-B2A 共享数据合同：身份、策略与 broker 结果。
 *
 * 注意：这里**没有** agentId 入参类型。Agent 身份由主进程绑定，请求不携带、也不能指定。
 */

export type GrantAction = 'list' | 'read';
export type GrantEffect = 'allow' | 'require-approval' | 'deny';

export interface GrantRecord {
  id: string;
  agentId: string;
  projectName: string;
  action: GrantAction;
  resource: string;
  effect: GrantEffect;
  createdAt: string;
  updatedAt: string;
}

export interface GrantSetInput {
  agentId: string;
  projectName: string;
  action: GrantAction;
  resource: string;
  effect: GrantEffect;
}

export interface BrokerListEntry {
  relPath: string;
  title: string;
  category: string;
  bytes: number;
  modifiedAt: string;
  lineCount: number;
}

/** broker 结果：成功、待审批、或（由 IPC 转换的）拒绝错误 */
export type AgentBrokerResult =
  | { status: 'ok'; action: 'list'; entries: BrokerListEntry[] }
  | {
      status: 'ok';
      action: 'read';
      relPath: string;
      title: string;
      text: string;
      truncated: boolean;
      bytes: number;
    }
  | {
      status: 'pending-approval';
      action: GrantAction;
      reason: string;
      meta: Record<string, unknown>;
    };

/** 界面用于说明的固定文案（与后端语义一致） */
export const SECURITY_COPY = {
  defaultDeny: '未配置策略时默认拒绝（deny）',
  hardDeny: '04-推广 / 90-历史归档 / 99-杂项归档 对 Agent 始终硬拒绝，任何策略都不能覆盖',
  projectScope: 'Agent 只能访问被授权项目内的 Markdown 文本',
  noInheritance: '组织关系、岗位、技能、角色标签都不产生权限继承',
  configOnly: '策略只由 Owner 管理通道修改；Agent 通道不能读写策略',
} as const;
