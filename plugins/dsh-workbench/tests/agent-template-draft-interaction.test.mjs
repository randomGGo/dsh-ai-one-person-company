import { beforeEach, describe, expect, it, vi } from 'vitest';

// Controlled hook/event harness, not DOM or real DSH acceptance. Keep callbacks
// stable across renders, as React state setters supplied by the parent are stable.
const hooks = vi.hoisted(() => ({ slots: [], cursor: 0, effects: [] }));
vi.mock('react', async () => {
  const actual = await vi.importActual('react');
  const useState = initial => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[index], value => { hooks.slots[index] = typeof value === 'function' ? value(hooks.slots[index]) : value; }];
  };
  const useRef = initial => useState(() => ({ current: initial }))[0];
  const useId = () => useState(() => `synthetic-${hooks.cursor}`)[0];
  const useEffect = (effect, dependencies) => {
    const index = hooks.cursor++;
    const old = hooks.slots[index];
    if (!old || dependencies.some((value, i) => !Object.is(value, old.dependencies[i]))) {
      hooks.effects.push(() => { old?.cleanup?.(); hooks.slots[index] = { dependencies, cleanup: effect() }; });
    }
  };
  return { ...actual, useState, useRef, useId, useEffect };
});
import { AgentManagement } from '../src/client/AgentManagement.jsx';
import { AgentTemplateCatalog } from '../src/client/AgentTemplateCatalog.jsx';

beforeEach(() => { hooks.slots = []; hooks.cursor = 0; hooks.effects = []; });
function render(props) {
  hooks.cursor = 0;
  const result = AgentManagement(props);
  hooks.effects.splice(0).forEach(effect => effect());
  return result;
}
function nodes(value) {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object') return [];
  return [value, ...nodes(value.props?.children)];
}
function text(value) {
  if (Array.isArray(value)) return value.map(text).join('');
  if (value == null || typeof value === 'boolean') return '';
  return typeof value === 'object' ? text(value.props?.children) : String(value);
}
const button = (view, label) => {
  const matches = nodes(view).filter(node => node.type === 'button' && text(node) === label);
  expect(matches).toHaveLength(1);
  return matches[0];
};
const profile = { name: '合成模板', description: '仅测试', instructions: '整理结果', deliverables: '测试摘要', skills: [] };
function fixture() {
  const props = { agents: [], cards: [], draft: null, busy: false, previewHierarchy: true, onStartCreate: vi.fn(),
    onSave: vi.fn(), onCancel: vi.fn(), agentTemplateApi: {} };
  const initialView = render(props);
  expect(nodes(initialView).some(node => node.type === AgentTemplateCatalog)).toBe(false);
  expect(nodes(initialView).some(node => node.type === 'input' && node.props.type === 'file')).toBe(false);
  button(initialView, '新增 Agent').props.onClick();
  const catalog = nodes(render(props)).find(node => node.type === AgentTemplateCatalog);
  expect(catalog).toBeDefined();
  catalog.props.onPreview(profile);
  expect(preview(render(props))).toBeDefined();
  return props;
}
const preview = view => nodes(view).find(node => node.props?.['aria-label'] === 'Agent 配置包预览');

