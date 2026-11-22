import { parseDocument, stringify } from 'yaml';

const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function agentDraftFromSkillFile(text) {
  const match = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
  if (!match) throw new Error('请选择带有名称和说明的 SKILL.md 文件。');
  const document = parseDocument(match[1]);
  const name = document.get('name');
  const description = document.get('description');
  const license = document.get('license');
  if (document.errors.length || typeof name !== 'string' || name.length > 64 || !skillNamePattern.test(name)
    || typeof description !== 'string' || !description.trim() || description.length > 1024
    || license !== undefined && (typeof license !== 'string' || !license.trim() || license.length > 512)) {
    throw new Error('技能文件的名称、说明或许可元数据不符合 Agent Skills 格式。');
  }
  const body = match[2].replace(/^\n+|\n+$/g, '');
  const instructions = description.length > 600 ? `${description}\n\n${body}` : body;
  if (instructions.length > 20000) throw new Error('技能正文超出当前指令字段的 20,000 字符上限。');
  return { name, description: description.length <= 600 ? description : '', instructions,
    ...(license === undefined ? {} : { license }) };
}

export function skillLicenseSourceUrl(normalizedUrl, license) {
  const match = typeof license === 'string' && license.match(/(?:^|\s)((?:LICENSE|LICENCE)(?:\.[A-Za-z0-9]{1,8})?)$/i);
  if (!match) return null;
  let url;
  try { url = new URL(normalizedUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'raw.githubusercontent.com' || url.username || url.password || url.port || url.search || url.hash) return null;
  let parts;
  try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { return null; }
  if (parts.length < 4 || parts.at(-1) !== 'SKILL.md' || parts.some((part) => !part || part === '.' || part === '..')) return null;
  parts.pop();
  parts.splice(2, 0, 'blob');
  parts.push(match[1]);
  return `https://github.com/${parts.map(encodeURIComponent).join('/')}`;
}

export function agentDraftPreviewFromPublicSkillSource(source) {
  if (!source || typeof source !== 'object' || typeof source.text !== 'string'
    || typeof source.sourceUrl !== 'string' || typeof source.normalizedUrl !== 'string' || typeof source.fingerprint !== 'string') {
    throw new Error('公开技能来源预览数据无效。');
  }
  const imported = agentDraftFromSkillFile(source.text);
  const licenseSourceUrl = skillLicenseSourceUrl(source.normalizedUrl, imported.license);
  const provenance = `\n\n公开技能来源（仅供审阅，未授予权限）：\n来源 URL：${source.sourceUrl}\n规范化 URL：${source.normalizedUrl}\nSHA-256：${source.fingerprint}`
    + (imported.license ? `\n许可证元数据：${imported.license}${licenseSourceUrl ? `\n许可证文件来源 URL：${licenseSourceUrl}` : ''}` : '');
  const instructions = `${imported.instructions}${provenance}`;
  if (instructions.length > 20000) throw new Error('技能正文和来源信息超出指令字段的 20,000 字符上限。');
  return { ...source, licenseSourceUrl, draft: { ...imported, instructions } };
}

export function skillFileFromAgentDraft(draft) {
  const name = draft.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 64).replace(/^-|-$/g, '') || 'agent-instructions';
  const description = draft.description.trim() || draft.name.trim();
  const header = stringify({ name, description });
  return `---\n${header}---\n\n${draft.instructions ?? ''}\n`;
}
