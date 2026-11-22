import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CeoControlledPatrolPanel, ceoPatrolGrantInput, ceoPatrolPreviewMatches,
  ceoOccurrenceNeedsOwnerReview, ceoPatrolGrantCanBeRevoked, ceoPatrolScheduleInput, createCeoPatrolSchedule, issueCeoPatrolGrant,
  previewCeoPatrolGrant, revokeCeoPatrolGrant, configureCeoLifecyclePatrol } from '../src/client/CeoControlledPatrolPanel.jsx';

function memoryAdapter() {
  return {
    getCeoControlledPatrolState: vi.fn(async () => ({ grants: [], occurrences: [], scheduleBinding: { enabled: false },
      lifecyclePatrol: { enabled: false, intervalMinutes: 60, grantId: null, running: false } })),
    previewCeoControlledPatrolGrant: vi.fn(async () => ({ previewDigest: 'digest-frozen',
      modelRoute: { provider: 'synthetic', model: 'model-a' }, archiveScopeMetadata: {
        linkedPaths: ['档案/关联.md'], readGrantPaths: ['档案/获准.md'],
      } })),
    issueCeoControlledPatrolGrant: vi.fn(async (input) => ({ grantId: 'grant-1', ...input })),
    revokeCeoControlledPatrolGrant: vi.fn(async ({ grantId }) => ({ grantId, revoked: true })),
    createCeoControlledSchedule: vi.fn(async (input) => ({ ...input, enabled: true, status: 'active' })),
    disableCeoSchedule: vi.fn(async () => ({ enabled: false })),
    configureCeoLifecyclePatrol: vi.fn(async (input) => ({ ...input, running: false })),
  };
}

