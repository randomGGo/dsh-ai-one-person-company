import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildTaskReviewEvidenceDraft, currentWorkflowReview } from '../src/client/task-review-evidence.mjs';
import { TaskDeliverablesPanel, WorkflowDeliveryDetail, WorkflowReviewChecks } from '../src/client/TaskDeliverablesPanel.jsx';
import { WorkflowLocalTestEvidence } from '../src/client/WorkflowRunReproduction.jsx';
import { formatLocalDateTime } from '../src/shared/local-dates.mjs';

describe('task review evidence draft', () => {
  it('renders review and execution timestamps in local time with the original instant', () => {
    const startedAt = '2026-11-20T19:20:30.123Z';
    const createdAt = '2026-11-20T20:01:03.456Z';
    const html = renderToStaticMarkup(React.createElement(TaskDeliverablesPanel, {
      handoff: { id: 'synthetic-task', goal: '合成目标', execution: { startedAt } },
      reviewRequests: [{ id: 'historical', handoffId: 'synthetic-task', status: 'accepted',
        risk: 'ordinary', createdAt, decidedAt: 'invalid-legacy-date' }],
    }));
    for (const value of [startedAt, createdAt]) {
      expect(html).toContain(`<time dateTime="${value}" title="${value}">${formatLocalDateTime(value)}</time>`);
    }
    expect(html).toContain('决定时间：未知');
    expect(html.replace(/<[^>]+>/gu, '')).toContain(`${formatLocalDateTime(startedAt)} → 未结束`);
    expect(html).not.toContain('invalid-legacy-date');
  });

  it('shows discrepancies between a matching offline report and a separately entered DSH review', () => {
    const report = {
      source: { commit: 'a'.repeat(40), finishedCommit: 'b'.repeat(40), dirty: false, finishedDirty: false }, exitCode: 0,
      groups: [{ name: 'Vitest', runner: 'Vitest', runnerVersion: '3.2.0', status: 'passed', scope: {
        selectedFiles: ['selected.test.mjs'], discoveredFiles: ['extra.test.mjs'], missing: ['selected.test.mjs'], extra: ['extra.test.mjs'],
        unnamedSelectedCount: 0, unnamedDiscoveredCount: 0, unhandledErrorCount: 0, resultFileCount: 0,
      } }],
    };
    const html = renderToStaticMarkup(React.createElement(WorkflowLocalTestEvidence, {
      report, reproduction: { target: 'windows_dsh', sourceCommit: 'b'.repeat(40), discoveredScope: 'selected.test.mjs' },
    }));
    expect(html).toContain('本地检查报告 · 离线');
    expect(html).toContain('检查开始与结束时的提交不同');
    expect(html).toContain('验收项登记的源码提交与报告开始提交不同');
    expect(html).toContain('手工登记的发现范围与本报告的 Vitest 文件清单不同');
    expect(html).toContain('额外发现');
    expect(html).not.toContain('报告内两者一致');
  });

  it('binds the draft to the current goal and execution without claiming checks passed', () => {
    const handoff = { id: 'synthetic-task', goal: '合成目标A', execution: { sessionId: 'session-A', requestId: 'request-A', result: { summary: '模型自述通过' } } };
    const draft = buildTaskReviewEvidenceDraft(handoff, 2);
    expect(draft).toContain('目标：合成目标A');
    expect(draft).toContain('请求：request-A');
    expect(draft).toContain('工作区绑定修订：2');
    expect(draft).toContain('待填写，不代表已通过');
    expect(draft).toContain('失败与返修：');
    expect(draft).toContain('未知与未接受项：');
    expect(draft).not.toContain('模型自述通过');
    const next = buildTaskReviewEvidenceDraft({ ...handoff, goal: '合成目标B', execution: { requestId: 'request-B' } }, 3);
    expect(next).toContain('目标：合成目标B');
    expect(next).toContain('请求：request-B');
    expect(next).not.toContain('request-A');
    expect(next).not.toContain('session-A');
    expect(buildTaskReviewEvidenceDraft()).toContain('Session：未提供');
  });

  it('offers a read-only copyable draft without host reads, submission or unsafe markup', () => {
    let reads = 0;
    const html = renderToStaticMarkup(React.createElement(TaskDeliverablesPanel, {
      handoff: { id: 'synthetic-task', goal: '<script>synthetic</script>', execution: {} },
      onInspectArtifacts: () => { reads += 1; },
    }));
    expect(html).toContain('准备验收证据草稿');
    expect(html).toContain('readOnly=""');
    expect(html).not.toContain('<script>');
    expect(html).toContain('这里不会提交、验签或改变验收状态');
    expect(reads).toBe(0);
  });

  it('shows run evidence only for an explicitly recorded version of the current result', () => {
    const review = { attempt: 1, resultDigest: 'a'.repeat(64), checks: [
      { itemId: 'static', criterion: '阅读代码', method: 'static', status: 'passed', evidence: '核对文件' },
      { itemId: 'old', criterion: '旧记录', status: 'passed', evidence: '据称运行通过' },
      { itemId: 'run', criterion: '样例运行', method: 'run', status: 'passed', fileVersion: 'b'.repeat(64), evidence: '样例日志 4/4' },
    ] };
    const step = { attempt: 1, attempts: [{ resultDigest: review.resultDigest }], review };
    const html = renderToStaticMarkup(React.createElement(WorkflowReviewChecks, {
      review: currentWorkflowReview(step), statusText: () => '通过',
    }));
    expect(html).toContain('静态审阅，运行待核验');
    expect(html.replace(/<[^>]+>/g, '')).toContain('旧记录 · 通过 · 运行待核验');
    expect(html).toContain('Owner 登记的运行结果，待独立核验');
    expect(html).toContain(review.resultDigest);
    expect(html).toContain(review.checks[2].fileVersion);
    expect(html).toContain('样例日志 4/4');
    expect(currentWorkflowReview({ ...step, attempts: [{ resultDigest: 'c'.repeat(64) }] })).toBeNull();
    expect(currentWorkflowReview({ ...step, attempt: 2 })).toBeNull();
  });

  it('keeps the deliverable, current version, next reviewer and evidence together', () => {
    const resultDigest = 'a'.repeat(64);
    const review = { attempt: 2, resultDigest, decision: 'pending_verification', checks: [
      { itemId: '1', criterion: '核对文本结果', method: 'static', status: 'passed', evidence: '第二轮核对文字' },
    ] };
    const step = { attempt: 2, status: 'submitted', childHandoffId: 'child', result: { summary: '新版内容' },
      requiredFiles: ['result.md'], attempts: [{ attempt: 2, resultDigest }],
      reviewAssignment: { attempt: 2, resultDigest, status: 'running', reviewerAgentId: 'reviewer' } };
    const props = { step, review, source: { id: 'child', goal: '生成文本', execution: { status: 'completed' } },
      agents: [{ id: 'reviewer', name: '审核员' }], statusText: String, onViewDeliverables: () => {} };
    const html = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, props));
    expect(html).toContain('查看审核员的复核进度');
    expect(html).toContain('证据与审核');
    expect(html).toContain('复核人正在复核');
    expect(html).not.toContain('前往终验确认');
    expect(html).not.toContain('接受此版本');
    expect(html).toContain('新版内容');
    expect(html).toContain('result.md');
    expect(html).toContain(resultDigest);
    expect(html).toContain('打开执行任务的成果与差异');
    expect(html).toContain('第二轮核对文字');
    expect(html).toContain('<b>运行记录</b> · 未登记');
    const stale = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, {
      ...props, source: { ...props.source, id: 'other' }, review: null,
      step: { ...step, reviewAssignment: { ...step.reviewAssignment, attempt: 1 } },
    }));
    expect(stale).toContain('选择独立复核或自行复核');
    expect(stale).not.toContain('查看审核员的复核进度');
    expect(stale).not.toContain('打开执行任务的成果与差异');
  });

  it('names the original assignee as the next handler when a reviewed delivery is returned for rework', () => {
    const html = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, {
      step: { id: 'step', title: '合成步骤', attempt: 1, status: 'rework', assigneeId: 'executor', attempts: [] },
      review: null, agents: [{ id: 'executor', name: '执行员甲' }], statusText: String,
    }));
    expect(html).toContain('下一步</b> · 负责人安排返工 · 上轮执行人 执行员甲');
  });

  it.each([
    ['pending', '复核待启动', '打开复核任务核对授权并启动'],
    ['queued', '复核已排队', '等待复核任务启动'],
    ['starting', '复核人正在启动', '等待审核员确认复核启动'],
    ['queued_paused', '复核已暂停，待负责人恢复', '核对暂停原因并决定是否恢复'],
    ['failed', '复核失败，待负责人核对', '核对复核失败原因并决定是否恢复'],
    ['interrupted', '复核中断，待负责人核对', '核对复核进度并决定是否恢复'],
    ['cancelled', '复核已取消，待负责人核对', '核对取消状态并决定下一步'],
    ['completed', '待负责人核对', '复核已结束，由负责人核对结果'],
  ])('shows the actual %s reviewer state and next action for the current delivery', (status, label, next) => {
    const resultDigest = 'a'.repeat(64);
    const step = { attempt: 2, status: 'submitted', result: { summary: '本轮交付' },
      attempts: [{ attempt: 2, resultDigest }],
      reviewAssignment: { attempt: 2, resultDigest, status, reviewerAgentId: 'reviewer' } };
    const html = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, {
      step, agents: [{ id: 'reviewer', name: '审核员' }], statusText: String,
    }));
    expect(html).toContain(`class="delivery-review-state">${label}<`);
    expect(html).toContain(`下一步</b> · ${next}`);
  });

  it('compares recorded results by acceptance item even when evidence is ordered differently', () => {
    const items = [
      { id: 'total', criterion: '按种类合计', scenario: { input: '饮品 12 与 5', action: '汇总', expected: '饮品 17' } },
      { id: 'empty', criterion: '空输入提示', scenario: { input: '空表', action: '汇总', expected: '无订单' } },
    ];
    const resultFor = (itemId, status, fileVersion) => ({ itemId, status: 'pending_verification', fileVersion,
      method: 'run', evidence: `${itemId}-${status}`, runEvidence: { status, reference: `${itemId}-${status}.log` } });
    const firstReport = resultFor('total', 'failed', 'b'.repeat(40));
    firstReport.runEvidence.logDigest = 'a'.repeat(64);
    const previous = { decision: 'rework', note: '复核合计', checks: [resultFor('empty', 'passed', 'a'.repeat(40)), firstReport] };
    const current = { decision: 'pending_verification', checks: [resultFor('total', 'passed', 'c'.repeat(40)),
      resultFor('empty', 'failed', 'd'.repeat(40))] };
    const step = { attempt: 2, status: 'submitted', acceptanceItems: items, attempts: [
      { attempt: 1, resultDigest: 'b'.repeat(64), review: previous }, { attempt: 2, review: current },
    ] };
    const html = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, { step, review: null, agents: [], statusText: String,
      onPreviewHistoricalFile: () => { throw new Error('historical report should be read only when requested'); } }));
    expect(html).toContain('按种类合计<strong> · 登记运行结果由失败转为通过');
    expect(html).toContain('空输入提示<strong> · 登记运行结果由通过转为失败');
    expect(html).toContain('<b>对照返工前后</b><small>第 1 轮退回返工 · 第 2 轮待核验</small>');
    expect(html).toContain('饮品 17');
    expect(html).toContain('total-failed.log');
    expect(html).toContain('total-passed.log');
    expect(html).toContain('aria-label="在绑定工作区预览运行记录：total-failed.log"');
    expect(html).not.toContain('aria-label="在绑定工作区预览运行记录：empty-passed.log"');
  });

  it('shows registered run records alongside independent reviews for their original versions', () => {
    const item = { id: 'empty', criterion: '允许空技能列表',
      scenario: { input: 'skills: []', action: '导入岗位', expected: '允许先创建岗位' } };
    const makeAttempt = (attempt, decision, status) => {
      const resultDigest = String(attempt).repeat(64);
      const run = { ...item, itemId: item.id, status: 'pending_verification', method: 'run',
        fileVersion: String(attempt).repeat(40), evidence: `${status} run`,
        runEvidence: { status, reference: `round-${attempt}.json`, logDigest: String(attempt).repeat(64) } };
      const stale = { ...run, runEvidence: { ...run.runEvidence, reference: 'wrong-version.json' } };
      const review = { attempt, resultDigest, decision, note: `审核第 ${attempt} 轮`, reviewTask: { handoffId: `review-${attempt}` },
        checks: [{ ...item, itemId: item.id, status: decision === 'accept' ? 'passed' : 'rework', method: 'static', evidence: `独立结论 ${attempt}` }],
        history: [{ attempt, resultDigest, checks: [run] }, { attempt, resultDigest: 'f'.repeat(64), checks: [stale] }] };
      return { attempt, resultDigest, review };
    };
    const prior = makeAttempt(1, 'rework', 'failed');
    const current = makeAttempt(2, 'accept', 'passed');
    const staticItem = { id: 'static', criterion: '保留字段校验' };
    current.review.checks.push({ itemId: staticItem.id, criterion: staticItem.criterion,
      method: 'static', status: 'passed', evidence: '已审阅字段校验' });
    const step = { attempt: 2, status: 'accepted', result: { summary: '新版交付' },
      acceptanceItems: [item, staticItem], attempts: [prior, current] };
    const props = { step, review: current.review,
      agents: [], statusText: String, onPreviewFile: () => {}, onPreviewHistoricalFile: () => {} };
    const html = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, props));
    expect(html).toContain('本轮独立审核');
    expect(html).toContain('独立结论 1');
    expect(html).toContain('独立结论 2');
    expect(html).toContain('登记运行结果由失败转为通过');
    expect(html).toContain('<small>第 1 轮退回返工 · 第 2 轮复核通过</small>');
    expect(html).toContain('<summary>交付结果指纹</summary><code>' + '1'.repeat(64));
    expect(html).toContain('负责人登记的运行记录</span><small> · 登记失败');
    expect(html).toContain('登记通过 1 项');
    expect(html).not.toContain('另有项目待核验');
    expect(html).toContain('aria-label="在绑定工作区预览运行记录：round-1.json"');
    expect(html).toContain('aria-label="在绑定工作区预览运行记录：round-2.json"');
    expect(html).not.toContain('wrong-version.json');
    const pendingReview = { ...current.review, decision: 'pending_verification',
      checks: [current.review.checks[0], { ...current.review.checks[1], status: 'pending_verification' }] };
    const pending = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, {
      ...props, step: { ...step, status: 'submitted' }, review: pendingReview,
    }));
    expect(pending).toContain('登记通过 1 项，另有项目待核验');
    const awaiting = renderToStaticMarkup(React.createElement(WorkflowDeliveryDetail, {
      ...props, review: null, step: { ...step, status: 'dispatched', result: undefined, attempts: [prior, { attempt: 2 }] },
    }));
    expect(awaiting).toContain('<small>第 1 轮退回返工 · 第 2 轮待提交</small>');
    expect(awaiting).not.toContain('本轮审核待核对');
  });
});
