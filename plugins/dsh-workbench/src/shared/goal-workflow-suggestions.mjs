import { softwareProjectFromGoal, softwareRoleKeysForGoal, softwareWorkflowForProject, teamAgentMatchesRole, teamRoleGuide, teamWorkflowForGoal, videoWorkflowForGoal } from './team-workflows.mjs';

export function suggestGoalWorkflow({ goal, projectName, agents = [] } = {}) {
  if (typeof goal !== 'string' || !goal.trim() || typeof projectName !== 'string' || !projectName.trim()) return null;
  const video = videoWorkflowForGoal(goal, projectName);
  const software = !video && (softwareProjectFromGoal(goal) || teamWorkflowForGoal(goal, projectName, agents));
  if (!video && !software) return null;

  const workflow = video ?? softwareWorkflowForProject(projectName);
  const roleKeys = video ? video.roles : softwareRoleKeysForGoal(goal);
  const agentIds = agents.filter((agent) => agent.status === 'enabled' && agent.projectName === projectName
    && roleKeys.some(roleKey => teamAgentMatchesRole(agent, roleKey))).map((agent) => agent.id);
  let steps;
  if (video?.id === 'video-script-storyboard') {
    steps = [
      { title: '确认脚本目标与输入', acceptance: workflow.input },
      { title: '编写脚本与逐镜分镜', acceptance: `${workflow.output} ${workflow.acceptance}` },
      { title: '独立复核并交接', acceptance: workflow.acceptance },
    ];
  } else if (video?.id === 'video-existing-footage-edit') {
    steps = [
      { title: '盘点用户列出的素材', acceptance: workflow.input },
      { title: '整理镜头顺序与修改点', acceptance: workflow.output },
      { title: '完成可播放成片并复核', acceptance: workflow.acceptance },
    ];
  } else {
    steps = [
      { title: '确认实现范围与验收要求', acceptance: workflow.input },
      { title: '完成软件实现并保留结果', acceptance: workflow.output },
      { title: '独立验证并整理返工项', acceptance: workflow.acceptance },
    ];
  }
  return { kind: video ? 'video' : 'software', steps, agentIds, roleGuides: roleKeys.map(teamRoleGuide) };
}
