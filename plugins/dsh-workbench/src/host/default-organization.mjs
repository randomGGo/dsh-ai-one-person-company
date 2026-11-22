import { DEFAULT_AGENTS, DEFAULT_CARDS } from '../shared/default-organization.mjs';

const SEED_ID = 'default-organization';
const SEED_VERSION = 1;

function matchesAgent(row, agent, skills) {
  return row.id === agent.id && row.name === agent.name && row.description === agent.description
    && row.project_name === agent.projectName && row.position_id === agent.positionId
    && row.manager_id === agent.managerId && row.role_label === agent.roleLabel
    && row.status === agent.status && skills === agent.skillIds.length;
}

export function ensureDefaultOrganization(store) {
  return store.transaction(() => {
    store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_default_seeds (
      seed_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT`);
    const marker = store.db.prepare('SELECT version FROM workbench_default_seeds WHERE seed_id=?').get(SEED_ID);
    if (marker?.version === SEED_VERSION) return false;
    if (marker) throw new Error('unsupported-default-organization-seed-version');

    const at = new Date().toISOString();
    const agentReady = new Map();
    for (const agent of DEFAULT_AGENTS) {
      if (agent.managerId && !agentReady.get(agent.managerId)) {
        agentReady.set(agent.id, false);
        continue;
      }
      const existing = store.db.prepare('SELECT * FROM agents WHERE id=?').get(agent.id);
      if (existing) {
        const skills = Number(store.db.prepare('SELECT COUNT(*) AS count FROM agent_skills WHERE agent_id=?').get(agent.id).count);
        agentReady.set(agent.id, matchesAgent(existing, agent, skills));
        continue;
      }
      store.db.prepare(`INSERT OR IGNORE INTO agents
        (id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(agent.id, agent.name, agent.description, agent.projectName, agent.positionId, agent.managerId, agent.roleLabel, agent.status, at, at);
      const created = store.db.prepare('SELECT * FROM agents WHERE id=?').get(agent.id);
      const skills = Number(store.db.prepare('SELECT COUNT(*) AS count FROM agent_skills WHERE agent_id=?').get(agent.id).count);
      agentReady.set(agent.id, !!created && matchesAgent(created, agent, skills));
    }

    for (const card of DEFAULT_CARDS) {
      if (!agentReady.get(card.responsibleAgentId)) continue;
      store.db.prepare(`INSERT OR IGNORE INTO workbench_cards
        (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`)
        .run(card.id, card.title, card.projectName, card.responsibleAgentId, card.description, at, at);
    }
    store.db.prepare('INSERT INTO workbench_default_seeds (seed_id,version,applied_at) VALUES (?,?,?)')
      .run(SEED_ID, SEED_VERSION, at);
    return true;
  });
}
