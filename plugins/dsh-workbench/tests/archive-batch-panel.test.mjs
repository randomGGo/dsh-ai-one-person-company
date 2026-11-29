import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ArchiveBatchPanel } from '../src/client/ArchiveBatchPanel.jsx';

describe('archive batch panel', () => {
  it('starts collapsed and does not read archive receipts until opened', () => {
    const adapter = { getArchiveBatchState: vi.fn() };
    const html = renderToStaticMarkup(React.createElement(ArchiveBatchPanel, { adapter, bindingId: 'sample-binding' }));
    expect(html).toContain('旧档批量迁移与多文件写回');
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(adapter.getArchiveBatchState).not.toHaveBeenCalled();
  });

  it('does not render for an unbound archive', () => {
    const html = renderToStaticMarkup(React.createElement(ArchiveBatchPanel, { adapter: {}, bindingId: null }));
    expect(html).toBe('');
  });
});
