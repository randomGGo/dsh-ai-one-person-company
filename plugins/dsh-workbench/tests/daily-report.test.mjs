import { describe, expect, it } from 'vitest';

import { currentDailyFollowUp, dailyReportDates, dailyReportEvents, localDateKey } from '../src/client/daily-report.mjs';
import { taskDisplayStatus } from '../src/client/workspace-navigation.mjs';

describe('CEO daily report derivation', () => {
  it('assigns ISO timestamps to the browser local calendar date across midnight', () => {
    const value = '2026-11-05T16:30:00.000Z';
    const expected = `${new Date(value).getFullYear()}-${String(new Date(value).getMonth() + 1).padStart(2, '0')}-${String(new Date(value).getDate()).padStart(2, '0')}`;
    expect(localDateKey(value)).toBe(expected);
    expect(expected).not.toBe(value.slice(0, 10));
  });

  it('keeps dated activity separate from current follow-up and failures', () => {
    const handoffs = [
      { id: 'old-pending', goal: 'old pending', createdAt: '2026-11-04T10:00:00Z', execution: { status: 'pending' } },
      { id: 'new-started', goal: 'new started', createdAt: '2026-11-05T10:00:00Z', execution: { status: 'running', startedAt: '2026-11-05T10:05:00Z' } },
      { id: 'failed', goal: 'failed task', createdAt: '2026-11-05T11:00:00Z', execution: { status: 'failed' } },
      { id: 'interrupted', goal: 'interrupted task', createdAt: '2026-11-04T08:00:00Z', execution: { status: 'interrupted', completedAt: '2026-11-05T12:00:00Z' } },
    ];
    const date = localDateKey('2026-11-05T12:00:00Z');
    const report = dailyReportDates(handoffs);
    expect(report.countEvents(date)).toBe(4);
    expect(report.countEvents(localDateKey('2026-11-04T12:00:00Z'))).toBe(2);
    expect(dailyReportEvents(handoffs, date).map(({ handoff, kind }) => [handoff.id, kind])).toEqual([
      ['new-started', 'created'], ['new-started', 'started'], ['failed', 'created'], ['interrupted', 'interrupted'],
    ]);
    expect(currentDailyFollowUp(handoffs).followUp.map(({ id }) => id)).toEqual(['old-pending', 'interrupted']);
    expect(currentDailyFollowUp(handoffs).failed.map(({ id }) => id)).toEqual(['failed']);
  });

  it('reports records that have no usable date', () => {
    const result = dailyReportDates([{ id: 'unknown', createdAt: 'not-a-date', execution: { startedAt: null, completedAt: undefined } }]);
    expect(result.dates).toEqual([]);
    expect(result.undated).toBe(1);
    expect(result.countEvents('2026-11-05')).toBe(0);
    expect(result.countEvents('invalid')).toBe(0);
  });

  it('keeps completed workflow parents out of follow-up and counts awaiting acceptance separately', () => {
    const handoffs = ['done', 'acceptance', 'ordinary'].map(id => ({ id, execution: { status: 'pending' } }));
    const completed = new Set(['done', 'acceptance']);
    const pendingDelivery = new Set(['acceptance']);
    const report = currentDailyFollowUp(handoffs, item => taskDisplayStatus(item, completed, pendingDelivery));
    expect(report.followUp.map(({ id }) => id)).toEqual(['ordinary']);
    expect(report.awaitingAcceptance.map(({ id }) => id)).toEqual(['acceptance']);
  });

  it('returns no events for an invalid selected date', () => {
    expect(dailyReportEvents([{ id: 'unknown', createdAt: 'not-a-date' }], null)).toEqual([]);
  });
});
