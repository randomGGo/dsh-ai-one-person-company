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

export const GITHUB_PUBLIC_MESSAGES = Object.freeze({
  'github-project-network-unavailable': '暂时无法连接 GitHub。请检查网络，稍后从原项目重连。',
  'github-project-rate-limited': 'GitHub 暂时限制公开读取。最近一次成功的数据仍可查看。',
  'github-project-source-not-found': '请核对仓库地址与访问权限。',
  'github-project-source-access-denied': 'GitHub 拒绝了公开读取。请核对仓库可见性与访问权限。',
  'github-project-source-moved': '仓库地址已改动。请核对新的仓库地址，原地址的观察记录仍可查看。',
  'github-project-http-error': 'GitHub 暂时无法返回公开数据。请稍后重连。',
  'github-project-invalid-response': 'GitHub 返回的公开数据不完整。最近一次成功的数据仍可查看。',
  'github-project-binding-changed': '读取期间绑定、启用状态或权限已变化。请核对后重试。',
});

export const GITHUB_TRAFFIC_MESSAGES = Object.freeze({
  'github-project-traffic-credential-required': '请先在本机登录 GitHub CLI，再刷新流量。',
  'github-project-traffic-permission-required': '请先明确启用流量读取权限。',
  'github-project-traffic-access-denied': '请核对 GitHub CLI 登录账号是否有此仓库的流量读取权限，再刷新。',
  'github-project-traffic-rate-limited': 'GitHub 暂时限制流量读取。最近一次成功的数据仍可查看。',
  'github-project-traffic-unavailable': '暂时无法读取流量。最近一次成功的数据仍可查看。',
  'github-project-traffic-invalid-response': 'GitHub 返回的流量数据不完整。最近一次成功的数据仍可查看。',
});

export const OWNER_ATTENTION_ACTIONS = ['ignore', 'show', 'collapse'];

export function sortOwnerAttention(items, dismissed = new Set()) {
  return items.filter(item => item.severity === 'red' && !dismissed.has(item.id))
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
}
