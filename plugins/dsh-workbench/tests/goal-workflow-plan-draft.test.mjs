import { describe, expect, it } from 'vitest';

import { emptyGoalWorkflowStepDraft, goalWorkflowDraftScenariosValid, goalWorkflowDraftWithRoleGuide,
  goalWorkflowPlanInput, goalWorkflowStepDraft, goalWorkflowStepValidation, savedGoalWorkflowMatchesDraft, suggestedGoalWorkflowStepTitle, updateGoalWorkflowDraftAcceptance } from '../src/client/goal-workflow-plan-draft.mjs';
import { teamRoleGuide } from '../src/shared/team-workflows.mjs';

describe('goal workflow plan draft', () => {
  it('suggests a bounded first line for saved goals with details', () => {
    expect(suggestedGoalWorkflowStepTitle(' \r\n 整理库存 \r\n 核对数量和来源')).toBe('整理库存');
    expect(suggestedGoalWorkflowStepTitle('a'.repeat(199) + '📦\n另有说明')).toBe('a'.repeat(199));
    expect(suggestedGoalWorkflowStepTitle(' \n ')).toBe('');
  });

  it('keeps a guide reference only while its selected criterion remains unmodified and unique', () => {
    const step = { ...emptyGoalWorkflowStepDraft(), title: '合成复核', acceptance: '已有验收项' };
    const guide = teamRoleGuide('reviewer');
    const updated = goalWorkflowDraftWithRoleGuide(step, guide);
    const criterion = updated.acceptance.split('\n')[1];
    expect(goalWorkflowDraftWithRoleGuide(updated, guide)).toBe(updated);
    expect(goalWorkflowPlanInput([updated])[0].acceptanceRoleGuides).toEqual([{ roleKey: 'reviewer', version: 1, criterion }]);
    const reordered = updateGoalWorkflowDraftAcceptance(updated, criterion + '\n已有验收项');
    expect(goalWorkflowPlanInput([reordered])[0].acceptanceRoleGuides[0].criterion).toBe(criterion);
    const edited = updateGoalWorkflowDraftAcceptance(updated, '已有验收项\n用户自行改写');
    expect(goalWorkflowPlanInput([edited])[0]).not.toHaveProperty('acceptanceRoleGuides');
    expect(goalWorkflowPlanInput([{ ...updated, acceptance: criterion + '\n' + criterion }])[0]).not.toHaveProperty('acceptanceRoleGuides');
  });
  it('keeps required file paths optional and sends non-file plans without the field', () => {
    const step = { ...emptyGoalWorkflowStepDraft(), title: 'Plan', acceptance: 'Explain', executionKind: 'local_text' };
    expect(goalWorkflowPlanInput([step])).toEqual([{ title: 'Plan', acceptance: 'Explain', executionKind: 'local_text' }]);
    expect(goalWorkflowStepValidation(step).requiredFiles).toBe('');
  });

  it('round-trips line-separated paths and keeps file paths in the saved plan input', () => {
    const draft = { ...goalWorkflowStepDraft({ title: 'Write result', acceptance: 'File exists', executionKind: 'file_write',
      requiredFiles: ['src/result.mjs', 'reports/final.txt'] }) };
    expect(draft.requiredFilesText).toBe('src/result.mjs\nreports/final.txt');
    draft.requiredFilesText = ' src/result.mjs \r\n\nreports/final.txt  ';
    expect(goalWorkflowPlanInput([draft])).toEqual([{ title: 'Write result', acceptance: 'File exists', executionKind: 'file_write',
      requiredFiles: ['src/result.mjs', 'reports/final.txt'] }]);
  });

  it('retains existing template declarations and matches server count and path length limits', () => {
    expect(goalWorkflowStepDraft({ title: 'Existing', acceptance: 'Review', requiredFiles: ['deliverable.md'] }).requiredFilesText)
      .toBe('deliverable.md');
    const tooMany = { ...emptyGoalWorkflowStepDraft(), requiredFilesText: Array.from({ length: 21 }, (_, index) => `file-${index}.txt`).join('\n') };
    const tooLong = { ...emptyGoalWorkflowStepDraft(), requiredFilesText: 'a'.repeat(241) };
    expect(goalWorkflowStepValidation(tooMany).requiredFiles).toContain('最多 20 个');
    expect(goalWorkflowStepValidation(tooLong).requiredFiles).toContain('最多 240 字');
  });

  it('keeps details with their criterion when reordered and requires completion after a criterion changes', () => {
    const step = { ...emptyGoalWorkflowStepDraft(), scenariosEnabled: true, title: '订单汇总', acceptance: '空输入\n正常汇总',
      scenarioDrafts: { 正常汇总: { input: '饮品 12 和 5', action: '计算', expected: '饮品 17' },
        空输入: { input: '空订单', action: '计算', expected: '显示无订单' } } };
    expect(goalWorkflowDraftScenariosValid(step)).toBe(true);
    expect(goalWorkflowPlanInput([step])[0].acceptanceScenarios.map(({ criterion, expected }) => [criterion, expected]))
      .toEqual([['空输入', '显示无订单'], ['正常汇总', '饮品 17']]);
    expect(goalWorkflowDraftScenariosValid({ ...step, acceptance: '非法金额\n正常汇总' })).toBe(false);
    expect(goalWorkflowDraftScenariosValid({ ...step, acceptance: '空输入\n空输入' })).toBe(false);
  });

  it('only confirms a saved plan matching its ordered steps, paths, scenarios and role guide', () => {
    const guide = teamRoleGuide('reviewer');
    const guided = goalWorkflowDraftWithRoleGuide({ ...emptyGoalWorkflowStepDraft(), title: '合成复核' }, guide);
    const criterion = guided.acceptance;
    const scenario = { input: '发布说明', action: '逐项核对', expected: '记录全部差异' };
    const draft = [{ ...guided, requiredFilesText: ' out/review.md\r\n', scenariosEnabled: true, scenarioDrafts: { [criterion]: scenario } }];
    const saved = { status: 'active', steps: [{ title: guided.title, acceptance: criterion, executionKind: 'local_text', requiredFiles: ['out/review.md'],
      status: 'dispatched', acceptanceItems: [{ criterion, scenario, roleGuide: guide }] }] };
    expect(savedGoalWorkflowMatchesDraft(saved, draft)).toBe(true);
    expect(savedGoalWorkflowMatchesDraft({ ...saved, status: 'child' }, draft)).toBe(false);
    expect(savedGoalWorkflowMatchesDraft(saved, [...draft, ...draft])).toBe(false);
    expect(savedGoalWorkflowMatchesDraft(saved, [{ ...draft[0], requiredFilesText: 'out/other.md' }])).toBe(false);
    expect(savedGoalWorkflowMatchesDraft(saved, [{ ...draft[0], scenariosEnabled: false }])).toBe(false);
    expect(savedGoalWorkflowMatchesDraft(saved, [{ ...draft[0], acceptanceRoleGuides: [] }])).toBe(false);
  });
});
