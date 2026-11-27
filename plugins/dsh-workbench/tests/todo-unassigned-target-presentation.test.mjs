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
    expect(html).toContain(`<strong class="unassigned-target-goal" tabindex="-1">${synthetic.goal}</strong>`);
    expect(html).toContain(synthetic.cardTitle);
    expect(html).toContain('创建交办后可以安排分工，任务仍需单独启动。');
    expect(html).toContain('aria-label="目标归属记录"><details><summary><b>安排已保存的目标</b><small> · 1 项待安排</small>');
    expect(html.indexOf('安排已保存的目标')).toBeLessThan(html.indexOf('任务跟进'));
    expect(html).not.toContain('还没有交办记录');
    expect(html).toContain(`aria-label="关联业务卡片：${synthetic.goal}"`);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>保存关联<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>创建交办<\/button>/);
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
