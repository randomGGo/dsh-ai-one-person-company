import { describe, expect, it } from 'vitest';

import type { TaskStatus, TaskSummary } from '../../src/shared/task-types';
import {
  aggregateProjectTaskActivity,
  aggregateTaskActivityByProject,
  TASK_ACTIVITY_STATUSES,
} from '../../src/renderer/src/lib/project-task-activity';

/**
 * M2-C2 定向单测：**纯聚合 helper**。
 *
 * 只覆盖合同要求的聚合语义，不涉及 DOM / React / 轮询：
 * - 七状态计数；
 * - 最近有效 `updatedAt`；
 * - 空项目（零任务）；
 * - `null` / 未归属任务排除；
 * - 正式项目名精确匹配（前缀/近似名不得匹配）；
 * - 自定义 displayTitle 不改变归属（helper 根本不看该字段）。
 */

let seq = 0;

function makeTask(overrides: Partial<TaskSummary> & { status?: TaskStatus; projectName?: string | null } = {}): TaskSummary {
  seq += 1;
  const status = overrides.status ?? 'queued';
  return {
    id: `task-test-${seq}`,
    goal: '测试目标',
    projectName: 'Alpha' in overrides ? (overrides.projectName as string | null) : 'Alpha',
    projectRelDir: null,
    status,
    mode: 'simulated',
    simulated: true,
    createdAt: '2026-10-27T01:00:00.000Z',
    updatedAt: '2026-10-27T02:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    stepCount: 0,
    stepsDone: 0,
    checkpointCount: 0,
    artifactCount: 0,
    lastEventAt: null,
    failureReason: null,
    pauseReason: null,
    resumeFromStep: null,
    ...overrides,
  };
}

