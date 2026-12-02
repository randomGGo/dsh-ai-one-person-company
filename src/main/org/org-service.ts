import { DatabaseSync } from 'node:sqlite';

import {
  CONFIG_ONLY_STATUS,
  ORG_LIMITS,
  SAMPLE_POSITIONS,
  SAMPLE_SKILLS,
  type AgentConfig,
  type AgentStatus,
  type CreateAgentInput,
  type CreatePositionInput,
  type CreateSkillInput,
  type OrgConfigSnapshot,
  type OrgEdge,
  type OrgPreview,
  type PositionConfig,
  type SkillConfig,
  type SkillCatalogDetails,
  type UpdateAgentInput,
  type UpdatePositionInput,
  type UpdateSkillInput,
} from '../../shared/org-types';

/**
 * M2-B1 组织配置服务。
 *
 * 只做配置记录的读写与引用校验，不授予任何执行/权限能力：
 * - 不接模型、网络、工具、shell；
 * - 不改任务语义，不触发模拟任务；
 * - 组织关系只用于归属表达。
 *
 * 校验要点（合同必须行为 2/3）：
 * - 拒绝自环与多节点环；
 * - 拒绝未知岗位/技能/上级引用与未知项目；
 * - 被引用的岗位/技能/上级不允许删除（保守拒绝并说明引用方）；
 * - 被引用的 Agent 不允许停用（保守拒绝并说明引用方）；
 * - 允许跨项目组织关系，但不授予跨项目数据访问。
 */

export class OrgConfigError extends Error {
  readonly code:
    | 'invalid-input'
    | 'not-found'
    | 'conflict'
    | 'reference-in-use'
    | 'store-unavailable'
    | 'write-failed';

  readonly detail: Record<string, unknown>;

  constructor(code: OrgConfigError['code'], message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'OrgConfigError';
    this.code = code;
    this.detail = detail;
  }
}

interface Row {
  [key: string]: unknown;
}

type CatalogSkill = SkillConfig & { catalog?: SkillCatalogDetails & { updatedAt: string } };

const SELECT_CATALOG_SKILL = `SELECT skill.*, details.status AS catalog_status,
  details.details_json AS catalog_json, details.updated_at AS catalog_updated_at
  FROM skills skill LEFT JOIN skill_catalog_details details ON details.skill_id=skill.id`;

function nowIso(): string {
  return new Date().toISOString();
}

