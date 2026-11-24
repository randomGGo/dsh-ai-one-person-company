import { describe, expect, it } from 'vitest';
import {
  emptyGoalWorkflowStepDraft,
  goalWorkflowPlanInput,
  goalWorkflowStepValidation,
} from '../../plugins/dsh-workbench/src/client/goal-workflow-plan-draft.mjs';

describe('goal workflow plan field validation', () => {
  it('accepts the release-note example and keeps the plan non-executing', () => {
    const step = {
      ...emptyGoalWorkflowStepDraft(),
      title: '核对发布说明并交付两份文件',
      acceptance: '发布版本号与发布日期一致\n下载链接可打开',
      requiredFilesText: 'release/README.md\nrelease/CHANGELOG.md',
    };

    expect(Object.values(goalWorkflowStepValidation(step)).every((issue) => !issue)).toBe(true);
    expect(goalWorkflowPlanInput([step])).toEqual([{
      title: step.title,
      acceptance: step.acceptance,
      executionKind: 'local_text',
      requiredFiles: ['release/README.md', 'release/CHANGELOG.md'],
    }]);
  });

  it('reports missing required fields on their own fields', () => {
    const issues = goalWorkflowStepValidation(emptyGoalWorkflowStepDraft());

    expect(issues.title).toMatch('任务标题');
    expect(issues.acceptance).toMatch('验收标准');
    expect(issues.requiredFiles).toBe('');
  });

  it('reports combined child-goal length and acceptance-item overflow', () => {
    const step = {
      ...emptyGoalWorkflowStepDraft(),
      title: '核对发布说明',
      acceptance: Array.from({ length: 21 }, (_, index) => `检查项 ${index + 1}`).join('\n') + `\n${'长'.repeat(500)}`,
    };
    const issues = goalWorkflowStepValidation(step);

    expect(issues.acceptanceCount).toMatch('最多 20 项');
    expect(issues.childGoalLength).toMatch(/子任务目标超出 [1-9]\d* 字，请缩短标题或验收标准/);
  });

  it('reports the over-limit required-file line or count', () => {
    const tooMany = { ...emptyGoalWorkflowStepDraft(), requiredFilesText: Array.from({ length: 21 }, (_, i) => `out/${i}.md`).join('\n') };
    const tooLong = { ...emptyGoalWorkflowStepDraft(), requiredFilesText: `out/${'x'.repeat(240)}.md` };

    expect(goalWorkflowStepValidation(tooMany).requiredFiles).toMatch('最多 20 个');
    expect(goalWorkflowStepValidation(tooLong).requiredFiles).toMatch('最多 240 字');
  });
});