describe('M2-C2 project-task-activity 聚合', () => {
  it('七状态各自精确计数（每种状态一条，合计 7）', () => {
    const allStatuses: TaskStatus[] = [
      'queued',
      'running',
      'paused',
      'needs_review',
      'completed',
      'failed',
      'cancelled',
    ];
    const tasks = allStatuses.map((status) => makeTask({ status, projectName: 'Alpha' }));
    const result = aggregateProjectTaskActivity('Alpha', tasks);

    expect(result.total).toBe(7);
    for (const status of allStatuses) {
      expect(result.counts[status]).toBe(1);
    }
    // 展示清单必须覆盖任务状态机的七种状态，且顺序稳定
    expect(TASK_ACTIVITY_STATUSES.map((item) => item.status)).toEqual(allStatuses);
  });

  it('同一状态多条时计数累加，未出现状态为 0', () => {
    const tasks = [
      makeTask({ status: 'running', projectName: 'Alpha' }),
      makeTask({ status: 'running', projectName: 'Alpha' }),
      makeTask({ status: 'failed', projectName: 'Alpha' }),
    ];
    const result = aggregateProjectTaskActivity('Alpha', tasks);

    expect(result.total).toBe(3);
    expect(result.counts.running).toBe(2);
    expect(result.counts.failed).toBe(1);
    expect(result.counts.queued).toBe(0);
    expect(result.counts.completed).toBe(0);
  });

  it('最近任务变更取最大有效 updatedAt', () => {
    const tasks = [
      makeTask({ projectName: 'Alpha', updatedAt: '2026-10-27T03:00:00.000Z' }),
      makeTask({ projectName: 'Alpha', updatedAt: '2026-10-27T09:30:00.000Z' }),
      makeTask({ projectName: 'Alpha', updatedAt: '2026-10-27T05:00:00.000Z' }),
    ];
    const result = aggregateProjectTaskActivity('Alpha', tasks);
    expect(result.latestUpdatedAt).toBe('2026-10-27T09:30:00.000Z');
  });

  it('无效 updatedAt 被跳过，不影响有效最大值', () => {
    const tasks = [
      makeTask({ projectName: 'Alpha', updatedAt: '2026-10-27T03:00:00.000Z' }),
      makeTask({ projectName: 'Alpha', updatedAt: 'not-a-date' }),
      makeTask({ projectName: 'Alpha', updatedAt: '' }),
    ];
    const result = aggregateProjectTaskActivity('Alpha', tasks);
    expect(result.total).toBe(3);
    expect(result.latestUpdatedAt).toBe('2026-10-27T03:00:00.000Z');
  });

  it('全部 updatedAt 无效时 latestUpdatedAt 为 null（不伪装成 1970）', () => {
    const tasks = [
      makeTask({ projectName: 'Alpha', updatedAt: 'bad' }),
      makeTask({ projectName: 'Alpha', updatedAt: 'also-bad' }),
    ];
    const result = aggregateProjectTaskActivity('Alpha', tasks);
    expect(result.total).toBe(2);
    expect(result.latestUpdatedAt).toBeNull();
  });

  it('空项目返回七状态全 0 且 latestUpdatedAt 为 null', () => {
    const result = aggregateProjectTaskActivity('Empty', []);
    expect(result.total).toBe(0);
    expect(result.latestUpdatedAt).toBeNull();
    expect(result.counts).toEqual({
      queued: 0,
      running: 0,
      paused: 0,
      needs_review: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    });
  });

  it('null / 空字符串归属的任务不分配给任何项目', () => {
    const tasks = [
      makeTask({ status: 'running', projectName: null }),
      makeTask({ status: 'queued', projectName: '' }),
      makeTask({ status: 'completed', projectName: 'Alpha' }),
    ];
    const alpha = aggregateProjectTaskActivity('Alpha', tasks);
    expect(alpha.total).toBe(1);
    expect(alpha.counts.completed).toBe(1);
    expect(alpha.counts.running).toBe(0);

    // 即便用空名请求，也不得把 null/空归属算进来
    const emptyRequest = aggregateProjectTaskActivity('', tasks);
    expect(emptyRequest.total).toBe(0);
    expect(emptyRequest.latestUpdatedAt).toBeNull();
  });

  it('按正式项目名精确匹配：前缀/近似名/大小写不同都不匹配', () => {
    const tasks = [
      makeTask({ status: 'running', projectName: 'Alpha' }),
      makeTask({ status: 'queued', projectName: 'Alpha项目' }),
      makeTask({ status: 'queued', projectName: 'Alph' }),
      makeTask({ status: 'queued', projectName: 'alpha' }),
      makeTask({ status: 'queued', projectName: 'Alpha-2' }),
    ];
    const result = aggregateProjectTaskActivity('Alpha', tasks);
    expect(result.total).toBe(1);
    expect(result.counts.running).toBe(1);
  });

  it('goal 文本不影响归属（不按目标文本做匹配）', () => {
    const tasks = [
      makeTask({ status: 'running', projectName: 'Beta', goal: 'Alpha 项目的整理工作' }),
      makeTask({ status: 'queued', projectName: 'Alpha', goal: '无关目标' }),
    ];
    const result = aggregateProjectTaskActivity('Alpha', tasks);
    expect(result.total).toBe(1);
    expect(result.counts.queued).toBe(1);
    expect(result.counts.running).toBe(0);
  });

  it('批量聚合按正式项目名分组，且只返回请求的项目', () => {
    const tasks = [
      makeTask({ status: 'running', projectName: 'Alpha' }),
      makeTask({ status: 'failed', projectName: 'Beta' }),
      makeTask({ status: 'queued', projectName: 'Gamma' }),
      makeTask({ status: 'completed', projectName: null }),
    ];
    const byProject = aggregateTaskActivityByProject(['Alpha', 'Beta', 'Empty'], tasks);

    expect([...byProject.keys()].sort()).toEqual(['Alpha', 'Beta', 'Empty']);
    expect(byProject.get('Alpha')?.total).toBe(1);
    expect(byProject.get('Alpha')?.counts.running).toBe(1);
    expect(byProject.get('Beta')?.counts.failed).toBe(1);
    expect(byProject.get('Empty')?.total).toBe(0);
    // Gamma 未在请求列表内 → 不出现在结果中
    expect(byProject.has('Gamma')).toBe(false);
  });
});

