import { taskDisplayStatus, TODO_STATUSES } from './workspace-navigation.mjs';
import { localDateKey } from '../shared/local-dates.mjs';

export { localDateKey } from '../shared/local-dates.mjs';

export function dailyReportDates(handoffs) {
  const counts = new Map();
  let undated = 0;
  for (const handoff of handoffs) {
    let hasDate = false;
    for (const timestamp of [handoff.createdAt, handoff.execution?.startedAt, handoff.execution?.completedAt]) {
      const date = localDateKey(timestamp);
      if (!date) continue;
      hasDate = true;
      counts.set(date, (counts.get(date) ?? 0) + 1);
    }
    if (!hasDate) undated += 1;
  }
  return {
    dates: [...counts.keys()].sort().reverse(), undated,
    countEvents: (date) => isReportDate(date) ? counts.get(date) ?? 0 : 0,
  };
}

function isReportDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && localDateKey(`${date}T12:00:00`) === date;
}

export function dailyReportEvents(handoffs, dateKey) {
  if (!isReportDate(dateKey)) return [];
  const events = [];
  for (const handoff of handoffs) {
    if (localDateKey(handoff.createdAt) === dateKey) events.push({ handoff, kind: 'created', time: Date.parse(handoff.createdAt) });
    if (localDateKey(handoff.execution?.startedAt) === dateKey) events.push({ handoff, kind: 'started', time: Date.parse(handoff.execution.startedAt) });
    if (localDateKey(handoff.execution?.completedAt) === dateKey) {
      const kind = handoff.execution?.status === 'interrupted' ? 'interrupted' : 'ended';
      events.push({ handoff, kind, time: Date.parse(handoff.execution.completedAt) });
    }
  }
  return events.sort((left, right) => left.time - right.time);
}

export function currentDailyFollowUp(handoffs, statusForTask = taskDisplayStatus) {
  const followUp = [];
  const awaitingAcceptance = [];
  const failed = [];
  for (const handoff of handoffs) {
    const status = statusForTask(handoff);
    if (status === 'awaiting_acceptance') awaitingAcceptance.push(handoff);
    else if (status === 'failed') failed.push(handoff);
    else if (TODO_STATUSES.has(status)) followUp.push(handoff);
  }
  return { followUp, awaitingAcceptance, failed };
}
