import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { createVideoTaskWorkspace } from '../src/host/video-task-workspace.mjs';

test('video scope gives the original task exact paths and expires when the source file changes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-task-scope-'));
  const sourcePath = path.join(dir, 'synthetic-source.mp4');
  const outputDirectory = fs.mkdtempSync(path.join(dir, 'output-'));
  fs.writeFileSync(sourcePath, 'isolated authorization fixture');
  const handoffId = 'synthetic-video-handoff';
  let owner = false;
  const card = { id: 'synthetic-card', projectName: '视频测试项目' };
  const store = {
    getHandoff: id => id === handoffId ? { id, cardId: card.id, goal: '剪辑并交付 MP4', snapshot: {} } : null,
    getCard: id => id === card.id ? card : null,
  };
  const team = [];
  const service = createVideoTaskWorkspace({ store, stateDir: dir, isOwnerAction: () => owner,
    canSelectOutputDirectory: () => true, pickOutputDirectory: async () => outputDirectory,
    readTeam: id => { assert.equal(id, card.id); return { ready: false, videoTeam: team }; },
    fillTeam: async id => { assert.equal(id, card.id); team.push({ role: 'editor', status: 'enabled' }); return { videoTeam: team }; } });
  t.onTestFinished(async () => {
    await service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const input = { handoffId, sourcePath, outputDirectory };
  await assert.rejects(service.actions.prepareVideoTaskPaths({ ...input, confirmed: true }), /owner-required/);
  await assert.rejects(service.actions.selectVideoTaskOutputDirectory({ handoffId }), /owner-required/);
  await assert.rejects(service.actions.ensureVideoTaskTeam({ handoffId }), /owner-required/);
  owner = true;
  assert.equal(await service.actions.selectVideoTaskOutputDirectory({ handoffId }), outputDirectory);
  assert.equal((await service.actions.getVideoTaskState({ handoffId })).authorization, null);
  await service.actions.ensureVideoTaskTeam({ handoffId });
  assert.equal((await service.actions.getVideoTaskState({ handoffId })).videoTeam, team);
  assert.deepEqual(await service.actions.renderVideoTask(input), { status: 'blocked', reason: 'video-team-incomplete' });
  await assert.rejects(service.actions.prepareVideoTaskPaths(input), /scope-confirmation-required/);
  await service.actions.prepareVideoTaskPaths({ ...input, confirmed: true });
  assert.deepEqual((await service.actions.getVideoTaskState({ handoffId })).authorization, {
    handoffId, projectName: card.projectName, readPaths: [sourcePath], writeDirectory: outputDirectory,
  });
  fs.appendFileSync(sourcePath, 'changed');
  assert.equal((await service.actions.getVideoTaskState(input)).authorization, null);
});
