const rootPaths = { project: '04-项目档案', task: '02-任务档案' };
export const personalArchiveProjectDetails = {
  acceptance: { label: '需求与验收', file: '04-需求与验收.md' },
  deployment: { label: '技术与部署', file: '05-技术与部署.md' },
  verification: { label: '测试与发布', file: '06-测试与发布.md' },
};
export const personalArchiveTaskDetails = {
  acceptance: '完成标准', materials: '已有资料', constraints: '限制与要求', openQuestions: '待确认项',
};
const formatHeading = (label, text) => `## ${label}\n\n${text.trim() || '待确认。'}\n\n`;
const optionalHeading = (label, text) => text?.trim() ? formatHeading(label, text) : '';
const numberedFolder = (label, name, index) => {
  const number = String(index + 1).padStart(2, '0');
  const words = name.normalize('NFKC').match(/[\p{L}\p{N}]+/gu);
  const shortName = [...(words?.join('-') ?? '')].slice(0, 32).join('').replace(/-$/u, '');
  return `${label}-${number}${shortName ? `-${shortName}` : ''}`;
};
const escapeLabel = value => value.trim().replace(/[\\`*_{}\[\]()<>!|]/gu, '\\$&');
const link = (label, path) => `[${escapeLabel(label)}](${path})`;
const listLinks = (items, prefix) => items.map(item => `- ${link(item.name, `${prefix}${item.folder}/${item.entry}`)}\n`).join('');

export function addProjectArchiveFiles(files, { projects, tasks }) {
  const projectEntries = projects.map((project, index) => ({ ...project, folder: numberedFolder('项目', project.name, index), entry: '00-项目入口.md' }));
  const taskEntries = tasks.map((task, index) => ({ ...task, folder: numberedFolder('任务', task.name, index), entry: '00-任务入口.md' }));
  const taskIndex = '[任务索引](02-任务索引.md)';
  const projectIndex = '[项目索引](03-项目索引.md)';
  files['00-入口/00-开始这里.md'] = `# 个人协作档案\n\n## 开始工作\n\n- [AI 快速上下文](01-AI快速上下文.md)\n- ${projectIndex}\n- ${taskIndex}\n- [跨项目现状](../04-项目档案/00-跨项目现状.md)\n- [项目治理与审计规则](../03-通用规则/03-项目治理与审计规则.md)\n\n按本次任务的范围读取对应项目和任务的入口。用户当轮决定优先。\n`;
  files['00-入口/01-AI快速上下文.md'] = `# AI 快速上下文\n\n- [个人背景与协作偏好](../01-个人档案/00-个人档案入口.md)\n- ${projectIndex}\n- ${taskIndex}\n- [通用规则入口](../03-通用规则/00-通用规则入口.md)\n\n先核对本次目标、适用规则和当前状态，再继续工作。\n`;
  files['00-入口/02-任务索引.md'] = `# 任务索引\n\n${taskEntries.map(task => {
    const project = projectEntries[(task.projectIndex ?? 0) - 1];
    const projectLink = project ? link(project.name, `../${rootPaths.project}/${project.folder}/${project.entry}`) : '独立或归属待确认';
    return `- ${link(task.name, `../${rootPaths.task}/${task.folder}/${task.entry}`)} · ${projectLink}\n`;
  }).join('') || '当前没有已确认的任务。\n'}`;
  files['00-入口/03-项目索引.md'] = `# 项目索引\n\n${listLinks(projectEntries, `../${rootPaths.project}/`) || '当前没有已确认的项目。\n'}\n[查看跨项目现状](../04-项目档案/00-跨项目现状.md)\n`;
  files['04-项目档案/00-跨项目现状.md'] = `# 跨项目现状\n\n${projectEntries.map(project => `- ${link(project.name, `${project.folder}/${project.entry}`)} · [现状与下一步](${project.folder}/02-项目当前状态.md)\n`).join('') || '当前没有已确认的项目。\n'}\n各项目以自己的当前状态为准。工作顺序随用户本轮决定。\n`;
  files['03-通用规则/03-项目治理与审计规则.md'] = governanceRules;

  for (const [index, project] of projectEntries.entries()) {
    const folder = `${rootPaths.project}/${project.folder}`;
    const taskLinks = listLinks(taskEntries.filter(task => task.projectIndex === index + 1), `../../${rootPaths.task}/`);
    const evidence = project.evidence?.trim();
    const evidencePath = '07-执行记录/01-建档前执行记录.md';
    const detailLinks = [];
    for (const [key, { label, file }] of Object.entries(personalArchiveProjectDetails)) {
      const content = project[key]?.trim();
      if (!content) continue;
      files[`${folder}/${file}`] = `# ${label}\n\n${content}\n`;
      detailLinks.push(`- ${link(label, file)}\n`);
    }
    files[`${folder}/${project.entry}`] = `# ${escapeLabel(project.name)}\n\n- [项目目标与范围](01-项目目标与范围.md)\n- [项目当前状态](02-项目当前状态.md)\n- [项目决定记录](03-项目决定记录.md)\n${detailLinks.join('')}${evidence ? `- [项目执行记录](${evidencePath})\n` : ''}${taskLinks ? `\n## 关联任务\n\n${taskLinks}` : ''}`;
    files[`${folder}/01-项目目标与范围.md`] = `# 项目目标与范围\n\n${project.scope.trim() || '待确认。'}\n`;
    files[`${folder}/02-项目当前状态.md`] = `# 项目当前状态\n\n${formatHeading('已知进展或阻塞', project.status)}${formatHeading('下一步', project.nextStep)}`;
    files[`${folder}/03-项目决定记录.md`] = `# 项目决定记录\n\n${project.decisions?.trim() || '当前未登记已确认决定。后续记录用户确认的决定、适用范围和来源。'}\n`;
    if (evidence) files[`${folder}/${evidencePath}`] = `# 建档前执行记录\n\n${evidence}\n`;
  }

  for (const task of taskEntries) {
    const folder = `${rootPaths.task}/${task.folder}`;
    const project = projectEntries[(task.projectIndex ?? 0) - 1];
    const projectLine = project ? `所属项目：${link(project.name, `../../${rootPaths.project}/${project.folder}/${project.entry}`)}` : '所属项目：独立或待确认。';
    files[`${folder}/${task.entry}`] = `# ${escapeLabel(task.name)}\n\n${projectLine}\n\n- [任务背景与目标](01-任务背景与目标.md)\n- [任务当前状态](02-当前状态.md)\n- [已确认决定](03-已确认决定.md)\n- [执行记录](04-执行记录.md)\n`;
    const { openQuestions, ...goalFields } = personalArchiveTaskDetails;
    const goalDetails = Object.entries(goalFields).map(([key, label]) => optionalHeading(label, task[key])).join('');
    files[`${folder}/01-任务背景与目标.md`] = `# 任务背景与目标\n\n${task.goal.trim() || '待确认。'}\n${goalDetails ? `\n${goalDetails}` : ''}`;
    files[`${folder}/02-当前状态.md`] = `# 当前状态\n\n${formatHeading('已知进展或阻塞', task.status)}${formatHeading('下一步', task.nextStep)}${optionalHeading(openQuestions, task.openQuestions)}`;
    files[`${folder}/03-已确认决定.md`] = `# 已确认决定\n\n${task.decisions?.trim() || '当前未登记已确认决定。后续按任务范围记录明确决定及来源。'}\n`;
    files[`${folder}/04-执行记录.md`] = `# 执行记录\n\n${task.evidence?.trim() || '档案已建立，尚无可核实的执行记录。'}\n`;
  }
  return files;
}

const governanceRules = `# 项目治理与审计规则

## 信息写在哪里

- [项目索引](../00-入口/03-项目索引.md)负责导航。[跨项目现状](../04-项目档案/00-跨项目现状.md)指向各项目的当前状态，工作顺序随本轮用户决定。
- 项目目标、现况和决定各写在对应的项目文件。任务的目标、进展和证据留在任务档案，项目入口通过链接查看。只有明确归属的任务才纳入项目。
- 同一事实有一个正文位置。核对其他视图时使用摘要和相对链接。尚无依据的内容标待确认，确认的决定记录其适用范围和来源。

## 定向复查

1. 档案卫生。检查过期现况、断链、冲突副本、长期未清的占位和误存的敏感资料。
2. 项目健康。核对目标、需求、实际状态、下一步和执行证据，标出停滞或待确认的决定。
3. 实现与流程。经用户明确授权后，限定在项目范围核对数据流、权限、错误恢复、回归和交付证据。

## 全库体检与处理结果

按档案卫生、接续效率、规则质量、证据和归档四层检查。每项问题记录涉及文件、影响、修复范围和核对结果。先处理确认过的条目，更新权威文件后回读索引，保留用户自定义内容和既有证据。变动数字写明日期和来源。

## 备份与迁移

迁移前先核对原件和目标位置，保留可恢复副本。覆盖、外发及其他高影响操作由用户明确确认。迁移后检查入口、相对链接和可读性，再由用户决定是否启用新位置。日常操作遵循[执行与交付规则](01-AI执行与交付规则.md)和[档案维护规则](02-档案维护规则.md)。
`;