function requireText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrgConfigError('invalid-input', `参数 ${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new OrgConfigError('invalid-input', `参数 ${field} 超出长度限制（${max}）`);
  }
  return trimmed;
}

function optionalText(value: unknown, max: number, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new OrgConfigError('invalid-input', `参数 ${field} 必须是字符串或空值`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new OrgConfigError('invalid-input', `参数 ${field} 超出长度限制（${max}）`);
  }
  return trimmed;
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeSkillCatalog(input: SkillCatalogDetails | undefined): SkillCatalogDetails | null {
  if (input === undefined) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['status','sourceKind','sourceUrl','version','fingerprint','license','applicability','requirements'].includes(key))
    || !['active','disabled'].includes(input.status) || !['manual','sample','reference','unknown'].includes(input.sourceKind)) {
    throw new OrgConfigError('invalid-input', '技能目录信息无效');
  }
  const details: SkillCatalogDetails = { status: input.status, sourceKind: input.sourceKind };
  const limits = { sourceUrl: 2048, version: 160, fingerprint: 64, license: 512, applicability: 600, requirements: 600 } as const;
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    const value = optionalText(input[key], limits[key], key);
    if (value !== null) details[key] = value;
  }
  if (details.sourceUrl) {
    let url: URL;
    try { url = new URL(details.sourceUrl); }
    catch { throw new OrgConfigError('invalid-input', '技能来源须填写有效的 HTTPS 网址'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search) {
      throw new OrgConfigError('invalid-input', '技能来源须填写不含凭据或查询参数的 HTTPS 网址');
    }
  }
  if (details.fingerprint && !/^[a-f0-9]{64}$/i.test(details.fingerprint)) {
    throw new OrgConfigError('invalid-input', '技能来源指纹须为 SHA-256');
  }
  return details;
}

export interface OrgServiceOptions {
  /** 已纳管项目名列表（来自档案索引，只读）；用于校验 projectName */
  knownProjects: () => Promise<string[]>;
}

export class OrgConfigService {
  private readonly db: DatabaseSync;
  private readonly options: OrgServiceOptions;
  /** 仅测试用：写入前抛出，验证失败不落库 */
  private readonly simulateWriteFailure: boolean;

  constructor(db: DatabaseSync, options: Partial<OrgServiceOptions & { simulateWriteFailure: boolean }> = {}) {
    this.db = db;
    this.options = {
      knownProjects: options.knownProjects ?? (async () => []),
    };
    this.simulateWriteFailure = options.simulateWriteFailure === true;
  }

  private writeGuard(): void {
    if (this.simulateWriteFailure) {
      throw new OrgConfigError('write-failed', '模拟配置写入失败（测试注入）');
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------- 读取

  listPositions(): PositionConfig[] {
    return (this.db.prepare('SELECT * FROM positions ORDER BY created_at, id').all() as Row[]).map(
      mapPosition,
    );
  }

  listSkills(): SkillConfig[] {
    return (this.db.prepare('SELECT * FROM skills ORDER BY created_at, id').all() as Row[]).map(
      mapSkill,
    );
  }

  listActiveSkills(): SkillConfig[] {
    return (this.db.prepare(`SELECT skill.* FROM skills skill LEFT JOIN skill_catalog_details details ON details.skill_id=skill.id
      WHERE details.status IS NULL OR details.status='active' ORDER BY skill.created_at,skill.id`).all() as Row[]).map(mapSkill);
  }

  listSkillCatalog(): CatalogSkill[] {
    return (this.db.prepare(`${SELECT_CATALOG_SKILL}
      ORDER BY skill.created_at,skill.id`).all() as Row[]).map(mapCatalogSkill);
  }

  getCatalogSkill(id: string): CatalogSkill | undefined {
    const row = this.db.prepare(`${SELECT_CATALOG_SKILL} WHERE skill.id = ?`).get(id);
    return row && mapCatalogSkill(row);
  }

  private getSkill(id: string): SkillConfig | undefined {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id);
    return row && mapSkill(row);
  }

  private saveSkillCatalog(id: string, details: SkillCatalogDetails | null, at: string): void {
    if (details === null) return;
    this.db.prepare(`INSERT INTO skill_catalog_details(skill_id,status,details_json,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(skill_id) DO UPDATE SET status=excluded.status,details_json=excluded.details_json,updated_at=excluded.updated_at`)
      .run(id, details.status, JSON.stringify(details), at);
  }

  listAgents(): AgentConfig[] {
    const rows = this.db.prepare('SELECT * FROM agents ORDER BY created_at, id').all() as Row[];
    const skillRows = this.db
      .prepare('SELECT agent_id, skill_id FROM agent_skills ORDER BY agent_id, seq')
      .all() as Row[];
    const skillsByAgent = new Map<string, string[]>();
    for (const row of skillRows) {
      const agentId = String(row.agent_id);
      const list = skillsByAgent.get(agentId) ?? [];
      list.push(String(row.skill_id));
      skillsByAgent.set(agentId, list);
    }
    return rows.map((row) => mapAgent(row, skillsByAgent.get(String(row.id)) ?? []));
  }

  getAgent(id: string): AgentConfig {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new OrgConfigError('not-found', 'Agent 不存在');
    const skillIds = (
      this.db.prepare('SELECT skill_id FROM agent_skills WHERE agent_id = ? ORDER BY seq').all(id) as Row[]
    ).map((item) => String(item.skill_id));
    return mapAgent(row, skillIds);
  }

  /** 完整的组织配置快照（含组织预览与状态声明） */
  snapshot(statusResolver?: (name: string | null) => AgentStatus | null): OrgConfigSnapshot {
    const agents = this.listAgents();
    const positions = this.listPositions();
    const skills = this.listSkills();
    const byId = new Map(agents.map((agent) => [agent.id, agent]));

    const edges: OrgEdge[] = [];
    for (const agent of agents) {
      if (!agent.managerId) continue;
      const manager = byId.get(agent.managerId);
      if (!manager) continue;
      edges.push({
        agentId: agent.id,
        agentName: agent.name,
        managerId: manager.id,
        managerName: manager.name,
        crossProject: agent.projectName !== manager.projectName,
      });
    }

    // 根 = 没有直属上级的 Agent（managerId 为 null 或指向不存在的 Agent）。
    //
    // 2026-10-26 R1 修正：原实现取「不被任何 Agent 管理的 ID」，那是**叶节点**，
    // 三层树 A(无上级) ← B ← C 时只返回 C，把层级画反。现在直接按 managerId 判定。
    const roots = agents
      .filter((agent) => {
        if (!agent.managerId) return true;
        // 上级已不存在（理论上不会发生，因为删除被引用对象会被拒）时也按根处理，
        // 避免这类数据在预览里彻底消失。
        return !byId.has(agent.managerId);
      })
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        status: statusResolver ? (statusResolver(agent.name) ?? agent.status) : agent.status,
        projectName: agent.projectName,
      }));

    const preview: OrgPreview = {
      edges,
      roots,
      hasCycle: detectCycle(agents),
      permissionBindingActive: false,
      note: '连线只表示组织归属；不共享权限、上下文、档案或审批授权，也不产生任务执行能力。',
    };

    return { agents, positions, skills, preview, status: CONFIG_ONLY_STATUS };
  }

  // ---------------------------------------------------------------- 岗位

  createPosition(input: CreatePositionInput): PositionConfig {
    this.writeGuard();
    const name = requireText(input?.name, ORG_LIMITS.maxNameLength, 'name');
    const description = optionalText(input?.description, ORG_LIMITS.maxDescriptionLength, 'description') ?? '';
    const at = nowIso();
    const id = newId('pos');
    this.tx(() => {
      this.db
        .prepare(
          'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(id, name, description, input?.isTemplate ? 1 : 0, at, at);
    });
    return this.listPositions().find((item) => item.id === id) as PositionConfig;
  }

  updatePosition(input: UpdatePositionInput): PositionConfig {
    this.writeGuard();
    const id = requireText(input?.id, ORG_LIMITS.maxIdLength, 'id');
    const existing = this.listPositions().find((item) => item.id === id);
    if (!existing) throw new OrgConfigError('not-found', '岗位不存在');
    const name = requireText(input?.name, ORG_LIMITS.maxNameLength, 'name');
    const description = optionalText(input?.description, ORG_LIMITS.maxDescriptionLength, 'description') ?? '';
    const at = nowIso();
    this.tx(() => {
      this.db
        .prepare('UPDATE positions SET name = ?, description = ?, is_template = ?, updated_at = ? WHERE id = ?')
        .run(name, description, input?.isTemplate ? 1 : 0, at, id);
    });
    return this.listPositions().find((item) => item.id === id) as PositionConfig;
  }

  deletePosition(id: string): { ok: true; id: string } {
    this.writeGuard();
    const key = requireText(id, ORG_LIMITS.maxIdLength, 'id');
    const position = this.listPositions().find((item) => item.id === key);
    if (!position) throw new OrgConfigError('not-found', '岗位不存在');

    const referencing = this.listAgents().filter((agent) => agent.positionId === key);
    if (referencing.length > 0) {
      throw new OrgConfigError(
        'reference-in-use',
        `岗位「${position.name}」仍被 ${referencing.length} 个 Agent 引用，拒绝删除`,
        { referencingAgents: referencing.map((agent) => ({ id: agent.id, name: agent.name })) },
      );
    }

    this.tx(() => {
      this.db.prepare('DELETE FROM positions WHERE id = ?').run(key);
    });
    return { ok: true, id: key };
  }

  // ---------------------------------------------------------------- 技能

  createSkill(input: CreateSkillInput): SkillConfig {
    this.writeGuard();
    const name = requireText(input?.name, ORG_LIMITS.maxNameLength, 'name');
    const description = optionalText(input?.description, ORG_LIMITS.maxDescriptionLength, 'description') ?? '';
    const catalog = normalizeSkillCatalog(input?.catalog);
    const at = nowIso();
    const id = newId('skill');
    this.tx(() => {
      this.db
        .prepare(
          'INSERT INTO skills (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(id, name, description, input?.isTemplate ? 1 : 0, at, at);
      this.saveSkillCatalog(id, catalog, at);
    });
    return this.getSkill(id) as SkillConfig;
  }

  updateSkill(input: UpdateSkillInput): SkillConfig {
    this.writeGuard();
    const id = requireText(input?.id, ORG_LIMITS.maxIdLength, 'id');
    const existing = this.getSkill(id);
    if (!existing) throw new OrgConfigError('not-found', '技能不存在');
    const name = requireText(input?.name, ORG_LIMITS.maxNameLength, 'name');
    const description = optionalText(input?.description, ORG_LIMITS.maxDescriptionLength, 'description') ?? '';
    const catalog = normalizeSkillCatalog(input?.catalog);
    const at = nowIso();
    this.tx(() => {
      if (!catalog || name !== existing.name || description !== existing.description || Boolean(input?.isTemplate) !== existing.isTemplate) {
        this.db.prepare('UPDATE skills SET name = ?, description = ?, is_template = ?, updated_at = ? WHERE id = ?')
          .run(name, description, input?.isTemplate ? 1 : 0, at, id);
      }
      this.saveSkillCatalog(id, catalog, at);
    });
    return this.getSkill(id) as SkillConfig;
  }

  deleteSkill(id: string): { ok: true; id: string } {
    this.writeGuard();
    const key = requireText(id, ORG_LIMITS.maxIdLength, 'id');
    const skill = this.listSkills().find((item) => item.id === key);
    if (!skill) throw new OrgConfigError('not-found', '技能不存在');

    const referencing = this.listAgents().filter((agent) => agent.skillIds.includes(key));
    if (referencing.length > 0) {
      throw new OrgConfigError(
        'reference-in-use',
        `技能「${skill.name}」仍被 ${referencing.length} 个 Agent 引用，拒绝删除`,
        { referencingAgents: referencing.map((agent) => ({ id: agent.id, name: agent.name })) },
      );
    }

    this.tx(() => {
      this.db.prepare('DELETE FROM skills WHERE id = ?').run(key);
    });
    return { ok: true, id: key };
  }

  // ---------------------------------------------------------------- Agent

  async createAgent(input: CreateAgentInput, afterSave?: (agent: AgentConfig) => void,
    admitPlannedProject?: (projectName: string) => void): Promise<AgentConfig> {    this.writeGuard();
    const prepared = await this.prepareAgentInput(input, null, Boolean(admitPlannedProject));
    const id = newId('agent');
    const at = nowIso();
    this.tx(() => {
      // 新建的 id 不可能已在图里，但上级必须仍然存在（并发删除场景）；
      // 与 updateAgent 使用同一套事务内校验，避免行为不一致。
      this.assertManagerEdgeValid(id, prepared.managerId);
      if (prepared.projectName) admitPlannedProject?.(prepared.projectName);
      this.db
        .prepare(
          `INSERT INTO agents (id, name, description, project_name, position_id, manager_id,
                               role_label, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'enabled', ?, ?)`,
        )
        .run(
          id,
          prepared.name,
          prepared.description,
          prepared.projectName,
          prepared.positionId,
          prepared.managerId,
          prepared.roleLabel,
          at,
          at,
        );
      this.replaceSkills(id, prepared.skillIds);
      afterSave?.(this.getAgent(id));
    });
    return this.getAgent(id);
  }

  /**
   * 保存 Agent 的直属上级关系。
   *
   * 2026-10-26 R1 修正（P1 并发成环）：
   * 原实现先在 `prepareAgentInput()`（async，含 await 项目白名单）里做环检查，
   * 之后才进入事务写库。两个并发的 `updateAgent(X→Y)` / `updateAgent(Y→X)` 会
   * **都在各自 await 之前读到同一份旧图**、都判定无环，再依次提交，最终形成环。
   *
   * 现在把「关系校验 + 写入」放进同一个同步事务：
   * - 事务内重新读取当前全部 Agent 关系（`BEGIN IMMEDIATE` 之后的真实状态）；
   * - 在事务内重做自环与成环判定；
   * - 判定通过才写库，失败整体回滚。
   *
   * Node 的 SQLite 调用是同步的，事务块内不会与另一个 async 调用交错，
   * 因此第二个提交必然看到第一个的结果 —— 这正是"对当前关系重新校验"。
   */
  async updateAgent(input: UpdateAgentInput, afterSave?: (agent: AgentConfig) => void, beforeSave?: (agent: AgentConfig) => void): Promise<AgentConfig> {
    this.writeGuard();
    const id = requireText(input?.id, ORG_LIMITS.maxIdLength, 'id');
    this.getAgent(id);
    // 先做一次（含项目白名单 await 的）字段准备与早期校验，给出清晰的错误信息
    const prepared = await this.prepareAgentInput(input, id);
    const at = nowIso();

    this.tx(() => {
      if (beforeSave) beforeSave(this.getAgent(id));
      // 关键：事务内基于**当前**关系重新校验，而不是复用事务外的判断
      this.assertManagerEdgeValid(id, prepared.managerId);

      this.db
        .prepare(
          `UPDATE agents SET name = ?, description = ?, project_name = ?, position_id = ?,
                             manager_id = ?, role_label = ?, updated_at = ?
             WHERE id = ?`,
        )
        .run(
          prepared.name,
          prepared.description,
          prepared.projectName,
          prepared.positionId,
          prepared.managerId,
          prepared.roleLabel,
          at,
          id,
        );
      this.replaceSkills(id, prepared.skillIds);
      afterSave?.(this.getAgent(id));
    });
    return this.getAgent(id);
  }

  /**
   * 事务内的权威关系校验：读取当前数据库里的关系图，重做自环与成环判定。
   * 任何一项不通过都抛错，事务回滚，既有配置不变。
   */
  private assertManagerEdgeValid(selfId: string, managerId: string | null): void {
    if (!managerId) return;

    const rows = this.db.prepare('SELECT id, manager_id FROM agents').all() as Row[];
    const managerOf = new Map<string, string | null>();
    for (const row of rows) {
      managerOf.set(String(row.id), row.manager_id === null ? null : String(row.manager_id));
    }

    if (!managerOf.has(managerId)) {
      throw new OrgConfigError('invalid-input', `未知的直属上级：${managerId}`);
    }
    if (managerId === selfId) {
      throw new OrgConfigError('invalid-input', 'Agent 不能以自己的直属上级为自己', {
        reason: 'self-cycle',
      });
    }

    // 从候选上级开始沿当前关系向上走；若走回自己（或撞到已访问节点）即成环
    let cursor: string | null | undefined = managerId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === selfId) {
        throw new OrgConfigError('invalid-input', '该上级关系会形成组织环，拒绝保存', {
          reason: 'cycle',
        });
      }
      if (seen.has(cursor)) {
        throw new OrgConfigError('invalid-input', '该上级关系会形成组织环，拒绝保存', {
          reason: 'cycle',
        });
      }
      seen.add(cursor);
      cursor = managerOf.get(cursor) ?? null;
    }
  }

  /**
   * 启用/停用。
   * 停用前检查是否被他人引用为直属上级：被引用则保守拒绝并列出引用方。
   */
  setAgentStatus(id: string, status: AgentStatus): AgentConfig {
    this.writeGuard();
    const key = requireText(id, ORG_LIMITS.maxIdLength, 'id');
    const agent = this.getAgent(key);
    if (status !== 'enabled' && status !== 'disabled') {
      throw new OrgConfigError('invalid-input', '未知的 Agent 状态');
    }

    if (status === 'disabled') {
      const subordinates = this.listAgents().filter((item) => item.managerId === key);
      if (subordinates.length > 0) {
        throw new OrgConfigError(
          'reference-in-use',
          `Agent「${agent.name}」仍是 ${subordinates.length} 个 Agent 的直属上级，拒绝停用`,
          {
            referencingAgents: subordinates.map((item) => ({ id: item.id, name: item.name })),
          },
        );
      }
    }

    this.tx(() => {
      this.db.prepare('UPDATE agents SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), key);
    });
    return this.getAgent(key);
  }

  deleteAgent(id: string): { ok: true; id: string } {
    this.writeGuard();
    const key = requireText(id, ORG_LIMITS.maxIdLength, 'id');
    const agent = this.getAgent(key);

    const subordinates = this.listAgents().filter((item) => item.managerId === key);
    if (subordinates.length > 0) {
      throw new OrgConfigError(
        'reference-in-use',
        `Agent「${agent.name}」仍是 ${subordinates.length} 个 Agent 的直属上级，拒绝删除`,
        { referencingAgents: subordinates.map((item) => ({ id: item.id, name: item.name })) },
      );
    }

    this.tx(() => {
      this.db.prepare('DELETE FROM agents WHERE id = ?').run(key);
    });
    return { ok: true, id: key };
  }

  // ---------------------------------------------------------------- 内部

  private replaceSkills(agentId: string, skillIds: string[]): void {
    const existing = new Set((this.db.prepare('SELECT skill_id FROM agent_skills WHERE agent_id=?').all(agentId) as Row[])
      .map((row) => String(row.skill_id)));
    const disabled = this.db.prepare("SELECT 1 FROM skill_catalog_details WHERE skill_id=? AND status='disabled'");
    for (const skillId of skillIds) {
      if (!existing.has(skillId) && disabled.get(skillId)) {
        throw new OrgConfigError('invalid-input', `技能已停用，无法新增引用：${skillId}`);
      }
    }
    this.db.prepare('DELETE FROM agent_skills WHERE agent_id = ?').run(agentId);
    const insert = this.db.prepare(
      'INSERT INTO agent_skills (agent_id, skill_id, seq) VALUES (?, ?, ?)',
    );
    skillIds.forEach((skillId, index) => insert.run(agentId, skillId, index));
  }

  /** 统一校验 Agent 输入：字段、引用存在性、项目有效性、自环与环 */
  private async prepareAgentInput(
    input: CreateAgentInput,
    selfId: string | null,
    plannedProject = false,
  ): Promise<{
    name: string;
    description: string;
    projectName: string | null;
    positionId: string | null;
    managerId: string | null;
    roleLabel: string | null;
    skillIds: string[];
  }> {
    const name = requireText(input?.name, ORG_LIMITS.maxNameLength, 'name');
    const description =
      optionalText(input?.description, ORG_LIMITS.maxDescriptionLength, 'description') ?? '';
    const roleLabel = optionalText(input?.roleLabel, ORG_LIMITS.maxRoleLabelLength, 'roleLabel');

    // 项目归属：必须是已纳管项目
    const projectName = optionalText(input?.projectName, ORG_LIMITS.maxProjectNameLength, 'projectName');
    if (projectName && !plannedProject) {
      const known = await this.options.knownProjects();
      if (!known.includes(projectName)) {
        throw new OrgConfigError('invalid-input', `未知或无效的项目：${projectName}`, {
          knownProjects: known,
        });
      }
    }

    // 岗位引用
    const positionId = optionalText(input?.positionId, ORG_LIMITS.maxIdLength, 'positionId');
    if (positionId && !this.listPositions().some((item) => item.id === positionId)) {
      throw new OrgConfigError('invalid-input', `未知岗位：${positionId}`);
    }

    // 技能引用
    const rawSkills = input?.skillIds ?? [];
    if (!Array.isArray(rawSkills)) {
      throw new OrgConfigError('invalid-input', 'skillIds 必须是数组');
    }
    if (rawSkills.length > ORG_LIMITS.maxSkillRefs) {
      throw new OrgConfigError('invalid-input', `技能数量超过上限 ${ORG_LIMITS.maxSkillRefs}`);
    }
    const skillIds: string[] = [];
    const knownSkills = new Set(this.listSkills().map((item) => item.id));
    for (const value of rawSkills) {
      const skillId = requireText(value, ORG_LIMITS.maxIdLength, 'skillId');
      if (!knownSkills.has(skillId)) {
        throw new OrgConfigError('invalid-input', `未知技能：${skillId}`);
      }
      if (!skillIds.includes(skillId)) skillIds.push(skillId);
    }

    // 直属上级：单一上级，拒绝自环，拒绝未知，拒绝形成环
    const managerId = optionalText(input?.managerId, ORG_LIMITS.maxIdLength, 'managerId');
    if (managerId) {
      if (selfId && managerId === selfId) {
        throw new OrgConfigError('invalid-input', 'Agent 不能以自己的直属上级为自己', {
          reason: 'self-cycle',
        });
      }
      const agents = this.listAgents();
      if (!agents.some((item) => item.id === managerId)) {
        throw new OrgConfigError('invalid-input', `未知的直属上级：${managerId}`);
      }
      if (selfId && this.wouldCreateCycle(agents, selfId, managerId)) {
        throw new OrgConfigError('invalid-input', '该上级关系会形成组织环，拒绝保存', {
          reason: 'cycle',
        });
      }
    }

    return { name, description, projectName, positionId, managerId, roleLabel, skillIds };
  }

  /** 若把 selfId 的上级设为 managerId，是否会在图中形成环 */
  private wouldCreateCycle(agents: AgentConfig[], selfId: string, managerId: string): boolean {
    const managerOf = new Map<string, string | null>();
    for (const agent of agents) managerOf.set(agent.id, agent.managerId);

    let cursor: string | null | undefined = managerId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === selfId) return true;
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = managerOf.get(cursor) ?? null;
    }
    return false;
  }
}

function detectCycle(agents: AgentConfig[]): boolean {
  const managerOf = new Map<string, string | null>();
  for (const agent of agents) managerOf.set(agent.id, agent.managerId);
  for (const agent of agents) {
    const seen = new Set<string>();
    let cursor: string | null | undefined = agent.managerId;
    while (cursor) {
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = managerOf.get(cursor) ?? null;
    }
  }
  return false;
}

function mapPosition(row: Row): PositionConfig {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description),
    isTemplate: Number(row.is_template) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapSkill(row: Row): SkillConfig {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description),
    isTemplate: Number(row.is_template) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapCatalogSkill(row: Row): CatalogSkill {
  return {
    ...mapSkill(row), ...(typeof row.catalog_json === 'string' ? {
      catalog: { ...JSON.parse(row.catalog_json), status: row.catalog_status, updatedAt: row.catalog_updated_at },
    } : {}),
  };
}

function mapAgent(row: Row, skillIds: string[]): AgentConfig {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description),
    projectName: row.project_name === null ? null : String(row.project_name),
    positionId: row.position_id === null ? null : String(row.position_id),
    skillIds,
    managerId: row.manager_id === null ? null : String(row.manager_id),
    roleLabel: row.role_label === null ? null : String(row.role_label),
    status: (String(row.status) === 'disabled' ? 'disabled' : 'enabled') as AgentStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * 示例模板播种（向前兼容版）。
 *
 * 演进过程：
 * - 初版：表空就插入，应用每次启动都调用 → 用户删光后重启又回来（B1-R1 已修）。
 * - R1：加一次性标记 `org_sample_templates_seeded`，标记与模板同事务。
 *   **遗留缺口**：旧版 B1 的 v2 库没有这个标记，用户当时已删空模板；
 *   R1 首次启动把「无标记」当成首次初始化，又补播 3/3，撤销了用户的删除。
 * - 现在（B1-R2）：只有 `freshDatabase === true`（本次 open 真的新建了库）才插入模板。
 *   对既有库一律**只补标记、不插模板**，把「无标记」按用户的现状记录下来。
 *
 * 参数约定：
 * - `freshDatabase`：由 `TaskStore.isFreshDatabase` 传入，只有新建库为 true。
 *   默认 false —— 宁可少播，也不能撤销既有删除。
 *
 * 原子性：标记与模板仍在同一事务；失败整体回滚，不会只写一部分。
 */
export function seedSampleTemplates(
  db: DatabaseSync,
  options: { freshDatabase?: boolean } = {},
): { positions: number; skills: number } {
  const MARKER = 'org_sample_templates_seeded';
  const freshDatabase = options.freshDatabase === true;

  const marker = db.prepare('SELECT value FROM meta WHERE key = ?').get(MARKER) as Row | undefined;
  if (marker) return { positions: 0, skills: 0 };

  const at = nowIso();
  let positions = 0;
  let skills = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    // 并发/重入保护：事务内再确认一次标记确实不存在
    const again = db.prepare('SELECT value FROM meta WHERE key = ?').get(MARKER) as Row | undefined;
    if (again) {
      db.exec('COMMIT');
      return { positions: 0, skills: 0 };
    }

    if (freshDatabase) {
      // 仅全新库：按空表补示例模板（已有用户内容时不覆盖）
      const positionCount = Number(
        (db.prepare('SELECT COUNT(*) AS c FROM positions').get() as Row).c,
      );
      if (positionCount === 0) {
        const insert = db.prepare(
          'INSERT INTO positions (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
        );
        for (const sample of SAMPLE_POSITIONS.slice(0, ORG_LIMITS.maxTemplateSeed)) {
          insert.run(newId('pos'), sample.name, sample.description, at, at);
          positions += 1;
        }
      }

      const skillCount = Number((db.prepare('SELECT COUNT(*) AS c FROM skills').get() as Row).c);
      if (skillCount === 0) {
        const insert = db.prepare(
          'INSERT INTO skills (id, name, description, is_template, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
        );
        for (const sample of SAMPLE_SKILLS.slice(0, ORG_LIMITS.maxTemplateSeed)) {
          insert.run(newId('skill'), sample.name, sample.description, at, at);
          skills += 1;
        }
      }
    }

    // 既有库：只记标记，表示「已处理过」，从而不再补播。
    // 标记与模板同事务：中途失败不会留下「播了模板但没标记」的半状态。
    db.prepare("INSERT INTO meta (key, value) VALUES (?, '1')").run(MARKER);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败不掩盖原始错误 */
    }
    throw new OrgConfigError('write-failed', `示例模板播种失败（已回滚）：${(error as Error).message}`);
  }

  return { positions, skills };
}
