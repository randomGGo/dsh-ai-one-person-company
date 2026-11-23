import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentTemplateCatalog } from '../src/client/AgentTemplateCatalog.jsx';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';

const render = (props = {}) => renderToStaticMarkup(React.createElement(AgentTemplateCatalog, { busy: false, ...props }));

const templateSectionStart = '/* Template browsing:';
const templateSectionEnd = '/* End template browsing. */';
function templateBrowsingSection(css) {
  const start = css.indexOf(templateSectionStart), end = css.indexOf(templateSectionEnd);
  if (start < 0 || end <= start || css.indexOf(templateSectionStart, start + 1) !== -1
    || css.indexOf(templateSectionEnd, end + 1) !== -1) throw new Error('template-css-section-boundary-invalid');
  return css.slice(start, end);
}
function assertTemplateBrowsingContract(css) {
  const section = templateBrowsingSection(css);
  expect(section).toContain('.agent-template-catalog { box-sizing: border-box; width: 100%; max-width: 960px; min-width: 0; }');
  expect(section).toContain('.agent-template-search { display: flex; flex-wrap: wrap;');
  expect(section).toContain('.agent-template-query { flex: 1 1 260px; min-width: 0; }');
  expect(section).toContain('.agent-template-source { flex: 0 1 180px; min-width: 0; }');
  expect(section).toContain('.agent-template-result { box-sizing: border-box; flex-wrap: wrap;');
  expect(section).not.toMatch(/font-size:|height:|overflow:\s*hidden/);
  expect(section.split('\n').filter((line) => line.startsWith('.workbench')).every((line) => line.includes('.agent-template-'))).toBe(true);
}

describe('template browsing presentation (not browser geometry)', () => {
  it('keeps a short primary workflow and visible permission boundary with accessible per-template actions', () => {
    const html = render();
    expect(html).toContain('选一个模板，预览后可修改，再保存为 AI 成员。');
    expect(html).toContain('不会新增成员、授予权限或启动任务');
    for (const { preset } of BUILTIN_AGENT_PRESETS) {
      expect(html).toContain(`aria-label="预览模板：${preset.profile.name}"`);
      expect(html).toContain(preset.profile.description);
    }
  });

  it('starts advanced saving collapsed while retaining identity and version warnings and the current preview', () => {
    const profile = { ...BUILTIN_AGENT_PRESETS[0].preset.profile, name: '我的修改 <保留>' };
    const html = render({ profile, api: { registerAgentTemplate() { throw new Error('must not save on render'); } } });
    expect(html).toContain('<details class="agent-template-save"><summary>保存为我的模板（可选）</summary>');
    expect(html).toContain('我的修改 &lt;保留&gt;');
    expect(html).toContain('不保存成员身份、模型、工作区或权限');
    expect(html).toContain('同编号、同版本不能覆盖');
    expect(html).toContain('旧版和已有成员不变');
    expect(render({ api: { registerAgentTemplate() {} } })).not.toContain('class="agent-template-save"');
  });

  it('keeps labeled search controls and disables every action during a pending parent operation', () => {
    const never = () => { throw new Error('no API calls during render'); };
    const html = render({ busy: true, profile: BUILTIN_AGENT_PRESETS[0].preset.profile,
      api: { listAgentTemplates: never, previewAgentTemplate: never, registerAgentTemplate: never } });
    expect(html).toContain('aria-label="查找 Agent 模板"');
    expect(html).toContain('class="agent-template-query"');
    expect(html).toContain('class="agent-template-source"');
    for (const tag of html.match(/<(?:button|input|select)\b[^>]*>/g)) expect(tag).toContain('disabled=""');
    expect(html).toContain('button button-primary');
  });

  it('scopes wrapping and box sizing to template controls without changing unrelated forms or fixed font sizing', () => {
    const css = readFileSync(new URL('../src/client/interface.css', import.meta.url), 'utf8');
    assertTemplateBrowsingContract(css);
  });

  it('ignores appended unrelated CSS without treating it as part of the template contract', () => {
    const css = readFileSync(new URL('../src/client/interface.css', import.meta.url), 'utf8');
    const withUnrelatedTail = `${css}\n/* Independent feature. */\n.workbench .unrelated-panel { font-size: 18px; height: 40px; overflow: hidden; }\n`;
    expect(templateBrowsingSection(withUnrelatedTail)).toBe(templateBrowsingSection(css));
    assertTemplateBrowsingContract(withUnrelatedTail);
  });

  it('fails closed when section boundaries are missing, repeated, or reversed', () => {
    const css = readFileSync(new URL('../src/client/interface.css', import.meta.url), 'utf8');
    for (const invalid of [css.replace(templateSectionStart, '/* Different section:'),
      css.replace(templateSectionEnd, ''), css + templateSectionEnd, css + templateSectionStart,
      templateSectionEnd + css.replace(templateSectionEnd, '')]) {
      expect(() => templateBrowsingSection(invalid)).toThrow('template-css-section-boundary-invalid');
    }
  });

  it('still rejects unrelated selectors and fixed sizing or clipping inside the template section', () => {
    const css = readFileSync(new URL('../src/client/interface.css', import.meta.url), 'utf8');
    for (const rule of ['.workbench input { color: red; }',
      '.workbench .agent-template-query { font-size: 18px; }',
      '.workbench .agent-template-query { height: 40px; }',
      '.workbench .agent-template-result { overflow: hidden; }']) {
      expect(() => assertTemplateBrowsingContract(css.replace(templateSectionEnd, `${rule}\n${templateSectionEnd}`))).toThrow();
    }
  });
});