describe('CeoControlledPatrolPanel', () => {
  it('keeps the feature hidden when the Owner adapter is not connected', () => {
    expect(renderToStaticMarkup(React.createElement(CeoControlledPatrolPanel, { adapter: {}, cards: [] }))).toBe('');
  });

  it('renders closed defaults and requires explicit project, cadence, expiry, and counters', () => {
    const html = renderToStaticMarkup(React.createElement(CeoControlledPatrolPanel, {
      adapter: memoryAdapter(), cards: [{ id: 'card-a', title: '合成任务', projectName: '项目甲' }],
    }));
    expect(html).toContain('默认关闭');
    expect(html).toContain('先选择项目');
    expect(html).toContain('预览授权范围');
    expect(html).toContain('创建并启用受控计划');
    expect(html).toContain('每隔一段时间');
    expect(html).toContain('每天指定时间');
    expect(html).toContain('插件生命周期巡查');
    expect(html).toContain('60 分钟（默认）');
    expect(html).toContain('不创建 DSH Schedule');
    expect(html).toContain('下次插件启动时也检查一次');
    expect(html).toContain('模型额度');
    expect(html).toMatch(/<details\b[^>]*>\s*<summary>生命周期设置<\/summary>/u);
    expect(html).not.toMatch(/<details[^>]*\sopen/u);
    expect(html).not.toContain('value="interval" selected');
    expect(html).not.toContain('checked=""');
  });

  it('keeps the existing panel available to adapters without lifecycle configuration', () => {
    const client = memoryAdapter();
    delete client.configureCeoLifecyclePatrol;
    const html = renderToStaticMarkup(React.createElement(CeoControlledPatrolPanel, { adapter: client,
      cards: [{ id: 'card-a', title: '合成任务', projectName: '项目甲' }] }));
    expect(html).toContain('签发受控巡查授权');
    expect(html).toContain('受控计划');
    expect(html).not.toContain('插件生命周期巡查');
  });

  it('freezes preview expiry and all issue fields, and a changed form no longer matches it', async () => {
    const client = memoryAdapter();
    const fields = { allowArchiveExcerpts: false, expiresAt: '2026-11-15T09:30',
      maxPatrols: '3', maxDispatches: '0', maxModelRequests: '2' };
    const input = ceoPatrolGrantInput('card-a', fields);
    const preview = await previewCeoPatrolGrant(client, input);
    expect(client.previewCeoControlledPatrolGrant).toHaveBeenCalledExactlyOnceWith(input);
    expect(Object.isFrozen(preview.input)).toBe(true);
    expect(preview.input.expiresAt).toBe(Date.parse(fields.expiresAt));
    expect(preview.input.maxDispatches).toBe(0);
    expect(ceoPatrolPreviewMatches(preview, input)).toBe(true);
    expect(ceoPatrolPreviewMatches(preview, { ...input, maxDispatches: 1 })).toBe(false);
    const issued = await issueCeoPatrolGrant(client, preview);
    expect(client.issueCeoControlledPatrolGrant).toHaveBeenCalledExactlyOnceWith({
      ...input, expectedPreviewDigest: 'digest-frozen',
    });
    expect(issued.grantId).toBe('grant-1');
    expect(client.createCeoControlledSchedule).not.toHaveBeenCalled();
  });

  it('keeps linked paths separate from explicit read grants in the preview DTO', async () => {
    const client = memoryAdapter();
    const preview = await previewCeoPatrolGrant(client, ceoPatrolGrantInput('card-a', {
      allowArchiveExcerpts: true, expiresAt: '2026-11-15T09:30', maxPatrols: '1', maxDispatches: '0', maxModelRequests: '1',
    }));
    expect(preview.result.archiveScopeMetadata).toEqual({
      linkedPaths: ['档案/关联.md'], readGrantPaths: ['档案/获准.md'],
    });
    expect(client).not.toHaveProperty('readArchiveBody');
  });

  it('only creates the schedule after an explicit cadence and selected grant payload', async () => {
    const client = memoryAdapter();
    const fields = { everySeconds: '900', dailyTime: '', timeZone: '', maxOccurrences: '4' };
    expect(ceoPatrolScheduleInput('grant-1', 'interval', fields)).toEqual({
      selector: { every_seconds: 900 }, maxOccurrences: 4, grantId: 'grant-1',
    });
    await createCeoPatrolSchedule(client, 'grant-1', 'daily', {
      dailyTime: '08:15', timeZone: 'Asia/Hong_Kong', maxOccurrences: '2',
    });
    expect(client.createCeoControlledSchedule).toHaveBeenCalledExactlyOnceWith({
      selector: { daily: { time: '08:15:00', time_zone: 'Asia/Hong_Kong' } }, maxOccurrences: 2, grantId: 'grant-1',
    });
    expect(/^\d{2}:\d{2}:\d{2}$/u.test(client.createCeoControlledSchedule.mock.calls[0][0].selector.daily.time)).toBe(true);
  });

  it('saves lifecycle activation only with an explicit interval and selected existing grant', async () => {
    const client = memoryAdapter();
    await configureCeoLifecyclePatrol(client, true, 30, 'grant-1');
    expect(client.configureCeoLifecyclePatrol).toHaveBeenCalledExactlyOnceWith({
      enabled: true, intervalMinutes: 30, grantId: 'grant-1',
    });
    expect(client.createCeoControlledSchedule).not.toHaveBeenCalled();
  });

  it('allows Owner revocation for expired or exhausted grants and displays readonly unknown outcomes', async () => {
    const client = memoryAdapter();
    const exhausted = { grantId: 'grant-exhausted', status: 'exhausted', expiresAt: 1 };
    const expired = { grantId: 'grant-expired', status: 'expired', expiresAt: 1 };
    expect(ceoPatrolGrantCanBeRevoked(exhausted)).toBe(true);
    expect(ceoPatrolGrantCanBeRevoked(expired)).toBe(true);
    expect(ceoPatrolGrantCanBeRevoked({ ...expired, revokedAt: 'synthetic-time' })).toBe(false);
    await revokeCeoPatrolGrant(client, exhausted);
    expect(client.revokeCeoControlledPatrolGrant).toHaveBeenCalledExactlyOnceWith({ grantId: 'grant-exhausted' });
    expect(ceoOccurrenceNeedsOwnerReview({ status: 'blocked' })).toBe(true);
    expect(ceoOccurrenceNeedsOwnerReview({ status: 'outcome_unknown' })).toBe(true);
    expect(ceoOccurrenceNeedsOwnerReview({ status: 'future-status' })).toBe(true);
    const html = renderToStaticMarkup(React.createElement(CeoControlledPatrolPanel, { adapter: client,
      cards: [{ id: 'card-a', title: '合成任务', projectName: '项目甲' }] }));
    expect(html).toContain('不会自动恢复、重试或关闭任务');
    expect(html).toContain('次数只限制对应巡查、派发或模型请求数量');
  });
});
