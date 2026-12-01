import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const synthetic = vi.hoisted(() => ({
  goal: '待核对的长目标' + 'A'.repeat(220),
  cardTitle: '备用卡片' + 'B'.repeat(120),
}));

// Render the real pending section with a synthetic workspace. Effects and
// browser layout are not part of this test.
vi.mock('react', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, useState(initial) {
    return actual.useState(() => {
      const value = typeof initial === 'function' ? initial() : initial;
      if (value === 'overview') return 'todo';
      if (value && Array.isArray(value.unassignedTargets) && Array.isArray(value.handoffs) && Array.isArray(value.cards)) {
        return { ...value, cards: [{ id: 'synthetic-card', title: synthetic.cardTitle }], unassignedTargetHandoffCapability: true,
          unassignedTargets: [{ id: 'synthetic-target', goal: synthetic.goal, cardId: null }] };
      }
      return value;
    });
  } };
});
import { Workbench } from '../src/client/Workbench.jsx';

const css = fs.readFileSync(new URL('../src/client/workbench.css', import.meta.url), 'utf8');
function rule(selector) {
  const start = css.indexOf(selector + ' {');
  expect(start).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('}', start));
}

describe('待办目标归属展示', () => {
  it('keeps long synthetic text and does not imply automatic execution', () => {
    const html = renderToStaticMarkup(React.createElement(Workbench, { adapter: {} }));
    const pendingGoals = html.match(/<section[^>]*aria-label="目标归属记录"[^>]*>.*?<\/section>/)?.[0];
    expect(pendingGoals).toContain('<summary><b>待安排</b> <small>1 项</small></summary>');
    expect(pendingGoals).toContain(`<strong>${synthetic.goal}</strong><span>继续安排</span>`);
    expect(pendingGoals.match(/<button\b/g)).toHaveLength(1);
    expect(pendingGoals).not.toMatch(/创建交办|开始执行|关联业务卡片/);
    expect(html.indexOf(pendingGoals)).toBeLessThan(html.indexOf('任务跟进'));
    expect(html).not.toContain('还没有交办记录');
  });

  it('sets a single local scroll, wraps long copy and stacks select inside the narrow layout', () => {
    expect(rule('.workbench .todo-unassigned-targets')).toMatch(/max-width: 960px;.*overflow-y: auto/);
    expect(rule('.workbench .unassigned-targets ul')).not.toMatch(/overflow|max-height/);
    expect(rule('.workbench .unassigned-target-copy > *')).toContain('overflow-wrap: anywhere');
    expect(rule('.workbench .unassigned-target-controls > .button')).toContain('flex: 0 0 auto');
    expect(css).toMatch(/@media \(max-width: 620px\) \{\s*\.workbench \.unassigned-target-controls > label \{ display: grid; grid-template-columns: minmax\(0, 1fr\);/);
    expect(rule('.workbench .unassigned-target-controls :is(select, button):focus-visible')).toContain('outline: 2px solid');
  });
});
