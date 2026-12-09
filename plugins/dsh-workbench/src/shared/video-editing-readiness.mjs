import { teamAgentMatchesRole } from './team-workflows.mjs';

export const VIDEO_EDITING_ROLE_KEYS = ['director', 'footage', 'editor', 'contentReviewer'];

export const hasVideoTaskGoal = (goal) => typeof goal === 'string' && /(MP4|成片|剪辑|视频)/i.test(goal);

function enabledProjectMembers(agents, projectName, roleKey) {
  return agents.filter((agent) => agent.projectName === projectName
    && agent.status === 'enabled' && teamAgentMatchesRole(agent, roleKey));
}

export function assessVideoEditingReadiness({
  projectName,
  handoffId,
  agents = [],
  tool = null,
  authorization = null,
  sourcePaths = [],
  outputDirectory = null,
}) {
  const missingRoles = VIDEO_EDITING_ROLE_KEYS.filter((roleKey) =>
    enabledProjectMembers(agents, projectName, roleKey).length === 0);
  const toolReady = tool?.available === true
    && Array.isArray(tool.inputMimeTypes) && tool.inputMimeTypes.some((type) => /^video\//i.test(type))
    && Array.isArray(tool.outputMimeTypes) && tool.outputMimeTypes.includes('video/mp4');
  const taskMatches = Boolean(handoffId) && authorization?.handoffId === handoffId
    && authorization?.projectName === projectName;
  const authorizedSources = new Set(authorization?.readPaths ?? []);
  const missingSourcePermissions = sourcePaths.filter((path) => !authorizedSources.has(path));
  const outputAuthorized = Boolean(outputDirectory) && authorization?.writeDirectory === outputDirectory;
  const blockers = [
    ...(!sourcePaths.length ? [{ key: 'source-selection-required' }] : []),
    ...missingRoles.map((roleKey) => ({ key: 'missing-role', roleKey })),
    ...(!toolReady ? [{ key: 'video-tool-unavailable', toolId: tool?.id ?? null }] : []),
    ...(!taskMatches ? [{ key: 'task-permission-mismatch' }] : []),
    ...missingSourcePermissions.map((path) => ({ key: 'source-permission-missing', path })),
    ...(!outputAuthorized ? [{ key: 'output-permission-missing', path: outputDirectory }] : []),
  ];

  return {
    status: blockers.length === 0 ? 'provisioned' : 'blocked',
    missingRoles,
    toolReady,
    blockers,
  };
}

export function videoMp4DeliveryForHandoff({ handoffId, artifacts = [], playback = null }) {
  if (!handoffId) return { status: 'missing-task', artifact: null };
  const candidates = artifacts.filter((item) => item.handoffId === handoffId
    && typeof item.path === 'string' && /\.mp4$/i.test(item.path));
  const verified = candidates.filter((item) => item.status === 'verified');
  const artifact = verified.find((item) => item.path === playback?.artifactPath) ?? verified[0];
  if (!artifact) {
    return { status: candidates.length ? 'artifact-unverified' : 'missing-artifact', artifact: candidates[0] ?? null };
  }
  if (playback?.handoffId !== handoffId || playback?.artifactPath !== artifact.path
    || playback?.playable !== true || typeof playback.url !== 'string' || !playback.url) {
    return { status: 'playback-unavailable', artifact };
  }
  return { status: 'playable', artifact, playback };
}
