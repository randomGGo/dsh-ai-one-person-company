import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VideoEditingPage } from '../src/client/VideoEditingPage.jsx';
import { assessVideoEditingReadiness, videoMp4DeliveryForHandoff } from '../src/shared/video-editing-readiness.mjs';

const projectName = '合成视频项目';
const handoffId = 'task-video-1';
const sourcePaths = ['D:/synthetic/source.mp4'];
const outputDirectory = 'D:/synthetic/output';
const agents = [
  { id: 'director', projectName, status: 'enabled', roleLabel: '导演' },
  { id: 'footage', projectName, status: 'enabled', roleLabel: '素材整理' },
  { id: 'editor', projectName, status: 'enabled', roleLabel: '视频剪辑' },
  { id: 'reviewer', projectName, status: 'enabled', roleLabel: '内容审核' },
];
const tool = { id: 'local-video-renderer', available: true, inputMimeTypes: ['video/mp4'], outputMimeTypes: ['video/mp4'] };
const authorization = { handoffId, projectName, readPaths: sourcePaths, writeDirectory: outputDirectory };

describe('video editing readiness', () => {
  it('reuses enabled project roles and requires a task-bound tool and exact media scope', () => {
    expect(assessVideoEditingReadiness({ projectName, handoffId, agents, tool, authorization, sourcePaths, outputDirectory }))
      .toMatchObject({ status: 'provisioned', missingRoles: [], toolReady: true, blockers: [] });
  });

  it('returns actionable blockers when a role, renderer, or task permission is missing', () => {
    const result = assessVideoEditingReadiness({
      projectName, handoffId, agents: agents.slice(0, 3), tool: null,
      authorization: { ...authorization, handoffId: 'another-task', readPaths: [], writeDirectory: null },
      sourcePaths, outputDirectory,
    });
    expect(result.status).toBe('blocked');
    expect(result.missingRoles).toEqual(['contentReviewer']);
    expect(result.blockers.map((item) => item.key)).toEqual([
      'missing-role', 'video-tool-unavailable', 'task-permission-mismatch',
      'source-permission-missing', 'output-permission-missing',
    ]);
  });
});

describe('MP4 delivery for the original task', () => {
  const artifact = { handoffId, path: 'D:/synthetic/output/final.mp4', status: 'verified' };

  it('only marks the verified file playable when playback belongs to that task and file', () => {
    expect(videoMp4DeliveryForHandoff({ handoffId, artifacts: [artifact], playback: {
      handoffId, artifactPath: artifact.path, playable: true, url: 'dsh-media://task-video-1/final.mp4',
    } })).toMatchObject({ status: 'playable', artifact });
  });

  it('does not treat text results, unverified files, or a missing player as finished delivery', () => {
    expect(videoMp4DeliveryForHandoff({ handoffId, artifacts: [] }).status).toBe('missing-artifact');
    expect(videoMp4DeliveryForHandoff({ handoffId, artifacts: [{ ...artifact, status: 'candidate' }] }).status)
      .toBe('artifact-unverified');
    expect(videoMp4DeliveryForHandoff({ handoffId, artifacts: [artifact] }).status).toBe('playback-unavailable');
    expect(videoMp4DeliveryForHandoff({ handoffId, artifacts: [{ ...artifact, handoffId: 'other-task' }] }).status)
      .toBe('missing-artifact');
  });

  it('offers a way to reopen the sole verified MP4 without rendering authorization', () => {
    const html = renderToStaticMarkup(createElement(VideoEditingPage, { handoffId, projectName,
      artifacts: [{ ...artifact, attemptId: 'first' }], onOpenArtifact: () => {} }));
    expect(html).toContain('打开成片</button>');
    expect(html).not.toContain('<video');
  });
});
