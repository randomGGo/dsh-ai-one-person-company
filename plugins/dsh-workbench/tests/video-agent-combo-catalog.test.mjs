import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';
import { VideoAgentComboCatalog } from '../src/client/VideoAgentComboCatalog.jsx';

test('video combo catalog presents one project-bound four-role entry and incomplete team action', () => {
  const markup = renderToStaticMarkup(React.createElement(VideoAgentComboCatalog, {
    enabled: true,
    team: [
      { role: 'director', name: '剪辑统筹', status: 'enabled' },
      { role: 'footage', name: '素材整理', status: 'enabled' },
    ],
    onEnable: () => {},
  }));
  assert.equal((markup.match(/aria-label="视频剪辑组合 Agent"/g) ?? []).length, 1);
  assert.match(markup, /剪辑统筹：剪辑统筹 · 在岗/);
  assert.match(markup, /视频剪辑：未开通 · 缺少成员/);
  assert.match(markup, /重新核对并补齐团队/);
});

test('video combo catalog reports all roles as enabled when project team is complete', () => {
  const team = ['director', 'footage', 'editor', 'contentReviewer']
    .map(role => ({ role, name: role, status: 'enabled' }));
  const markup = renderToStaticMarkup(React.createElement(VideoAgentComboCatalog, { enabled: true, team }));
  assert.match(markup, /剪辑统筹：director · 在岗/);
  assert.match(markup, /内容审核：contentReviewer · 在岗/);
  assert.match(markup, /disabled=""/);
});
