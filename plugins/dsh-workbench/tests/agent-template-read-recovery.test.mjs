import { beforeEach, describe, expect, it, vi } from 'vitest';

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

beforeEach(() => {
  hooks.slots = [];
  hooks.cursor = 0;
  hooks.effects = [];
  vi.useRealTimers();
});

const render = props => {
  hooks.cursor = 0;
  const view = AgentTemplateCatalog(props);
  hooks.effects.splice(0).forEach(effect => effect());
  return view;
};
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
  const result = nodes(view).filter(node => node.type === 'button' && text(node) === label);
  expect(result).toHaveLength(1);
  return result[0];
};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const profile = { name: '合成模板', description: '测试说明', instructions: '测试指令', deliverables: '测试交付', skills: [] };
const item = { templateId: 'local:synthetic', version: 1, digest: 'a'.repeat(64), name: profile.name,
  description: profile.description, source: { kind: 'local' } };
function fixture() {
  return { api: { listAgentTemplates: vi.fn(async () => ({ items: [item], nextAfterId: null })),
    listAgentTemplateVersions: vi.fn(async () => []), previewAgentTemplate: vi.fn(), registerAgentTemplate: vi.fn(), getAgentTemplate: vi.fn() },
    profile, busy: false, onBusyChange: vi.fn(), onPreview: vi.fn() };
}
async function loadCatalog(props) {
  button(render(props), '刷新模板列表').props.onClick();
  await vi.waitFor(() => expect(props.onBusyChange).toHaveBeenLastCalledWith(false));
  return render(props);
}
async function timeout() {
  await vi.advanceTimersByTimeAsync(15_001);
  vi.useRealTimers();
}

