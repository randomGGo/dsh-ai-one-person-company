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
  const useEffect = (effect, dependencies) => {
    const index = hooks.cursor++;
    const old = hooks.slots[index];
    if (!old || dependencies.some((value, i) => !Object.is(value, old.dependencies[i]))) {
      hooks.effects.push(() => { old?.cleanup?.(); hooks.slots[index] = { dependencies, cleanup: effect() }; });
    }
  };
  return { ...actual, useState, useRef, useEffect };
});
import { AgentTemplateCatalog } from '../src/client/AgentTemplateCatalog.jsx';

beforeEach(() => { hooks.slots = []; hooks.cursor = 0; hooks.effects = []; });
function render(props) {
  hooks.cursor = 0;
  const result = AgentTemplateCatalog(props);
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
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const fixture = () => ({
  api: { listAgentTemplates: vi.fn(async () => ({ items: [], nextAfterId: null })),
    previewAgentTemplate: vi.fn(), registerAgentTemplate: vi.fn() },
  profile: { name: '合成模板', description: '', instructions: '', deliverables: '', skills: [] },
  busy: false, onBusyChange: vi.fn(), onPreview: vi.fn(),
});
const item = { templateId: 'local:synthetic', version: 1, digest: 'a'.repeat(64),
  name: '合成模板', description: '仅测试', source: { kind: 'local' } };
async function loadOne(props) {
  props.api.listAgentTemplates.mockResolvedValue({ items: [item], nextAfterId: null });
  button(render(props), '刷新模板列表').props.onClick();
  await vi.waitFor(() => expect(props.onBusyChange).toHaveBeenLastCalledWith(false));
  return render(props);
}
function setKey(props) {
  const input = nodes(render(props)).find(node => node.type === 'input' && node.props.placeholder === '例如 software-review');
  expect(input).toBeDefined();
  input.props.onChange({ target: { value: 'synthetic' } });
  return render(props);
}

describe('Agent template controlled interaction regression', () => {
  it('delivers an active preview once but ignores a late preview after unmount', async () => {
    const props = fixture();
    const preview = { ...item, preset: { profile: props.profile } };
    props.api.previewAgentTemplate.mockResolvedValueOnce(preview);
    button(await loadOne(props), '预览模板').props.onClick();
    await vi.waitFor(() => expect(props.onPreview).toHaveBeenCalledExactlyOnceWith(props.profile, {
      kind: 'local', templateId: item.templateId, version: item.version, digest: item.digest,
    }));
    await vi.waitFor(() => expect(props.onBusyChange).toHaveBeenLastCalledWith(false));
    const late = deferred();
    props.api.previewAgentTemplate.mockReturnValueOnce(late.promise);
    button(render(props), '预览模板').props.onClick();
    expect(props.api.previewAgentTemplate).toHaveBeenLastCalledWith({ templateId: item.templateId, version: item.version, expectedDigest: item.digest });
    expect(props.onBusyChange).toHaveBeenLastCalledWith(true);
    for (const slot of hooks.slots) slot?.cleanup?.();
    expect(props.onBusyChange).toHaveBeenLastCalledWith(false);
    late.resolve(preview);
    await late.promise;
    await Promise.resolve();
    expect(props.onPreview).toHaveBeenCalledTimes(1);
    expect(props.api.registerAgentTemplate).not.toHaveBeenCalled();
  });

  it('deduplicates same-turn save clicks and reports durable success without an automatic refresh', async () => {
    const props = fixture(); const save = deferred();
    props.api.registerAgentTemplate.mockReturnValue(save.promise);
    const saveButton = button(setKey(props), '保存到模板库');
    expect(saveButton.props.disabled).toBe(false);
    saveButton.props.onClick(); saveButton.props.onClick();
    await vi.waitFor(() => expect(props.api.registerAgentTemplate).toHaveBeenCalledExactlyOnceWith({ templateId: 'local:synthetic', version: 1,
      preset: { schemaVersion: 1, type: 'agent-preset', profile: props.profile } }));
    expect(button(render(props), '保存到模板库').props.disabled).toBe(true);
    save.resolve({ templateId: 'local:synthetic', version: 1 });
    await vi.waitFor(() => expect(text(render(props))).toContain('已保存 local:synthetic v1'));
    expect(text(render(props))).toContain('同编号、同版本不可覆盖');
    expect(props.api.listAgentTemplates).not.toHaveBeenCalled();
    expect(props.onPreview).not.toHaveBeenCalled();
    expect(button(render(props), '保存到模板库').props.disabled).toBe(false);
  });

  it('labels an explicit refresh failure as a read error after successful saving, without repeating the save', async () => {
    const props = fixture();
    props.api.registerAgentTemplate.mockResolvedValue({ templateId: 'local:synthetic', version: 1 });
    button(setKey(props), '保存到模板库').props.onClick();
    await vi.waitFor(() => expect(text(render(props))).toContain('已保存 local:synthetic v1'));
    props.api.listAgentTemplates.mockRejectedValueOnce(new Error('synthetic-read-failure'));
    button(render(props), '刷新模板列表').props.onClick();
    await vi.waitFor(() => expect(nodes(render(props)).filter(node => node.props?.role === 'alert').map(text).join('')).toContain('读取模板失败，未改变已有预览或查询结果。'));
    expect(props.api.registerAgentTemplate).toHaveBeenCalledTimes(1);
    expect(props.api.listAgentTemplates).toHaveBeenCalledTimes(1);
    expect(props.onPreview).not.toHaveBeenCalled();
    expect(props.profile.name).toBe('合成模板');
    expect(text(render(props))).not.toContain('保存失败');
    expect(button(render(props), '刷新模板列表').props.disabled).toBe(false);
  });
});
