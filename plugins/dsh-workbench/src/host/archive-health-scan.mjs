import path from 'node:path';
import { normalizeRelPath, LISTED_ONLY_TOP_DIRS } from '../../../../src/main/archive/guard.ts';

const posix = path.posix;
const LINKS = /\[\[([^\]\r\n]+)\]\]|!?\[[^\]\r\n]*\]\((<[^>\r\n]+>|[^\s()]+)(?:\s+"[^"\r\n]*")?\)/gu;
const MAX_LINKS = 120;
const ENTRY_NAMES = new Set(['00-开始这里.md', '00-协作档案入口.md', '00-项目入口.md', 'readme.md']);

function linkCandidates(text, source) {
  const targets = new Set();
  for (const [, wiki, markdown] of text.matchAll(LINKS)) {
    const raw = (wiki ?? markdown).split(wiki ? /[|#]/u : /[#?]/u, 1)[0].replace(/^<|>$/gu, '').trim();
    if (!raw || /^(?:[a-z][a-z\d+.-]*:|[\\/])/iu.test(raw)) continue;
    let relative;
    try { relative = decodeURIComponent(raw).replaceAll('\\', '/'); } catch { continue; }
    if (wiki && !relative.includes('/')) continue;
    if (!posix.extname(relative) && wiki) relative += '.md';
    const local = posix.normalize(posix.join(posix.dirname(source), relative));
    const paths = wiki && !relative.startsWith('.') ? [local, relative] : [local];
    const valid = [];
    for (const candidate of new Set(paths)) {
      try {
        const normalized = normalizeRelPath(candidate);
        if (!LISTED_ONLY_TOP_DIRS.has(normalized.split('/')[0])) valid.push(normalized);
      } catch { /* Restricted areas stay outside the check. */ }
    }
    if (valid.length) targets.add(JSON.stringify(valid));
  }
  return [...targets].map(value => JSON.parse(value));
}

export async function scanArchiveHealth(archiveWorkspace, bindingId) {
  const report = await archiveWorkspace.checkArchiveStructure(bindingId);
  const issues = report.issues.map(item => ({ ...item, code: 'structure' }));
  const folders = new Map();
  const list = (folder) => {
    if (!folders.has(folder)) folders.set(folder, archiveWorkspace.listArchiveEntries(folder, bindingId));
    return folders.get(folder);
  };
  const exists = async (relativePath) => {
    const folder = posix.dirname(relativePath) === '.' ? '' : posix.dirname(relativePath);
    try {
      return (await list(folder)).some(entry => !entry.restricted && entry.relativePath === relativePath);
    } catch (error) {
      if (['archive-folder-unavailable', 'archive-reparse-point-blocked', 'archive-path-form-not-allowed',
        'archive-hidden-path-blocked'].includes(error.message) || error.code === 'ENOENT') return false;
      throw error;
    }
  };
  const root = await list('');
  const roots = root.filter(item => item.type === 'directory' && !item.restricted);
  const entryFolders = roots.filter(item => item.name === '00-入口').map(item => item.relativePath);
  for (const projectRoot of roots.filter(item => ['02-项目档案', '04-项目档案'].includes(item.name))) {
    for (const project of await list(projectRoot.relativePath)) {
      if (project.type === 'directory' && !project.restricted
        && !/^(?:未来项目|项目导航|项目索引|项目目录|00-跨项目现状)$/u.test(project.name)) entryFolders.push(project.relativePath);
    }
  }
  let incomplete = report.incomplete || entryFolders.length > 51;
  let linkCount = 0;
  for (const folder of ['', ...entryFolders.slice(0, 51)]) {
    const entry = (await list(folder)).filter(item => item.type === 'markdown' && !item.restricted
      && ENTRY_NAMES.has(item.name.toLowerCase()))
      .find(item => item.name.toLowerCase() !== 'readme.md')
      ?? (await list(folder)).find(item => item.type === 'markdown' && !item.restricted && item.name.toLowerCase() === 'readme.md');
    if (!entry) continue;
    if (!entry.readAllowed) { incomplete = true; continue; }
    const { text } = await archiveWorkspace.readArchiveDocument(entry.relativePath, null, bindingId);
    const searchableText = text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gmu, '')
      .replace(/<!--[\s\S]*?-->/gu, '')
      .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu, '');
    for (const targets of linkCandidates(searchableText, entry.relativePath)) {
      if (++linkCount > MAX_LINKS) return { issues, incomplete: true };
      let resolved = false;
      for (const target of targets) if (await exists(target)) { resolved = true; break; }
      if (!resolved) issues.push({ code: 'broken-link', path: entry.relativePath, identity: `targets:${targets.join(' 或 ')}`,
        message: `未找到相对链接目标 ${targets.join(' 或 ')}。` });
    }
  }
  return { issues, incomplete };
}