describe('Agent template read recovery', () => {
  it('ends a stalled list read, keeps the last result and retries the current filter', async () => {
    const props = fixture();
    await loadCatalog(props);
    const stalled = deferred();
    props.api.listAgentTemplates.mockReturnValueOnce(stalled.promise);
    vi.useFakeTimers();
    button(render(props), '刷新模板列表').props.onClick();
    await timeout();
    let view = render(props);
    expect(nodes(view).find(node => node.props?.role === 'alert')?.props.children).toContain('读取模板超过 15 秒');
    expect(button(view, '预览模板').props.disabled).toBe(false);
    expect(props.onBusyChange).toHaveBeenLastCalledWith(false);
    expect(text(view)).toContain(profile.name);
    props.api.listAgentTemplates.mockResolvedValueOnce({ items: [], nextAfterId: null });
    button(view, '刷新模板列表').props.onClick();
    await vi.waitFor(() => expect(text(render(props))).toContain('没有找到匹配的模板'));
    stalled.resolve({ items: [], nextAfterId: null });
    await stalled.promise;
    expect(text(render(props))).toContain('没有找到匹配的模板');
  });

  it('keeps template rows after stalled version history and allows retry', async () => {
    const props = fixture();
    await loadCatalog(props);
    const stalled = deferred();
    props.api.listAgentTemplateVersions.mockReturnValueOnce(stalled.promise);
    vi.useFakeTimers();
    button(render(props), '版本记录').props.onClick();
    await timeout();
    let view = render(props);
    expect(nodes(view).find(node => node.props?.role === 'alert')?.props.children).toContain('读取模板版本记录超过 15 秒');
    expect(text(view)).toContain(profile.name);
    props.api.listAgentTemplateVersions.mockResolvedValueOnce({ items: [{ version: 1, digest: item.digest }], nextBeforeVersion: null });
    button(view, '版本记录').props.onClick();
    await vi.waitFor(() => expect(text(render(props))).toContain('预览 v1'));
    expect(props.onBusyChange).toHaveBeenLastCalledWith(false);
    stalled.resolve([]);
    await stalled.promise;
  });

  it('does not accept a late preview after timeout and retries the same selected template', async () => {
    const props = fixture();
    await loadCatalog(props);
    const stalled = deferred();
    props.api.previewAgentTemplate.mockReturnValueOnce(stalled.promise);
    vi.useFakeTimers();
    button(render(props), '预览模板').props.onClick();
    await timeout();
    const view = render(props);
    expect(nodes(view).find(node => node.props?.role === 'alert')?.props.children).toContain('读取模板预览超过 15 秒');
    expect(props.onPreview).not.toHaveBeenCalled();
    expect(button(view, '预览模板').props.disabled).toBe(false);
    props.api.previewAgentTemplate.mockResolvedValueOnce({ ...item, preset: { profile } });
    button(view, '预览模板').props.onClick();
    await vi.waitFor(() => expect(props.onPreview).toHaveBeenCalledExactlyOnceWith(profile, {
      kind: 'local', templateId: item.templateId, version: item.version, digest: item.digest,
    }));
    stalled.resolve({ ...item, preset: { profile: { ...profile, name: '迟到模板' } } });
    await stalled.promise;
    expect(props.onPreview).toHaveBeenCalledTimes(1);
  });

  it('releases an uncertain save and checks the exact original template without submitting again', async () => {
    const props = fixture();
    const stalled = deferred();
    props.api.registerAgentTemplate.mockReturnValueOnce(stalled.promise);
    const key = nodes(render(props)).find(node => node.props?.placeholder === '例如 software-review');
    key.props.onChange({ target: { value: 'synthetic' } });
    vi.useFakeTimers();
    button(render(props), '保存到模板库').props.onClick();
    await timeout();
    const [input] = props.api.registerAgentTemplate.mock.calls[0];
    expect(props.onBusyChange).toHaveBeenLastCalledWith(false);
    expect(text(render(props))).toContain('保存结果待核对');
    props.profile = { ...profile, name: '预览的新配置' };
    props.api.getAgentTemplate.mockResolvedValueOnce({ templateId: input.templateId, version: 2, preset: input.preset });
    button(render(props), '核对模板保存').props.onClick();
    await vi.waitFor(() => expect(text(render(props))).toContain('读回的版本无法核对'));
    props.api.getAgentTemplate.mockResolvedValueOnce({ templateId: input.templateId, version: input.version, preset: input.preset });
    button(render(props), '核对模板保存').props.onClick();
    await vi.waitFor(() => expect(text(render(props))).toContain('已核对 local:synthetic v1'));
    expect(props.api.getAgentTemplate).toHaveBeenCalledWith({ templateId: 'local:synthetic', version: 1 });
    expect(props.api.registerAgentTemplate).toHaveBeenCalledTimes(1);
    stalled.resolve({ templateId: input.templateId, version: input.version });
    await stalled.promise;
    expect(text(render(props))).toContain('已核对 local:synthetic v1');
  });

  it('retries only the original content after checking a missing saved version', async () => {
    const props = fixture();
    const stalled = deferred();
    props.api.registerAgentTemplate.mockReturnValueOnce(stalled.promise);
    const key = nodes(render(props)).find(node => node.props?.placeholder === '例如 software-review');
    key.props.onChange({ target: { value: 'synthetic' } });
    vi.useFakeTimers();
    button(render(props), '保存到模板库').props.onClick();
    await timeout();
    const [input] = props.api.registerAgentTemplate.mock.calls[0];
    props.profile = { ...profile, instructions: '其他预览的指令' };
    props.api.getAgentTemplate.mockRejectedValueOnce(new Error('agent-template-version-not-found'));
    button(render(props), '核对模板保存').props.onClick();
    await vi.waitFor(() => expect(text(render(props))).toContain('暂未查到 local:synthetic v1'));
    props.api.registerAgentTemplate.mockResolvedValueOnce({ templateId: input.templateId, version: input.version });
    button(render(props), '重试原保存').props.onClick();
    await vi.waitFor(() => expect(text(render(props))).toContain('已保存 local:synthetic v1'));
    expect(props.api.registerAgentTemplate.mock.calls).toEqual([[input], [input]]);
    stalled.resolve({ templateId: input.templateId, version: input.version });
  });
});
