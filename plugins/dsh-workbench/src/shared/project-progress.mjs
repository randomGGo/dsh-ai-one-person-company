import { localDateKey } from './local-dates.mjs';

export const PROJECT_BUSINESS_STATUS_LABELS = Object.freeze({ normal: '正常', paused: '暂停', blocked: '阻塞', waiting_input: '等待输入' });

const GROUPS = [
  ['checkDate'],
  ['lastProgressDate', 'lastProgressNote'],
  ['businessStatus', 'statusReason'],
];

const sameGroup = (left, right, fields) => fields.every((field) => left[field] === right[field]);

export function projectProgressKey({ projectName, projectCardId }) {
  return projectCardId ? `project-card:${projectCardId}` : `project:${projectName}`;
}

export function emptyProjectProgress(projectName, projectCardId) {
  return { projectName, ...(projectCardId ? { projectCardId } : {}), checkDate: null, lastProgressDate: null, lastProgressNote: '', businessStatus: 'normal', statusReason: '', updatedAt: null };
}

export function sameProjectProgress(left, right) {
  if (!left || !right) return left === right;
  return projectProgressKey(left) === projectProgressKey(right) && GROUPS.every((fields) => sameGroup(left, right, fields));
}

export function projectProgressFact(progress) {
  if (!progress) return null;
  const today = localDateKey(new Date().toISOString());
  return { projectName: progress.projectName, ...(progress.projectCardId ? { projectCardId: progress.projectCardId } : {}), checkDate: progress.checkDate,
    checkDue: Boolean(progress.checkDate && today && progress.checkDate <= today),
    lastProgressDate: progress.lastProgressDate, lastProgressNote: progress.lastProgressNote,
    businessStatus: progress.businessStatus, statusReason: progress.statusReason };
}

export function reviewProjectProgressEdit(baseline, current, desired, keepConflicts = false) {
  const draft = { ...current };
  const conflicts = [];
  for (const fields of GROUPS) {
    if (sameGroup(desired, baseline, fields)) continue;
    const conflicting = !sameGroup(current, baseline, fields) && !sameGroup(current, desired, fields);
    if (conflicting) conflicts.push(fields[0]);
    if (!conflicting || keepConflicts) for (const field of fields) draft[field] = desired[field];
  }
  return { draft, conflicts };
}

export function mergeProjectProgress(baseline, current, desired) {
  const { draft, conflicts } = reviewProjectProgressEdit(baseline, current, desired);
  if (conflicts.length) throw new Error('project-progress-conflict');
  return draft;
}
