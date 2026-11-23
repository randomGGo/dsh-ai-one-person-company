import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HandoffComposer } from '../src/client/HandoffComposer.jsx';

describe('direct query composer entry', () => {
  const props = {
    cards: [{ id: 'card-one', title: '合成卡片', projectName: '合成项目', responsibleAgentId: 'agent-one' }],
    agents: [{ id: 'agent-one', name: '合成负责人', projectName: '合成项目', status: 'enabled' }],
    selectedCardId: 'card-one', goal: '这张卡片现在是什么情况？', busy: false,
    onGoalChange() {}, onCardChange() {}, onSubmit() {}, onSaveUnassigned() {}, onCancelDraft() {},
  };

  it('shows the separate explicitly-authorized query action only when supplied and displays its receipt inline', () => {
    const regular = renderToStaticMarkup(createElement(HandoffComposer, props));
    expect(regular).toContain('保存交办');
    expect(regular).not.toContain('向 Agent 提问');
    expect(regular).not.toContain('查看问答范围');
    const query = renderToStaticMarkup(createElement(HandoffComposer, {
      ...props, onDirectQuery() {}, queryReceipt: { goal: '旧问题', status: '已完成', summary: '合成答复' },
    }));
    expect(query).toContain('<details class="handoff-composer-query handoff-help"><summary>向 Agent 提问</summary>');
    expect(query.indexOf('保存交办')).toBeLessThan(query.indexOf('向 Agent 提问'));
    expect(query).toContain('保存问题');
    expect(query).toContain('当前问答记录：旧问题 · 已完成 · 合成答复');
    expect(query).toContain('此卡片的默认负责人：合成负责人');
    expect(query).toContain('只有你明确授权并启动后，Agent 才会回答');
  });

  it('shows selected-card context and preserves a separate card-change action', () => {
    const html = renderToStaticMarkup(createElement(HandoffComposer, { ...props, fixedCard: true }));
    expect(html).toContain('业务卡片：');
    expect(html).toContain('更换卡片');
    expect(html).not.toContain('关联业务卡片');
    expect(html).toContain('保存交办');
  });

  it('offers a question-only query with an explicitly selected enabled global agent and no card', () => {
    const question = renderToStaticMarkup(createElement(HandoffComposer, {
      ...props,
      selectedCardId: '',
      onDirectQuestion() {},
      directQuestionAgentId: 'global-agent',
      agents: [
        { id: 'global-agent', name: '合成全局回答者', projectName: null, status: 'enabled' },
        { id: 'disabled-global', name: '停用回答者', projectName: null, status: 'disabled' },
        { id: 'project-agent', name: '项目回答者', projectName: '其他项目', status: 'enabled' },
      ],
    }));
    expect(question).toContain('回答问题的 Agent');
    expect(question).toContain('合成全局回答者');
    expect(question).not.toContain('停用回答者');
    expect(question).not.toContain('项目回答者');
    expect(question).toContain('保存问题');
    expect(question).toContain('不读取业务卡片、指标或档案');
    expect(question.indexOf('保存为待归属')).toBeLessThan(question.indexOf('回答问题的 Agent'));
  });
});
