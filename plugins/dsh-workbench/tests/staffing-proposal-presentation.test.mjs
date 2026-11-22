import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { StaffingProposalPanel, StaffingProposalPreview } from '../src/client/StaffingProposalPanel.jsx';

const fixture = () => ({
  existingPeople: [{ name: '可用成员', status: 'enabled' }, { name: '停用成员', status: 'disabled' }],
  sourceGoal: '核对很长的需求'.repeat(40),
  selected: { name: '<script>不是脚本</script>', version: 3, rationale: '需要独立检查', unresolvedSkills: ['待核对技能'], gaps: ['缺少验证'] },
  profile: { instructions: '<img src=x onerror=alert(1)>只作文本' },
});
const render = (props = {}) => renderToStaticMarkup(React.createElement(StaffingProposalPreview, { preview: fixture(), ...props }));

describe('staffing advice presentation (not DSH visual acceptance)', () => {
  it('orders existing members before the goal and recommendation, retaining every authorization boundary', () => {
    const html = render();
    expect(html.indexOf('先看现有成员')).toBeLessThan(html.indexOf('要完成什么'));
    expect(html.indexOf('要完成什么')).toBeLessThan(html.indexOf('推荐模板'));
    expect(html).toContain('可用成员');
    expect(html).not.toContain('停用成员');
    for (const text of ['不会自动安装技能', '文字匹配不代表能完成任务', '仅打开可编辑草稿', '点击保存才添加成员', '不授予资料或执行权限']) expect(html).toContain(text);
    expect(html).toContain('button button-primary');
    expect(html).toContain('暂不采用');
  });

  it('keeps long content complete and escapes template instructions instead of interpreting markup', () => {
    const preview = fixture();
    const html = render({ preview });
    expect(html).toContain(preview.sourceGoal);
    expect(html).toContain('&lt;script&gt;不是脚本&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;只作文本');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<details><summary>查看职责与指令</summary>');
  });

  it('leaves confirmation and cancellation explicit and disabled while pending without side effects on render', () => {
    const onConfirm = vi.fn(), onClose = vi.fn();
    const html = render({ pending: true, onConfirm, onClose });
    const buttons = html.match(/<button\b[^>]*>/g);
    expect(buttons).toHaveLength(2);
    for (const button of buttons) { expect(button).toContain('type="button"'); expect(button).toContain('disabled=""'); }
    expect(onConfirm).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
    const busyHtml = render({ busy: true });
    expect(busyHtml.match(/<button\b[^>]*>/g)[0]).toContain('disabled=""');
  });

  it('shows useful empty detail values and never loads recommendations during server render', () => {
    const preview = fixture(); preview.existingPeople = []; preview.selected.unresolvedSkills = []; preview.selected.gaps = [];
    const html = render({ preview });
    expect(html).toContain('暂未找到文字匹配的可用成员');
    expect(html).toContain('待核对技能：无'); expect(html).toContain('尚未匹配的需求：无');
    const list = vi.fn();
    const panel = renderToStaticMarkup(React.createElement(StaffingProposalPanel, { api: { listStaffingProposals: list } }));
    expect(panel).toContain('aria-busy="false"'); expect(panel).toContain('查看待确认建议');
    expect(list).not.toHaveBeenCalled();
  });

  it('bounds the panel, wraps labels and actions, and does not clip content or scale type with the viewport', () => {
    const css = readFileSync(new URL('../src/client/interface.css', import.meta.url), 'utf8');
    const section = css.slice(css.indexOf('/* Staffing advice'), css.indexOf('/* End staffing advice. */'));
    expect(section).toContain('max-width: 960px'); expect(section).toContain('overflow-wrap: anywhere');
    expect(section).toContain('.staffing-proposal-row { display: flex; flex-wrap: wrap;');
    expect(section).toContain('.staffing-proposal-row > .button { flex: 0 0 auto;');
    expect(section).toContain('.staffing-proposal-actions { display: flex; flex-wrap: wrap;');
    expect(section).not.toMatch(/overflow:\s*hidden|font-size:|\d(?:vw|vh)/);
    expect(section.split('\n').filter(line => line.startsWith('.workbench')).every(line => line.includes('.staffing-proposal-'))).toBe(true);
  });
});
