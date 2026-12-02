import { describe, expect, it } from 'vitest';
import { businessWorkflowTemplateForGoal } from '../../plugins/dsh-workbench/src/shared/business-workflow-templates.mjs';
import { emptyGoalWorkflowStepDraft, goalWorkflowStepValidation } from '../../plugins/dsh-workbench/src/client/goal-workflow-plan-draft.mjs';

describe('business workflow templates', () => {
  it('suggests the installation guide only for an explicit guide-writing goal', () => {
    const template = businessWorkflowTemplateForGoal('为新员工编写软件安装指南');

    expect(template).toMatchObject({ kind: 'business', templateId: 'installation-guide', title: '安装指南' });
    expect(template.steps).toHaveLength(4);
    expect(template.steps.map(({ recommendedRole }) => recommendedRole)).toEqual([
      '业务负责人', '安装执行者', '独立复核者', '项目负责人',
    ]);
    expect(template.steps[2].acceptance).toContain('独立复核者');
    expect(template.steps[3].acceptance).toContain('用户验收入口');
    expect(template.steps.every((step) => typeof step.title === 'string' && typeof step.acceptance === 'string')).toBe(true);
    expect(template.steps.every((step) => Object.values(goalWorkflowStepValidation({ ...emptyGoalWorkflowStepDraft(), ...step }))
      .every((issue) => !issue))).toBe(true);
    expect(template).not.toHaveProperty('permissions');
    expect(template).not.toHaveProperty('dispatch');

    template.steps[0].title = '本次草稿修改';
    expect(businessWorkflowTemplateForGoal('为新员工编写软件安装指南').steps[0].title).toBe('确认安装对象与适用环境');
  });

  it('does not suggest the template for general installs, questions, or research', () => {
    expect(businessWorkflowTemplateForGoal('安装这个软件')).toBeNull();
    expect(businessWorkflowTemplateForGoal('安装指南怎么写？')).toBeNull();
    expect(businessWorkflowTemplateForGoal('调研安装指南方案')).toBeNull();
    expect(businessWorkflowTemplateForGoal('为新员工编写软件安装指南' + '很长'.repeat(251))).toBeNull();
    expect(businessWorkflowTemplateForGoal(null)).toBeNull();
  });
});
