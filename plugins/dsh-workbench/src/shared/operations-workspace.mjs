export const PROJECT_CAPABILITIES = Object.freeze({
  github: 'GitHub',
  douyin: '抖音',
  video: '视频剪辑',
  office: '日常办公',
  code: '代码编写',
});

export const PROJECT_PRESETS = Object.freeze({
  general: { label: '普通项目', capability: null },
  github: { label: 'GitHub 项目', capability: 'github' },
  video: { label: '视频剪辑项目', capability: 'video' },
});

export const CAPABILITY_VERSIONS = {
  github: { 1: '发行与附件', 2: '发行、星标、反馈和流量' },
  douyin: { 1: '最近三条作品' }, video: { 1: '视频剪辑团队' },
  office: { 1: '办公交付' }, code: { 1: '代码交付' },
};
export const latestCapabilityVersion = capability => Number(Object.keys(CAPABILITY_VERSIONS[capability]).at(-1));

export const OWNER_ATTENTION_ACTIONS = ['ignore', 'show', 'collapse'];

export function sortOwnerAttention(items, dismissed = new Set()) {
  return items.filter(item => item.severity === 'red' && !dismissed.has(item.id))
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
}
