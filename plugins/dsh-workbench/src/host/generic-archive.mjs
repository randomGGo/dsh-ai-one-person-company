import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validPersonalArchiveInput } from '../shared/personal-archive.mjs';
import { PROJECT_BUSINESS_STATUS_LABELS, projectProgressKey } from '../shared/project-progress.mjs';
import { activeWorkflowStepLabel } from '../shared/workflow-activity.mjs';
import { savedGoalNextStep } from '../shared/saved-goal.mjs';

const ROOT_NAME = 'generic-collaboration-archive';
const PERSONAL_ARCHIVE_REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const PERSONAL_CREATE_RECEIPT = '.personal-archive-create-receipt.json';
const USAGE_FILE = 'usage.json';
const TASK_INDEX_FILE = '00-入口/02-任务索引.md';
const PROJECT_INDEX_FILE = '00-入口/03-项目索引.md';
const PREFERENCE_FILE = '01-个人档案/02-AI协作偏好.md';
const OBSERVATION_FILE = '01-个人档案/03-使用习惯观察.md';
const MAX_PREFERENCE = 600;
const MAX_ARCHIVE_FILES = 2000;
const MAX_ARCHIVE_FILE_BYTES = 256 * 1024;
const MAX_ARCHIVE_INDEX_BYTES = 1024 * 1024;
const SOURCE_LABELS = Object.freeze({ manual: '手动交办', ceo: 'CEO 交办' });
const TASK_STATUS = Object.freeze({
  pending: '等待启动', queued: '排队中', queued_paused: '队列已暂停', starting: '启动中', running: '执行中',
  completed: '已完成', failed: '执行失败', cancelled: '已取消', interrupted: '已中断',
});
const REVIEW_STATUS = Object.freeze({
  pending_review: '待独立复核', pending_user: '待你验收', accepted: '已验收', rejected: '验收未通过',
});

function text(value) {
  return typeof value === 'string' ? value.trim().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '') : '';
}

