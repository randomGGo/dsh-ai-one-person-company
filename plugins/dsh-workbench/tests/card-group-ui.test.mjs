import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OverviewCardList } from '../src/client/WorkspacePages.jsx';
import { CardReferencesPanel } from '../src/client/CardReferencesPanel.jsx';

describe('card grouping and reference component rendering', () => {
  it('renders named groups and keeps unnamed cards distinct from a group literally called 未分组', () => {
    const cards = [
      { id: '1', title: '合成卡一', groupName: '<内容>', metrics: [] },
      { id: '2', title: '合成卡二', groupName: null, metrics: [] },
      { id: '3', title: '合成卡三', groupName: '未分组', metrics: [] },
    ];
    const html = renderToStaticMarkup(React.createElement(OverviewCardList, { cards, agents: [], handoffs: [], busy: false, query: '', onSelectCard() {}, onQueryChange() {}, executionStatus() {} }));
    expect(html.match(/class="overview-card-group"/g)).toHaveLength(3);
    expect(html).toContain('&lt;内容&gt;');
    for (const card of cards) expect(html).toContain(card.title);
  });

  it('initially folds references and does not read archive metadata or content during render', () => {
    const calls = [];
    const adapter = new Proxy({}, { get: (_, name) => () => calls.push(name) });
    const html = renderToStaticMarkup(React.createElement(CardReferencesPanel, { adapter, cardId: 'synthetic', busy: false, onAction() {}, onOpenArchive() {}, onDraftDirtyChange() {} }));
    expect(calls).toEqual([]);
    expect(html).toContain('<summary>资料引用</summary>');
    expect(html).not.toMatch(/<details[^>]*\sopen(?:=|>)/);
    expect(html).toContain('任务读取仍按其资料权限核验');
  });
});
