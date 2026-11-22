import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';

export const PREVIEW_HR_AGENT_ID = 'dsh-workbench-preview-hr-v1';
export const PREVIEW_TASK_WORKFLOW_AGENT_ID = 'dsh-workbench-preview-task-workflow-v1';

const ROLES = [
  {
    key: 'hr',
    id: PREVIEW_HR_AGENT_ID,
    name: '人力资源 Agent',
    roleLabel: '人力资源',
    description: '协调项目团队配置；不授予其他项目、档案、文件、模型或执行权限。',
  },
  {
    key: 'task-workflow',
    id: PREVIEW_TASK_WORKFLOW_AGENT_ID,
    name: '任务拆分与验收 Agent',
    roleLabel: '任务拆分与验收',
    description: '把用户明确的目标拆成有边界、可交付的子任务，说明输入、依赖与验收标准；汇总实际提交的子任务结果，对照标准记录已满足项、证据缺口与返工要求。不虚构执行结果，不代替用户批准，不自动调用模型、文件、档案、账号、部署或其他执行权限。',
  },
];

export function ensureCompanyRoles(store) {
  return store.transaction(() => {
    store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_preview_company_role_seeds (
      role_key TEXT PRIMARY KEY,
      agent_id TEXT,
      initialized_at TEXT NOT NULL
    ) STRICT`);
    const at = new Date().toISOString();
    const result = {};
    for (const role of ROLES) {
      const marker = store.db.prepare('SELECT agent_id FROM workbench_preview_company_role_seeds WHERE role_key=?').get(role.key);
      if (marker) {
        result[role.key] = marker.agent_id;
        continue;
      }
      const existing = store.db.prepare("SELECT id,status FROM agents WHERE role_label=? AND project_name IS NULL ORDER BY CASE status WHEN 'enabled' THEN 0 ELSE 1 END,id LIMIT 1").get(role.roleLabel);
      let agentId = existing?.status === 'enabled' ? existing.id : null;
      const stableId = store.db.prepare('SELECT id,status,role_label,project_name FROM agents WHERE id=?').get(role.id);
      if (!existing && !stableId) {
        store.db.prepare(`INSERT INTO agents
          (id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at)
          VALUES (?,?,?,NULL,NULL,?,?, 'enabled',?,?)`)
          .run(role.id, role.name, role.description, DEFAULT_CEO_AGENT_ID, role.roleLabel, at, at);
        agentId = role.id;
      } else if (!existing && stableId?.status === 'enabled' && stableId.role_label === role.roleLabel && stableId.project_name === null) {
        agentId = stableId.id;
      }
      store.db.prepare('INSERT INTO workbench_preview_company_role_seeds (role_key,agent_id,initialized_at) VALUES (?,?,?)')
        .run(role.key, agentId, at);
      result[role.key] = agentId;
    }
    return { hr: result.hr, taskWorkflow: result['task-workflow'] };
  });
}

export const ensurePreviewCompanyRoles = ensureCompanyRoles;