/**
 * M2-C2-R1：**动态 projectNames 即时重投影**的聚合层不变式。
 *
 * hook 已改为「保存完整快照 + 按当前 projectNames 用 useMemo 重投影」，
 * 因此这里验证投影函数本身满足修复所依赖的两条性质（同一 tasks 快照，
 * 不同名称集合）：
 * 1. 项目从名称集合中移出后立即不出现在结果里（不残留旧条目）；
 * 2. 项目回到名称集合后**立即**按同一快照得到正确计数（不返回「零任务」的缺项），
 *    即不存在「下个轮询到达前显示暂无记录」的中间态。
 */
describe('M2-C2-R1 动态 projectNames 重投影（同一任务快照）', () => {
  it('项目移出索引后立即不出现，移回后立即按同一快照得到正确计数', () => {
    // 完整任务快照：Gamma 有 1 条排队中任务，Alpha 有 1 条运行中
    const snapshot = [
      makeTask({ status: 'queued', projectName: 'Gamma' }),
      makeTask({ status: 'running', projectName: 'Alpha' }),
    ];

    // 阶段 1：Gamma 在索引内 → 得到真实 1 条
    const withGamma = aggregateTaskActivityByProject(['Alpha', 'Gamma'], snapshot);
    expect(withGamma.has('Gamma')).toBe(true);
    expect(withGamma.get('Gamma')?.total).toBe(1);
    expect(withGamma.get('Gamma')?.counts.queued).toBe(1);

    // 阶段 2：Gamma 移出索引 → 同快照重投影后立即消失（不是 0 计数条目）
    const withoutGamma = aggregateTaskActivityByProject(['Alpha'], snapshot);
    expect(withoutGamma.has('Gamma')).toBe(false);
    expect(withoutGamma.get('Alpha')?.counts.running).toBe(1);

    // 阶段 3：Gamma 回到索引，**同一快照、未发起新请求** → 立即恢复为 1 条排队中
    const backAgain = aggregateTaskActivityByProject(['Alpha', 'Gamma'], snapshot);
    expect(backAgain.has('Gamma')).toBe(true);
    expect(backAgain.get('Gamma')?.total).toBe(1);
    expect(backAgain.get('Gamma')?.counts.queued).toBe(1);
  });

  it('重投影不会把未在快照中的项目伪造成有任务，也不会产生缺项 null', () => {
    const snapshot = [makeTask({ status: 'running', projectName: 'Alpha' })];
    const projected = aggregateTaskActivityByProject(['Alpha', 'NeverSeen'], snapshot);

    // 从未出现在快照里的项目：得到明确的零任务对象，而不是 undefined/缺项
    expect(projected.has('NeverSeen')).toBe(true);
    expect(projected.get('NeverSeen')).not.toBeUndefined();
    expect(projected.get('NeverSeen')?.total).toBe(0);
    expect(projected.get('NeverSeen')?.latestUpdatedAt).toBeNull();
    // 既有项目仍是真实计数
    expect(projected.get('Alpha')?.counts.running).toBe(1);
  });

  it('重投影是纯函数：同一输入多次投影结果一致，且不修改输入快照', () => {
    const snapshot = [
      makeTask({ status: 'completed', projectName: 'Alpha', updatedAt: '2026-10-27T04:00:00.000Z' }),
      makeTask({ status: 'failed', projectName: 'Alpha', updatedAt: '2026-10-27T07:00:00.000Z' }),
    ];
    const before = JSON.stringify(snapshot);

    const first = aggregateTaskActivityByProject(['Alpha'], snapshot);
    const second = aggregateTaskActivityByProject(['Alpha'], snapshot);

    expect(first.get('Alpha')?.counts.completed).toBe(1);
    expect(first.get('Alpha')?.counts.failed).toBe(1);
    expect(first.get('Alpha')?.latestUpdatedAt).toBe('2026-10-27T07:00:00.000Z');
    expect(second.get('Alpha')?.latestUpdatedAt).toBe(first.get('Alpha')?.latestUpdatedAt);
    // 快照未被改动（聚合只读）
    expect(JSON.stringify(snapshot)).toBe(before);
  });
});