describe('Agent template preview to editable draft', () => {
  it('keeps a known good preview on invalid import and shows only the latest selected file', async () => {
    const props = fixture();
    const choose = (file) => nodes(render(props)).find(node => node.props?.accept === '.json,application/json')
      .props.onChange({ currentTarget: { files: [file], value: file.name } });
    const json = (name) => JSON.stringify({ schemaVersion: 1, type: 'agent-preset', profile: { ...profile, name } });
    await choose({ name: 'broken.json', size: 1, text: async () => '{' });
    expect(text(preview(render(props)))).toContain(profile.name);
    expect(text(preview(render(props)))).toContain('模板会带入名称、职责、交付要求、指令和技能名称');
    expect(text(preview(render(props)))).toContain('留在本机');
    expect(text(preview(render(props)))).toContain('模型是否可连接需单独确认');
    expect(text(preview(render(props)))).toContain('模板中的技能只有在本机找到后才可选择');
    const importDisclosure = nodes(render(props)).find(node => node.type === 'details' && text(node.props.children[0]) === '导入已有配置');
    expect(text(nodes(importDisclosure).find(node => node.props?.role === 'alert'))).toContain('上一次预览仍可使用');

    let resolveOlder;
    const older = choose({ name: 'older.json', size: 50, text: () => new Promise(resolve => { resolveOlder = resolve; }) });
    await Promise.resolve();
    expect(text(nodes(render(props)).find(node => node.props?.role === 'status'))).toContain('正在读取配置包');
    expect(button(preview(render(props)), '填入可编辑的 Agent 草稿').props.disabled).toBe(true);
    await choose({ name: 'newer.json', size: 50, text: async () => json('最新选择') });
    resolveOlder(json('过时选择'));
    await older;
    expect(text(preview(render(props)))).toContain('最新选择');
    expect(text(preview(render(props)))).not.toContain('过时选择');

    const input = nodes(render(props)).find(node => node.props?.accept === '.json,application/json');
    const focus = vi.fn();
    input.props.ref.current = { focus };
    let resolveStopped;
    const stopped = choose({ name: 'stopped.json', size: 60, text: () => new Promise(resolve => { resolveStopped = resolve; }) });
    await Promise.resolve();
    button(render(props), '停止等待读取').props.onClick();
    await stopped;
    resolveStopped(json('已停止的迟到选择'));
    expect(focus).toHaveBeenCalledOnce();
    expect(text(render(props))).toContain('已停止等待读取。上一次预览仍可使用。');
    expect(text(preview(render(props)))).toContain('最新选择');
    expect(text(preview(render(props)))).not.toContain('已停止的迟到选择');

    let resolveCollapsed;
    const collapsed = choose({ name: 'collapsed.json', size: 60, text: () => new Promise(resolve => { resolveCollapsed = resolve; }) });
    await Promise.resolve();
    const disclosure = nodes(render(props)).find(node => node.type === 'details' && text(node.props.children[0]) === '导入已有配置');
    disclosure.props.children[0].props.onClick({ currentTarget: { parentElement: { open: true } } });
    await collapsed;
    resolveCollapsed(json('折叠后迟到的选择'));
    expect(focus).toHaveBeenCalledOnce();
    expect(button(preview(render(props)), '填入可编辑的 Agent 草稿').props.disabled).toBe(false);
    expect(text(preview(render(props)))).toContain('最新选择');
    expect(text(preview(render(props)))).not.toContain('折叠后迟到的选择');
    expect(props.onStartCreate).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('exposes host-enabled public skill preview only inside the creation tools, with safety copy', () => {
    const props = { agents: [], cards: [], draft: null, busy: false, previewHierarchy: true, onStartCreate: vi.fn() };
    button(render(props), '新增 Agent').props.onClick();
    expect(text(render(props))).not.toContain('查看公开技能（来自 GitHub）');
    props.onPreviewPublicSkillSource = async () => ({});
    const view = render(props);
    expect(text(view)).toContain('查看公开技能（来自 GitHub）');
    expect(text(view)).toContain('不可信数据');
    expect(text(view)).toContain('预览不会执行脚本或授予工具、资料权限');
  });
  it('retains the preview after a declined draft and clears it only when a draft opens', () => {
    const props = fixture();
    props.onStartCreate.mockReturnValueOnce(false).mockReturnValueOnce(true);
    button(preview(render(props)), '填入可编辑的 Agent 草稿').props.onClick();
    expect(props.onStartCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: profile.name, description: profile.description, instructions: profile.instructions,
    }));
    expect(text(preview(render(props)))).toContain(profile.name);
    expect(props.onSave).not.toHaveBeenCalled();
    button(preview(render(props)), '填入可编辑的 Agent 草稿').props.onClick();
    expect(props.onStartCreate).toHaveBeenCalledTimes(2);
    expect(props.onStartCreate.mock.calls[1][0]).toEqual(props.onStartCreate.mock.calls[0][0]);
    expect(preview(render(props))).toBeUndefined();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('opens the actual skill catalogue and returns to manual draft selection', () => {
    const props = fixture();
    props.onSavePosition = vi.fn();
    props.onSaveSkill = vi.fn();
    const matched = { id: 'local-matched', name: '已有技能' };
    const added = { id: 'local-added', name: '稍后补选技能' };
    const ambiguous = { id: 'local-ambiguous', name: '重名技能' };
    props.organizationCatalog = { positions: [], skills: [matched, ambiguous, { ...ambiguous, id: 'local-ambiguous-2' }] };
    nodes(render(props)).find(node => node.type === AgentTemplateCatalog).props.onPreview(
      { ...profile, description: '模板职责原文', skills: [matched.name, added.name, ambiguous.name] },
      { kind: 'file', filename: 'synthetic.json' },
    );
    props.onStartCreate.mockReturnValue(true);
    button(preview(render(props)), '填入可编辑的 Agent 草稿').props.onClick();
    const [created] = props.onStartCreate.mock.calls[0];
    expect(created.skillIds).toEqual([matched.id]);
    expect(created.description).toBe('模板职责原文');
    props.draft = { ...created, id: null };
    const review = view => nodes(view).find(node => node.props?.['aria-label'] === '配置包草稿核对');
    const view = render(props);
    expect(text(review(view))).toContain('配置包引用 3 项技能，已选 1 项。');
    expect(text(review(view))).toContain('未选择：稍后补选技能、重名技能');

    const skillTarget = { focus: vi.fn(), scrollIntoView: vi.fn() };
    const catalog = { open: false, querySelector: vi.fn(() => skillTarget) };
    const catalogDetails = nodes(view).find(node => node.props?.className === 'agent-organization-catalog');
    catalogDetails.props.ref.current = catalog;
    button(review(view), '前往技能目录').props.onClick();
    expect(catalog.open).toBe(true);
    expect(catalog.querySelector).toHaveBeenCalledWith('[aria-label="技能配置"] h4');
    expect(skillTarget.focus).toHaveBeenCalledOnce();
    expect(skillTarget.scrollIntoView).toHaveBeenCalledOnce();

    const organization = { open: false, querySelector: vi.fn(() => skillTarget) };
    const editor = nodes(render(props)).find(node => node.props?.className === 'agent-management-editor');
    editor.props.ref.current = { querySelector: () => organization };
    button(review(view), '核对技能').props.onClick();
    expect(organization.open).toBe(true);
    expect(organization.querySelector).toHaveBeenLastCalledWith('.agent-profile-skills');
    const skillSection = nodes(render(props)).find(node => node.props?.['aria-label'] === '技能配置');
    expect(skillSection.props.children[0].props.tabIndex).toBe(-1);
    button(skillSection, '返回草稿技能选择').props.onClick();
    expect(organization.open).toBe(true);
    expect(organization.querySelector).toHaveBeenCalledWith('.agent-profile-skills');
    expect(props.draft.description).toBe('模板职责原文');
    expect(props.draft.instructions).toBe(profile.instructions);

    props.organizationCatalog = { positions: [], skills: [matched, added, ambiguous, { ...ambiguous, id: 'local-ambiguous-2' }] };
    expect(text(review(render(props)))).toContain('未选择：稍后补选技能、重名技能');
    props.draft = { ...props.draft, skillIds: [matched.id, added.id] };
    expect(text(review(render(props)))).toContain('配置包引用 3 项技能，已选 2 项。');
    expect(text(review(render(props)))).toContain('未选择：重名技能');
    props.organizationCatalog = { positions: [], skills: [matched, { ...added, catalog: { status: 'disabled' } }, ambiguous, { ...ambiguous, id: 'local-ambiguous-2' }] };
    expect(text(review(render(props)))).toContain('未选择：稍后补选技能、重名技能');
    props.draft = { ...props.draft, skillIds: [] };
    expect(text(review(render(props)))).toContain('配置包引用 3 项技能，已选 0 项。');
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('dismisses a preview without opening, saving, or cancelling an editor draft', () => {
    const props = fixture();
    button(preview(render(props)), '取消预览').props.onClick();
    expect(preview(render(props))).toBeUndefined();
    expect(props.onStartCreate).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it('opens a text-only draft from files and catalogue templates when local skill matches exceed the limit', async () => {
    const props = fixture();
    props.onStartCreate.mockReturnValue(true);
    const skills = Array.from({ length: 13 }, (_, index) => ({ id: `skill-${index}`, name: `技能 ${index}` }));
    const oversized = { ...profile, skills: skills.map(({ name }) => name) };
    props.organizationCatalog = { positions: [], skills };
    let view = render(props);
    nodes(view).find(node => node.type === AgentTemplateCatalog).props.onPreview(oversized,
      { kind: 'local', templateId: 'local:synthetic', version: 2 });
    let selected = preview(render(props));
    expect(text(selected)).toContain('匹配到的技能超过 12 项');
    expect(button(selected, '填入草稿，手动选技能').props.disabled).toBe(false);
    button(selected, '填入草稿，手动选技能').props.onClick();
    expect(props.onStartCreate).toHaveBeenNthCalledWith(1, expect.objectContaining({
      name: profile.name, description: profile.description, deliverables: profile.deliverables,
      instructions: profile.instructions, skillIds: [], archiveGrants: [],
    }));

    button(render(props), '新增 Agent').props.onClick();
    view = render(props);
    const input = nodes(view).find(node => node.type === 'input' && node.props.accept === '.json,application/json');
    const file = { name: 'synthetic.json', size: 1000, text: async () => JSON.stringify({
      schemaVersion: 1, type: 'agent-preset', profile: oversized,
    }) };
    await input.props.onChange({ currentTarget: { files: [file], value: 'synthetic.json' } });
    selected = preview(render(props));
    expect(nodes(selected).find(node => node.props?.origin?.kind === 'file')?.props.origin.filename).toBe(file.name);
    expect(button(selected, '填入草稿，手动选技能').props.disabled).toBe(false);
    button(selected, '填入草稿，手动选技能').props.onClick();
    expect(props.onStartCreate).toHaveBeenNthCalledWith(2, props.onStartCreate.mock.calls[0][0]);

    props.draft = { ...props.onStartCreate.mock.calls[1][0], id: null };
    view = render(props);
    expect(text(view)).toContain('配置包引用 13 项技能，已选 0 项。');
    expect(button(view, '核对技能')).toBeDefined();
    expect(props.onSave).not.toHaveBeenCalled();
  });
});
