import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TaskWorkspaceBindingPanel } from '../src/client/TaskWorkspaceBindingPanel.jsx';

describe('task workspace binding panel', () => {
  it('starts collapsed without inspecting files or invoking an adapter', () => {
    const adapter = Object.fromEntries(['getTaskWorkspaceBinding', 'inspectTaskWorkspaceBinding',
      'previewTaskWorkspaceBinding', 'bindTaskWorkspace'].map((name) => [name, vi.fn()]));
    const html = renderToStaticMarkup(React.createElement(TaskWorkspaceBindingPanel, {
      adapter, handoffId: 'synthetic-task',
    }));
    expect(html).toContain('代码工作区与修改范围');
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(html).not.toContain('<input');
    for (const method of Object.values(adapter)) expect(method).not.toHaveBeenCalled();
  });

  it('does not eagerly request unavailable backend capabilities', () => {
    expect(() => renderToStaticMarkup(React.createElement(TaskWorkspaceBindingPanel, {
      adapter: {}, handoffId: 'synthetic-task',
    }))).not.toThrow();
  });
});
