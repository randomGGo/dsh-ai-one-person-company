import { randomUUID } from 'node:crypto';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_PROJECT_MANAGER_AGENT_ID } from './default-organization.mjs';
import { ROLE_SET, softwareProjectFromGoal, softwareRoleKeysForGoal, teamProposalForTemplate, teamRoleMarkersFromInstructions, videoWorkflowForGoal } from './team-workflows.mjs';

export function proposeProjectTeam(store, goal, targetId = null) {
  const video = videoWorkflowForGoal(goal);
  const software = softwareProjectFromGoal(goal);
  if (!video && !software) return null;
  const roles = video?.roles ?? softwareRoleKeysForGoal(goal);
  const missingRoles = roles.map((role) => ROLE_SET[role].roleLabel);
  const inferredProject = video?.projectName ?? software.projectName;
  return store.transaction(() => {
    const target = targetId ? store.db.prepare('SELECT id,card_id FROM workbench_unassigned_targets WHERE id=?').get(targetId) : null;
    let card = target?.card_id
      ? store.db.prepare('SELECT id,title,project_name,responsible_agent_id FROM workbench_cards WHERE id=? AND deleted_at IS NULL').get(target.card_id)
      : null;
    let projectName = card?.project_name || inferredProject;
    const blocked = (pendingQuestion) => {
      if (target) store.db.prepare('UPDATE workbench_unassigned_targets SET attribution_question=? WHERE id=?').run(pendingQuestion, target.id);
      return { projectName, agents: [], missingRoles, pendingQuestion };
    };
    if (target?.card_id && !card) return blocked('已关联的项目卡片不可用，团队配置待确认。');
    if (!card) {
      const matches = store.db.prepare('SELECT id,title,project_name,responsible_agent_id FROM workbench_cards WHERE deleted_at IS NULL AND (project_name=? OR title=?) ORDER BY id')
        .all(projectName, projectName);
      if (matches.length > 1) return blocked(`项目“${projectName}”对应多张卡片，请先明确关联。`);
      card = matches[0] ?? null;
      projectName = card?.project_name || projectName;
    }
    if (card && (card.responsible_agent_id === DEFAULT_ARCHIVE_AGENT_ID || card.title === '协作档案')) {
      return blocked('目标关联的是档案卡片，请核对项目归属。');
    }
    const manager = store.db.prepare(`SELECT id FROM agents WHERE status='enabled' AND project_name IS NULL
      AND (id=? OR role_label='项目管理') ORDER BY (id=?) DESC, id LIMIT 1`)
      .get(DEFAULT_PROJECT_MANAGER_AGENT_ID, DEFAULT_PROJECT_MANAGER_AGENT_ID);
    if (!card && !manager) return blocked('没有可用的项目管理 Agent，项目卡片待确认。');

    if (!card) {
      const id = randomUUID();
      const at = new Date().toISOString();
      const description = video ? `视频项目“${projectName}”的交付目标。` : '由明确的软件开发目标建立的项目卡片。';
      store.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(id, projectName, projectName, manager.id, description, at, at);
      card = { id };
    } else if (!card.project_name) {
      store.db.prepare('UPDATE workbench_cards SET project_name=? WHERE id=? AND project_name IS NULL').run(projectName, card.id);
    }
    if (target && !target.card_id) {
      store.db.prepare('UPDATE workbench_unassigned_targets SET card_id=?,attribution_question=NULL,revision=revision+1 WHERE id=? AND card_id IS NULL')
        .run(card.id, target.id);
    }

    const roster = store.db.prepare('SELECT id,name,role_label AS roleLabel,status FROM agents WHERE project_name=? ORDER BY id').all(projectName)
      .map(agent => ({ ...agent, projectName, teamRoleMarkers: agent.roleLabel ? []
        : teamRoleMarkersFromInstructions(store.agentProfile(store.org.getAgent(agent.id)).instructions) }));
    const proposal = teamProposalForTemplate(video?.id ?? 'software-build', projectName, goal, roster);
    const agents = proposal.roles.filter(role => role.existing?.status === 'enabled')
      .map(role => ({ id: role.existing.id, name: role.existing.name, roleLabel: role.roleLabel }));
    return { projectName, agents, cardId: card.id, workflow: proposal.workflow,
      missingRoles: proposal.roles.filter(role => role.existing?.status !== 'enabled').map(role => role.roleLabel) };
  });
}
