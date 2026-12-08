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
  const service = createVideoTaskWorkspace({ store, stateDir: dir, isOwnerAction: () => owner });
  t.onTestFinished(async () => {
    await service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const input = { handoffId, sourcePath, outputDirectory };
  await assert.rejects(service.actions.prepareVideoTaskPaths({ ...input, confirmed: true }), /owner-required/);
  owner = true;
  await assert.rejects(service.actions.prepareVideoTaskPaths(input), /scope-confirmation-required/);
  await service.actions.prepareVideoTaskPaths({ ...input, confirmed: true });
  assert.deepEqual((await service.actions.getVideoTaskState({ handoffId })).authorization, {
    handoffId, projectName: card.projectName, readPaths: [sourcePath], writeDirectory: outputDirectory,
  });
  fs.appendFileSync(sourcePath, 'changed');
  assert.equal((await service.actions.getVideoTaskState(input)).authorization, null);
});
