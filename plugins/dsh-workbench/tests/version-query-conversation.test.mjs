import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createVersionQueryConversation, describeUpdate } from '../src/host/version-query-conversation.mjs';

it('keeps the optional conversation unavailable when its parent path is missing', () => {
  const parent = path.join(tmpdir(), `workbench-missing-${randomUUID()}`);
  expect(createVersionQueryConversation({
    stateDir: path.join(parent, 'workbench'),
    workspaceDirectory: path.join(parent, '版本查询'),
  })).toBeNull();
});

const stableState = {
  currentVersion: '0.1.57',
  dshCompatibility: '0.2.2-rc.5',
  channel: 'stable',
  operationStatus: 'idle',
  lastCheckAt: '2026-11-28T18:00:00.000Z',
  lastCheckOutcome: 'checked',
  latest: { version: '0.1.58', channel: 'stable', status: 'available' },
  latestPublished: { version: '0.1.60', channel: 'stable' },
  updateAvailable: true,
};

describe('version query results', () => {
  it('distinguishes the public release from the first compatible update', () => {
    expect(describeUpdate(stableState)).toMatchObject({
      currentVersion: '0.1.57',
      publishedVersion: '0.1.60',
      publishedStatus: '最近查到',
      nextVersion: '0.1.58',
      nextStep: '在「版本与更新」先更新到 0.1.58，再检查后续版本。',
    });
  });

  it('reports the notice during a query limit without promising a downloadable update', () => {
    const result = describeUpdate({
      ...stableState,
      lastCheckOutcome: 'failed',
      latestPublished: { ...stableState.latestPublished, source: 'notice' },
      releaseRetryAt: '2026-11-28T19:00:00.000Z',
    });
    expect(result).toMatchObject({
      publishedVersion: '0.1.60',
      publishedStatus: '发行公告',
      nextVersion: null,
      retryAt: '2026-11-28T19:00:00.000Z',
    });
    expect(result.nextStep).toContain('已有适用的 ZIP 时，可先导入。');
  });

  it('does not promote a stale or mismatched update to the selected channel', () => {
    const result = describeUpdate({ ...stableState, channel: 'test', lastCheckDue: true });
    expect(result).toMatchObject({
      publishedVersion: null,
      nextVersion: null,
      nextStep: '打开「版本与更新」，点击「检查更新」。',
    });
    expect(describeUpdate({ ...stableState, lastCheckDue: true })).toMatchObject({
      publishedVersion: '0.1.60',
      publishedStatus: '上次查到，待重新确认',
      nextVersion: null,
    });
  });

  it('points to upgrade status when installation maintenance is active', () => {
    expect(describeUpdate({ ...stableState, maintenance: { active: true } }).nextStep)
      .toBe('请在「版本与更新」查看当前升级状态。');
  });
});
