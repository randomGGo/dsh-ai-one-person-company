import { localDateKey } from './local-dates.mjs';

const GROUPS = [
  ['checkDate'],
  ['lastProgressDate', 'lastProgressNote'],
  ['businessStatus', 'statusReason'],
];

const sameGroup = (left, right, fields) => fields.every((field) => left[field] === right[field]);

export function projectProgressFact(progress) {
  if (!progress) return null;
  const today = localDateKey(new Date().toISOString());
  return { projectName: progress.projectName, checkDate: progress.checkDate,
    checkDue: Boolean(progress.checkDate && today && progress.checkDate <= today),
    lastProgressDate: progress.lastProgressDate, lastProgressNote: progress.lastProgressNote,
    businessStatus: progress.businessStatus, statusReason: progress.statusReason };
}

export function mergeProjectProgress(baseline, current, desired) {
  const merged = { ...current };
  for (const fields of GROUPS) {
    if (sameGroup(desired, baseline, fields)) continue;
    if (sameGroup(current, baseline, fields) || sameGroup(current, desired, fields)) {
      for (const field of fields) merged[field] = desired[field];
      continue;
    }
    throw new Error('project-progress-conflict');
  }
  return merged;
}
