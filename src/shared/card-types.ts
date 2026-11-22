/**
 * M2-C1 本机项目卡片显示设置：共享数据合同。
 *
 * 边界提醒（渲染层也据此显示文案）：
 * - 这些字段是**工作台本机配置**，不回写项目 Markdown 或业务状态；
 * - `displayTitle` / `localNote` 是纯文本，渲染时必须按文本显示，不做 HTML 解释；
 * - 隐藏只影响总览是否显示，不删除项目或档案。
 */

export interface CardSettings {
  projectName: string;
  sortIndex: number;
  visible: boolean;
  /** 本机显示标题；null 表示沿用正式项目名称 */
  displayTitle: string | null;
  /** 本机备注；null 表示无 */
  localNote: string | null;
  updatedAt: string;
}

export const CARD_LIMITS = {
  maxProjectName: 120,
  maxDisplayTitle: 80,
  maxLocalNote: 500,
} as const;

/**
 * M2-C3 本机「相关项目」引用（共享数据合同）。
 *
 * 边界：
 * - 只引用**正式项目名称**（`name`），**绝不**用 C1 `displayTitle` 当身份键；
 * - 引用是**无向**的：A-B 与 B-A 是同一条，存储时归一化；
 * - 纯本机配置，不创建 / 删除项目，不表示权限、依赖或档案写入；
 * - 目标可能已不在当前索引中（孤儿引用）—— 保留并显示为「当前索引中不可用」，
 *   允许删除，但绝不自动删除。
 */
export interface CardLink {
  /** 一端项目（正式项目名称） */
  projectName: string;
  /** 另一端项目（正式项目名称） */
  relatedName: string;
  updatedAt: string;
}

/** 未保存设置时总览保留的默认可见卡片数（保持现有行为） */
export const DEFAULT_VISIBLE_CARDS = 6;

export const CARD_COPY = {
  /** 卡片区块固定说明 */
  localOnly: '卡片布局与显示标题/备注只保存在本机工作台，不回写项目文档。',
  simulationNote: '卡片是业务对象的显示入口；当前不连接 Agent 执行，也不改变项目内容。',
  hiddenNote: '隐藏只影响总览显示，项目文档与来源链接仍然存在，可随时重新显示。',
} as const;