function safeMarkdown(value) {
  return text(value).replace(/((?:密码|验证码|证件号码|银行卡号|API[ _-]?Key|Access[ _-]?Token|Secret)\s*[:：=]\s*)\S+/giu, '$1[已省略]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b/gu, '[已省略]')
    .replace(/(?:[A-Z]:\\(?:[^\\\s<>:"|?*]+\\)*[^\\\s<>:"|?*]*|\\\\[^\\\s]+\\[^\\\s]+(?:\\[^\\\s<>:"|?*]+)*)/giu, '[本机路径已省略]');
}

function escapeCell(value) { return safeMarkdown(value).replace(/[|\r\n]+/gu, ' '); }
function summary(value, limit = 160) { return safeMarkdown(value).replace(/\s+/gu, ' ').slice(0, limit); }
function escapeLinkLabel(value) { return value.replace(/[\\[\]*_`~<>!&]/gu, '\\$&'); }
function usableBinding(binding) {
  return typeof binding?.root === 'string' && binding.identityValid === true && binding.accessDenied !== true;
}
function stateError(error) {
  if (error?.message === 'generic-archive-path-unsafe') return '通用档案路径不安全';
  if (error?.message === 'generic-archive-state-unavailable') return '本机状态目录不可用';
  return '通用档案读取失败';
}

function idName(value) {
  const slug = text(value).normalize('NFKC').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64) || 'record';
  const digest = createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 12);
  return `${slug}-${digest}`;
}

function taskArchivePath(id) { return `02-任务档案/${idName(id)}.md`; }
function taskArchiveTitle(task) { return summary(task.goal, 48) || escapeCell(task.id); }

function readPreference(markdown) {
  const prefix = '# 已确认的协作偏好\n\n';
  if (!markdown.startsWith(prefix)) return '';
  const value = markdown.slice(prefix.length).trim();
  return value === '尚未保存长期偏好。只有用户明确点击保存后才会写入此处。' ? '' : value;
}

function markdownFiles({ handoffs, cards, agents, progress, registeredProjectCards, usage, unassigned, preference, now,
  pendingDeliveries, deliverySummaries, completedWorkflows, activeSteps, reviewRequests }) {
  const files = new Map();
  const cardsById = new Map(cards.map(card => [card.id, card]));
  const projectsByCard = new Map();
  const projectGroups = new Map();
  for (const card of cards) {
    const { projectName } = card;
    if (!text(projectName)) continue;
    const projectCardId = registeredProjectCards.has(card.id) ? card.id : null;
    const key = projectProgressKey({ projectName, projectCardId });
    projectsByCard.set(card.id, key);
    if (!projectGroups.has(key)) projectGroups.set(key, { key, projectName, projectCardId, fileName: projectCardId ? `project-card-${idName(projectCardId)}` : idName(projectName) });
  }
  const agentsById = new Map(agents.map(agent => [agent.id, agent]));
  const deliveriesByTask = new Map(deliverySummaries.map(item => [item.handoffId, item]));
  const pendingByTask = new Set(pendingDeliveries.map(item => item.handoffId));
  const completedTaskIds = new Set(completedWorkflows);
  const activeStepLabels = new Map(activeSteps.map(step => [step.handoffId, activeWorkflowStepLabel(step)]));
  const reviewLabels = new Map(reviewRequests.filter(review => review.resultBinding !== 'stale')
    .map(review => [review.handoffId, REVIEW_STATUS[review.status]]));
  const taskStatus = (task) => {
    if (pendingByTask.has(task.id)) return '待你验收';
    const delivery = deliveriesByTask.get(task.id);
    if (delivery) return delivery.acceptedSteps === delivery.totalSteps ? '已验收' : '部分已验收';
    if (completedTaskIds.has(task.id)) return '工作流已结束';
    return activeStepLabels.get(task.id) ?? reviewLabels.get(task.id)
      ?? TASK_STATUS[task.execution?.status] ?? '【待确认】状态不可识别';
  };
  const taskLine = (task) => `- [${escapeLinkLabel(taskArchiveTitle(task))}](../${taskArchivePath(task.id)}) · ${taskStatus(task)}`;
  const pendingTargets = unassigned.filter(target => !target.handoffId);
  const pendingTargetLine = (target) => {
    const card = cardsById.get(target.cardId);
    const status = savedGoalNextStep(target, cardsById, agentsById);
    const project = text(card?.projectName);
    return `- ${summary(target.goal, 100)} · ${status}${project ? ` · ${escapeCell(project)}` : ''} · 目标编号 ${escapeCell(target.id)}`;
  };
  files.set('README.md', '# 通用协作档案\n\n本机工作台自动维护的协作副本。它与已绑定档案分开保存，可随时回看。\n\n- [待安排的目标](00-入口/04-待归属目标.md)\n- [任务索引](00-入口/02-任务索引.md)\n- [项目索引](00-入口/03-项目索引.md)\n- [使用习惯观察](01-个人档案/03-使用习惯观察.md)\n- [已确认的协作偏好](01-个人档案/02-AI协作偏好.md)\n');
  files.set(TASK_INDEX_FILE, `# 工作台任务索引\n\n${handoffs.length ? handoffs.map(taskLine).join('\n') : '暂无已保存任务。'}\n`);
  const projects = [...projectGroups.values()].sort((a, b) => a.projectName.localeCompare(b.projectName) || a.key.localeCompare(b.key));
  files.set(PROJECT_INDEX_FILE, `# 工作台项目索引\n\n${projects.length ? projects.map(project => {
    const id = project.projectCardId ? ` · 编号 ${escapeCell(project.projectCardId)}` : '';
    return `- [${escapeLinkLabel(escapeCell(project.projectName))}](../02-项目档案/${project.fileName}.md)${id}`;
  }).join('\n') : '暂无已纳管项目。'}\n`);
  files.set('00-入口/04-待归属目标.md', `# 待安排的目标\n\n${pendingTargets.length ? pendingTargets.map(pendingTargetLine).join('\n') : '目前没有待安排的目标。'}\n`);
  const usageCounts = { manual: 0, ceo: 0 };
  const countedHandoffs = new Set();
  for (const item of usage) {
    if (countedHandoffs.has(item.handoffId)) continue;
    countedHandoffs.add(item.handoffId);
    usageCounts[item.source] += 1;
  }
  files.set(PREFERENCE_FILE, `# 已确认的协作偏好\n\n${preference || '尚未保存长期偏好。只有用户明确点击保存后才会写入此处。'}\n`);
  files.set(OBSERVATION_FILE, `# 使用习惯观察\n\n以下内容来自成功保存的工作台任务和使用动作，仅表示观察，不代表长期偏好。长期偏好需由用户明确保存，见 [已确认的协作偏好](02-AI协作偏好.md)。\n\n截至 ${now.toISOString().slice(0, 10)}，来源：本机工作台任务库及通用档案使用记录。\n\n- 已保存的目标：${unassigned.length}\n- 待安排的目标：${pendingTargets.length}\n- 工作台中已保存任务：${handoffs.length}\n- 已纳入的项目：${projects.length}\n- 手动交办成功保存：${usageCounts.manual} 次\n- CEO 交办成功保存：${usageCounts.ceo} 次\n`);
  for (const handoff of handoffs) {
    const rel = taskArchivePath(handoff.id);
    const card = cardsById.get(handoff.cardId);
    const delivery = deliveriesByTask.get(handoff.id);
    const acceptance = delivery ? `- 验收进度：${delivery.acceptedSteps} / ${delivery.totalSteps} 个步骤\n- 最近验收时间：${escapeCell(delivery.acceptedAt)}\n` : '';
    const lookup = delivery || pendingByTask.has(handoff.id) || reviewLabels.has(handoff.id)
      ? '- 回看交付：在交办台打开原任务，或到「待办」按任务编号查找。\n'
      : activeStepLabels.has(handoff.id) ? '- 查看分工与进度：在交办台打开原任务，或到「待办」按任务编号查找。\n' : '';
    const taskSummary = summary(handoff.goal);
    files.set(rel, `# 任务 ${taskArchiveTitle(handoff)}\n\n- 任务编号：${escapeCell(handoff.id)}\n- 项目：${card?.projectName ? escapeCell(card.projectName) : '未归属 / 【待确认】'}\n- 创建时间：${escapeCell(handoff.createdAt) || '【待确认】'}\n- 任务状态：${taskStatus(handoff)}\n${acceptance}${lookup}- 状态来源：工作台任务与验收记录\n\n## 任务目标摘要\n\n${taskSummary || '【待确认】工作台未提供任务目标。'}\n`);
  }
  const progressByProject = new Map(progress.map(item => [projectProgressKey(item), item]));
  for (const { key, projectName, projectCardId, fileName } of projects) {
    const belongsToProject = item => projectsByCard.get(item.cardId) === key;
    const relatedHandoffs = handoffs.filter(belongsToProject);
    const relatedTargets = pendingTargets.filter(belongsToProject);
    const saved = progressByProject.get(key);
    const rel = `02-项目档案/${fileName}.md`;
    const identity = projectCardId ? `- 项目编号：${escapeCell(projectCardId)}\n\n` : '';
    files.set(rel, `# 项目 ${escapeCell(projectName)}\n\n${identity}来源：工作台中当前纳管的项目卡片。\n\n## 已保存进展\n\n${saved ? [
      `- 业务状态：${PROJECT_BUSINESS_STATUS_LABELS[saved.businessStatus] ?? '待核对'}`,
      saved.lastProgressDate ? `- 最近进展日期：${escapeCell(saved.lastProgressDate)}` : '',
    ].filter(Boolean).join('\n') : '【待确认】工作台尚无已保存的项目进展。'}\n\n## 关联任务\n\n${relatedHandoffs.length ? relatedHandoffs.map(taskLine).join('\n') : '暂无关联任务。'}\n${relatedTargets.length ? `\n## 待安排的目标\n\n${relatedTargets.map(pendingTargetLine).join('\n')}\n` : ''}`);
  }
  return files;
}

export function createGenericArchive({ store, stateDir, archiveWorkspace, goalWorkflow, now = () => new Date() } = {}) {
  if (!store || typeof store.listHandoffs !== 'function' || typeof store.listCards !== 'function'
    || typeof store.listProjectProgress !== 'function' || typeof stateDir !== 'string' || !path.isAbsolute(stateDir)
    || typeof archiveWorkspace?.getArchiveLocation !== 'function') throw new Error('generic-archive-dependencies-invalid');

  const root = path.join(path.resolve(stateDir), ROOT_NAME);
  const pendingPersonalCreates = new Set();
  let mutation = Promise.resolve();
  const serialize = (operation) => {
    const result = mutation.then(operation, operation);
    mutation = result.catch(() => {});
    return result;
  };

  async function ensureRoot(create) {
    const state = await fs.realpath(stateDir);
    if (path.resolve(root) !== path.join(state, ROOT_NAME)) throw new Error('generic-archive-path-invalid');
    try {
      const stat = await fs.lstat(root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('generic-archive-path-unsafe');
    } catch (error) {
      if (error?.code !== 'ENOENT' || !create) throw error;
      try { await fs.mkdir(root, { mode: 0o700 }); }
      catch (mkdirError) { if (mkdirError?.code !== 'EEXIST') throw mkdirError; }
      const stat = await fs.lstat(root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('generic-archive-path-unsafe');
    }
    const actual = await fs.realpath(root);
    if (actual !== path.join(state, ROOT_NAME)) throw new Error('generic-archive-path-unsafe');
    return actual;
  }

  async function safeReadMarkdown(dir, relative, maxBytes = Infinity) {
    const parts = relative.split('/');
    let cursor = dir;
    for (const part of parts.slice(0, -1)) {
      cursor = path.join(cursor, part);
      try {
        const stat = await fs.lstat(cursor);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('generic-archive-path-unsafe');
      } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
    }
    const target = path.join(cursor, parts.at(-1));
    try {
      const stat = await fs.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('generic-archive-path-unsafe');
      return await fs.readFile(target, 'utf8');
    } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  }

  async function listExistingMarkdown(dir) {
    const files = new Map();
    async function walk(relative = '') {
      const directory = relative ? path.join(dir, ...relative.split('/')) : dir;
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('generic-archive-path-unsafe');
      const entries = await fs.readdir(directory, { withFileTypes: true });
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (entry.name.startsWith('.')) continue;
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        const target = path.join(dir, ...child.split('/'));
        const childStat = await fs.lstat(target);
        if (childStat.isSymbolicLink()) throw new Error('generic-archive-path-unsafe');
        if (childStat.isDirectory()) await walk(child);
        else if (childStat.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const maxBytes = child === TASK_INDEX_FILE || child === PROJECT_INDEX_FILE || relative === '02-项目档案'
            ? MAX_ARCHIVE_INDEX_BYTES : MAX_ARCHIVE_FILE_BYTES;
          if (childStat.nlink !== 1 || childStat.size > maxBytes) throw new Error('generic-archive-path-unsafe');
          if (files.size >= MAX_ARCHIVE_FILES) throw new Error('generic-archive-files-limit');
          const content = await safeReadMarkdown(dir, child);
          if (content !== null) files.set(child, content);
        }
      }
    }
    await walk();
    return files;
  }

  async function readUsage(dir) {
    try {
      const target = path.join(dir, USAGE_FILE);
      const stat = await fs.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('generic-archive-path-unsafe');
      const parsed = JSON.parse(await fs.readFile(target, 'utf8'));
      return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.handoffId === 'string'
        && Object.hasOwn(SOURCE_LABELS, item.source) && typeof item.at === 'string') : [];
    } catch (error) { if (error?.code === 'ENOENT') return []; throw new Error('generic-archive-read-failed'); }
  }

  async function atomicWrite(target, contents) {
    const directory = path.dirname(target);
    const rootPath = await ensureRoot(true);
    const relativeDirectory = path.relative(rootPath, directory);
    if (relativeDirectory.startsWith('..') || path.isAbsolute(relativeDirectory)) throw new Error('generic-archive-path-invalid');
    let cursor = rootPath;
    for (const part of relativeDirectory ? relativeDirectory.split(path.sep) : []) {
      cursor = path.join(cursor, part);
      try { await fs.mkdir(cursor, { mode: 0o700 }); }
      catch (error) { if (error?.code !== 'EEXIST') throw error; }
      const stat = await fs.lstat(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('generic-archive-path-unsafe');
    }
    try {
      const stat = await fs.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('generic-archive-path-unsafe');
      if (await fs.readFile(target, 'utf8') === contents) return;
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const temp = path.join(directory, `.tmp-${process.pid}-${createHash('sha256').update(`${target}:${now().getTime()}`).digest('hex').slice(0, 12)}`);
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(contents, 'utf8'); await handle.sync(); }
    catch (error) { await handle.close(); await fs.rm(temp, { force: true }); throw error; }
    await handle.close();
    try { await fs.rename(temp, target); }
    catch (error) { await fs.rm(temp, { force: true }); throw error; }
  }

  async function syncFiles(dir) {
    const [handoffs, cards, agents, progress, usage, unassigned] = await Promise.all([
      Promise.resolve().then(() => store.listHandoffs({ includeNativeUsage: false, visibleOnly: true })),
      Promise.resolve().then(() => store.listCards()),
      Promise.resolve().then(() => store.org?.listAgents?.() ?? []),
      Promise.resolve().then(() => store.listProjectProgress()),
      readUsage(dir),
      Promise.resolve().then(() => typeof store.listUnassignedTargets === 'function' ? store.listUnassignedTargets({ includeHandoffIds: true }) : []),
    ]);
    const ids = new Set(handoffs.map((item) => item.id));
    const validUsage = usage.filter((item) => ids.has(item.handoffId));
    const registeredProjectCards = new Set(store.listRegisteredOperatingProjectCardIds?.() ?? []);
    const generated = markdownFiles({ handoffs, cards, agents, progress, registeredProjectCards, usage: validUsage, unassigned, preference: '', now: now(),
      pendingDeliveries: goalWorkflow?.listPendingDeliveryAcceptances?.(handoffs) ?? [],
      deliverySummaries: goalWorkflow?.listCompletedDeliverySummaries?.(handoffs) ?? [],
      completedWorkflows: goalWorkflow?.listCompletedWorkflowHandoffIds?.(handoffs) ?? [],
      activeSteps: goalWorkflow?.listActiveWorkflowSteps?.(handoffs) ?? [],
      reviewRequests: store.listReviewRequests?.({ handoffIds: [...ids], summary: true }) ?? [],
    });
    let preference = '';
    try { preference = readPreference((await safeReadMarkdown(dir, PREFERENCE_FILE)) ?? ''); }
    catch { throw new Error('generic-archive-read-failed'); }
    generated.set(PREFERENCE_FILE, `# 已确认的协作偏好\n\n${preference || '尚未保存长期偏好。只有用户明确点击保存后才会写入此处。'}\n`);
    for (const [relative, contents] of generated) await atomicWrite(path.join(dir, ...relative.split('/')), contents);
  }

  async function getState() {
    return serialize(async () => {
      await fs.realpath(stateDir).catch(() => { throw new Error('generic-archive-state-unavailable'); });
      let binding;
      try { binding = await archiveWorkspace.getArchiveLocation(); }
      catch (error) { return { status: 'unavailable', files: [], preference: '', error: stateError(error) }; }
      const boundAndReadable = usableBinding(binding);
      let dir;
      try { dir = await ensureRoot(!boundAndReadable); }
      catch (error) {
        if (boundAndReadable && error?.code === 'ENOENT') return { status: 'empty', files: [], preference: '' };
        return { status: 'unavailable', files: [], preference: '', error: stateError(error) };
      }
      if (boundAndReadable) {
        try { await fs.access(dir); }
        catch (error) { if (error?.code === 'ENOENT') return { status: 'empty', files: [], preference: '' }; throw error; }
      }
      try {
        if (!boundAndReadable) await syncFiles(dir);
        const files = await listExistingMarkdown(dir);
        const preference = readPreference(files.get(PREFERENCE_FILE) ?? '');
        return { status: 'ready', files: [...files].map(([file, content]) => ({
          path: file, title: content.split('\n')[0].replace(/^#\s*/, ''), category: file.split('/')[0] ?? 'root', bytes: Buffer.byteLength(content, 'utf8'),
        })), preference };
      } catch (error) {
        return { status: 'unavailable', files: [], preference: '', error: stateError(error) };
      }
    });
  }

  async function previewFile(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1
      || typeof input.path !== 'string' || input.path.length > 240 || input.path.split('/').some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) {
      throw new Error('generic-archive-file-invalid');
    }
    return serialize(async () => {
      const dir = await ensureRoot(false);
      const files = await listExistingMarkdown(dir);
      const content = files.get(input.path);
      if (content === undefined) throw new Error('generic-archive-file-not-found');
      const preview = { path: input.path, content };
      if (!input.path.startsWith('02-任务档案/')) return preview;
      const id = /^- 任务编号：([^\r\n]{1,80})$/mu.exec(content)?.[1];
      if (!id || input.path !== taskArchivePath(id)) return preview;
      try {
        const task = store.getHandoff(id);
        if (task?.id === id) preview.task = { id, cardId: task.cardId ?? null };
      } catch { /* Keep the archive readable when the original task cannot be read. */ }
      return preview;
    });
  }

  async function savePreference(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1
      || typeof input.preference !== 'string' || input.preference.trim().length > MAX_PREFERENCE) throw new Error('generic-archive-preference-invalid');
    return serialize(async () => {
      const boundAndReadable = usableBinding(await archiveWorkspace.getArchiveLocation());
      const dir = await ensureRoot(!boundAndReadable);
      const preference = safeMarkdown(input.preference).slice(0, MAX_PREFERENCE);
      if (!boundAndReadable) await syncFiles(dir);
      await atomicWrite(path.join(dir, ...PREFERENCE_FILE.split('/')), `# 已确认的协作偏好\n\n${preference || '尚未保存长期偏好。只有用户明确点击保存后才会写入此处。'}\n`);
      return { saved: true, preference };
    });
  }

  async function recordUsage(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2
      || typeof input.handoffId !== 'string' || !input.handoffId.trim() || input.handoffId.length > 120
      || !Object.hasOwn(SOURCE_LABELS, input.source)) throw new Error('generic-archive-usage-invalid');
    return serialize(async () => {
      const handoff = store.getHandoff(input.handoffId);
      if (!handoff) return { recorded: false, reason: 'task-not-found' };
      if (usableBinding(await archiveWorkspace.getArchiveLocation())) return { recorded: false, reason: 'personal-archive-bound' };
      const dir = await ensureRoot(true);
      const usage = await readUsage(dir);
      if (usage.some((item) => item.handoffId === handoff.id)) {
        await syncFiles(dir);
        return { recorded: true, duplicate: true };
      }
      usage.push({ handoffId: handoff.id, source: input.source, at: now().toISOString() });
      await atomicWrite(path.join(dir, USAGE_FILE), `${JSON.stringify(usage)}\n`);
      await syncFiles(dir);
      return { recorded: true, duplicate: false };
    });
  }

  async function readPersonalCreateReceipt() {
    let dir;
    try { dir = await ensureRoot(false); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const text = await safeReadMarkdown(dir, PERSONAL_CREATE_RECEIPT, 512);
    if (text === null) return null;
    const receipt = JSON.parse(text);
    if (typeof receipt?.requestId !== 'string' || !PERSONAL_ARCHIVE_REQUEST_ID.test(receipt.requestId)
      || typeof receipt.bindingId !== 'string' || !PERSONAL_ARCHIVE_REQUEST_ID.test(receipt.bindingId)
      || typeof receipt.acknowledged !== 'boolean') throw new Error('personal-archive-receipt-invalid');
    return receipt;
  }

  async function createPersonalArchive(input, requestId) {
    if (!validPersonalArchiveInput(input)) throw new Error('personal-archive-input-invalid');
    if (requestId !== undefined && (typeof requestId !== 'string' || !PERSONAL_ARCHIVE_REQUEST_ID.test(requestId))) {
      throw new Error('personal-archive-request-invalid');
    }
    if (typeof archiveWorkspace.createPersonalArchive !== 'function') throw new Error('personal-archive-service-unavailable');
    if (requestId && pendingPersonalCreates.has(requestId)) throw new Error('personal-archive-request-already-used');
    if (requestId) pendingPersonalCreates.add(requestId);
    try {
      const beforeBind = requestId ? bindingId => serialize(() => atomicWrite(path.join(root, PERSONAL_CREATE_RECEIPT),
        JSON.stringify({ requestId, bindingId, acknowledged: false }))) : undefined;
      const saved = await archiveWorkspace.createPersonalArchive(input, { beforeBind });
      return { root: saved.root, created: saved.created === true, bindingId: saved.bindingId };
    } finally {
      if (requestId) pendingPersonalCreates.delete(requestId);
    }
  }

  async function getPersonalArchiveCreateReceipt(requestId) {
    if (requestId !== undefined && (typeof requestId !== 'string' || !PERSONAL_ARCHIVE_REQUEST_ID.test(requestId))) {
      throw new Error('personal-archive-request-invalid');
    }
    if (pendingPersonalCreates.has(requestId)) return { status: 'pending' };
    const receipt = await serialize(readPersonalCreateReceipt);
    const location = await archiveWorkspace.getArchiveLocation();
    if (pendingPersonalCreates.has(requestId)) return { status: 'pending' };
    if (receipt && location?.root && location.identityValid === true && location.bindingId === receipt.bindingId
      && (requestId === undefined ? !receipt.acknowledged : receipt.requestId === requestId)) {
      return { status: 'saved', root: location.root, bindingId: location.bindingId, created: true, requestId: receipt.requestId };
    }
    return requestId === undefined ? null : { status: location?.root ? 'unconfirmed' : 'unbound' };
  }

  async function acknowledgePersonalArchiveCreateReceipt(requestId) {
    if (typeof requestId !== 'string' || !PERSONAL_ARCHIVE_REQUEST_ID.test(requestId)) throw new Error('personal-archive-request-invalid');
    return serialize(async () => {
      const receipt = await readPersonalCreateReceipt();
      if (receipt?.requestId !== requestId) return { acknowledged: false };
      if (!receipt.acknowledged) {
        await atomicWrite(path.join(root, PERSONAL_CREATE_RECEIPT), JSON.stringify({ ...receipt, acknowledged: true }));
      }
      return { acknowledged: true };
    });
  }

  return Object.freeze({ getState, previewFile, savePreference, recordUsage, createPersonalArchive,
    getPersonalArchiveCreateReceipt, acknowledgePersonalArchiveCreateReceipt });
}
