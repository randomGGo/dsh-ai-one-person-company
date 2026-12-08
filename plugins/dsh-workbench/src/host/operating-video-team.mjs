import { createHash } from 'node:crypto';
import { teamAgentMatchesRole, teamProposalForTemplate } from '../shared/team-workflows.mjs';

export function createOperatingVideoTeam(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_operating_team (
    card_id TEXT NOT NULL REFERENCES workbench_cards(id),
    role TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(card_id,role),
    UNIQUE(card_id,agent_id)
  ) STRICT`);
  const inFlight = new Map();

  function list(cardId) {
    return store.db.prepare(`SELECT t.role,t.agent_id AS id,t.version,a.name,a.status
      FROM workbench_operating_team t JOIN agents a ON a.id=t.agent_id
      WHERE t.card_id=? ORDER BY CASE t.role WHEN 'director' THEN 0 ELSE 1 END,t.role`).all(cardId);
  }

  async function fill(cardId) {
    if (inFlight.has(cardId)) return inFlight.get(cardId);
    const operation = (async () => {
      const card = store.getCard(cardId);
      if (!card?.projectName || card.archivedAt) throw new Error('operations-project-unavailable');
      const projectName = card.projectName;
      const goal = '用已确认的口播素材剪成片，交付可播放 MP4。';
      const director = teamProposalForTemplate('video-script-storyboard', projectName, goal).roles.find(role => role.key === 'director');
      const { roles } = teamProposalForTemplate('video-existing-footage-edit', projectName, goal);
      const add = (role, agentId) => store.db.prepare(`INSERT OR IGNORE INTO workbench_operating_team
        VALUES(?,?,?,1,?)`).run(cardId, role, agentId, new Date().toISOString());
      for (const role of [director, ...roles]) {
        if (list(cardId).some(member => member.role === role.key)) continue;
        const multipleIdentities = store.db.prepare(`SELECT 1 FROM workbench_operating_projects p JOIN workbench_cards c ON c.id=p.card_id
          WHERE c.project_name=? AND p.card_id<>? AND c.deleted_at IS NULL LIMIT 1`).get(projectName, cardId);
        const reusable = !multipleIdentities && store.listTeamProposalAgents().find(agent => agent.status === 'enabled'
          && agent.projectName === projectName && teamAgentMatchesRole(agent, role.key)
          && !store.db.prepare('SELECT 1 FROM workbench_operating_team WHERE agent_id=? AND card_id<>?').get(agent.id, cardId));
        if (reusable) {
          add(role.key, reusable.id);
          continue;
        }
        const requestId = 'video-' + createHash('sha256').update(JSON.stringify([cardId, role.key])).digest('hex');
        await store.createAgent({ requestId, name: role.name, description: role.description, projectName,
          instructions: role.instruction, deliverables: role.guide.deliverable }, { plannedProject: {
          binding: { projectCardId: cardId, role: role.key, version: 1 }, roleLabel: role.roleLabel,
          admit: () => {
            const current = store.getCard(cardId);
            if (current?.projectName !== projectName || current.archivedAt) throw new Error('operations-project-changed');
          },
          onSaved: agent => add(role.key, agent.id),
        } });
      }
      return list(cardId);
    })();
    inFlight.set(cardId, operation);
    try { return await operation; } finally { inFlight.delete(cardId); }
  }

  return { list, fill };
}
