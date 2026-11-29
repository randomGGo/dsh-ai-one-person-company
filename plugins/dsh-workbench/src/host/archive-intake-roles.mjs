const PROJECT_SECTIONS = Object.freeze([
  { role: 'requirements', names: ['04-需求与调研', '04-需求与优化'], label: '需求与调研' },
  { role: 'technology', names: ['06-技术与部署'], label: '技术与部署' },
  { role: 'acceptance', names: ['07-测试与发布'], label: '测试与发布' },
  { role: 'history', names: ['08-执行记录'], label: '执行记录' },
]);

function normalizePath(value) {
  return typeof value === 'string' ? value.replaceAll('\\', '/').replace(/\/+$/u, '') : '';
}

function childAt(entries, base, name, type) {
  const relativePath = `${base}/${name}`;
  return entries.filter((entry) => entry && entry.relativePath === relativePath && entry.name === name
    && entry.type === type && entry.restricted !== true);
}

function addResolvedRole(sources, issues, role, candidates, fallbackPath, label) {
  if (candidates.length > 1) {
    for (const candidate of candidates) {
      issues.push({ path: candidate.relativePath, message: `“${label}”存在多个候选文件，请先确认应使用哪一份。`, code: 'duplicate-role' });
    }
    return;
  }
  if (candidates.length === 0) {
    issues.push({ path: fallbackPath, message: `未找到“${label}”文件。`, code: 'missing-role' });
    return;
  }
  sources.push({ role, relativePath: candidates[0].relativePath, label });
}

export async function resolveProjectArchiveRoles(basePath, rootEntries, listDirectory) {
  const base = normalizePath(basePath);
  if (!base || !Array.isArray(rootEntries) || typeof listDirectory !== 'function') {
    throw new Error('archive-intake-roles-input-invalid');
  }

  const entries = rootEntries.filter((entry) => entry && typeof entry === 'object');
  const sources = [];
  const issues = [];

  const entryFiles = [
    ...childAt(entries, base, '00-项目入口.md', 'markdown'),
    ...entries.filter((entry) => entry.type === 'markdown' && entry.restricted !== true
      && entry.name.toLowerCase() === 'readme.md' && entry.relativePath === `${base}/${entry.name}`),
  ].filter((entry) => entry.readAllowed === true);
  const projectEntry = entryFiles.find((entry) => entry.name === '00-项目入口.md');
  const readme = entryFiles.find((entry) => entry.name.toLowerCase() === 'readme.md');
  const selectedEntry = projectEntry ?? readme;
  if (selectedEntry) {
    sources.push({ role: 'entry', relativePath: selectedEntry.relativePath, label: projectEntry ? '项目入口' : '项目说明' });
    if (projectEntry && readme) sources.push({ role: 'readme', relativePath: readme.relativePath, label: '项目说明' });
  } else {
    issues.push({ path: `${base}/00-项目入口.md`, message: '未找到项目入口文件。', code: 'missing-role' });
  }

  const goal = childAt(entries, base, '01-项目目标与范围.md', 'markdown').filter((entry) => entry.readAllowed === true);
  if (goal.length) sources.push({ role: 'goal', relativePath: goal[0].relativePath, label: '项目目标与范围' });

  const statusCandidates = [
    ...childAt(entries, base, '02-项目当前状态.md', 'markdown'),
    ...childAt(entries, base, '02-当前状态.md', 'markdown'),
  ].filter((entry) => entry.readAllowed === true);
  const statusFolders = childAt(entries, base, '02-计划与当前状态', 'directory');
  if (statusFolders.length === 1) {
    const nested = await listDirectory(statusFolders[0].relativePath);
    statusCandidates.push(...childAt(nested, statusFolders[0].relativePath, '当前状态.md', 'markdown')
      .filter((entry) => entry.readAllowed === true));
  }
  addResolvedRole(sources, issues, 'status', statusCandidates, `${base}/02-计划与当前状态/当前状态.md`, '当前状态');

  const decisionCandidates = [
    ...childAt(entries, base, '03-项目决定记录.md', 'markdown'),
    ...childAt(entries, base, '03-已确认决定.md', 'markdown'),
  ].filter((entry) => entry.readAllowed === true);
  const decisionFolders = childAt(entries, base, '03-决策台账', 'directory');
  if (decisionFolders.length === 1) {
    const nested = await listDirectory(decisionFolders[0].relativePath);
    decisionCandidates.push(...childAt(nested, decisionFolders[0].relativePath, '决策台账.md', 'markdown')
      .filter((entry) => entry.readAllowed === true));
  }
  addResolvedRole(sources, issues, 'decisions', decisionCandidates, `${base}/03-决策台账/决策台账.md`, '决策台账');

  for (const section of PROJECT_SECTIONS) {
    const matches = section.names.flatMap((name) => childAt(entries, base, name, 'directory'));
    if (matches.length > 1) {
      for (const entry of matches) {
        issues.push({ path: entry.relativePath, message: `“${section.label}”存在多个目录，请先确认项目结构。`, code: 'duplicate-role' });
      }
    } else if (matches.length === 1) {
      sources.push({ role: section.role, relativePath: matches[0].relativePath, label: section.label });
    }
  }

  return { sources, issues };
}
