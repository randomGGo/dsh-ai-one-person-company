import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDesktopVideoAdapter } from '../src/host/video-desktop-adapter.mjs';
import { sha256File } from '../src/host/video-renderer.mjs';

const temporaryDirectories = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-desktop-'));
  temporaryDirectories.push(root);
  const stateDir = path.join(root, 'state');
  const outputDirectory = path.join(root, 'selected output');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(outputDirectory);
  const sourcePath = path.join(root, 'selected source.mp4');
  const ffmpegPath = path.join(root, 'ffmpeg.exe');
  const ffprobePath = path.join(root, 'ffprobe.exe');
  fs.writeFileSync(sourcePath, 'synthetic input bytes');
  fs.writeFileSync(ffmpegPath, 'synthetic ffmpeg fixture');
  fs.writeFileSync(ffprobePath, 'synthetic ffprobe fixture');
  const handoffId = 'video-task-42';
  const toolEnv = {
    DSH_VIDEO_FFMPEG_PATH: ffmpegPath,
    DSH_VIDEO_FFMPEG_SHA256: sha256File(ffmpegPath),
    DSH_VIDEO_FFPROBE_PATH: ffprobePath,
    DSH_VIDEO_FFPROBE_SHA256: sha256File(ffprobePath),
  };
  let tokenSequence = 0;
  const adapter = createDesktopVideoAdapter({ stateDir, env: toolEnv, isOwnerAction: () => true,
    authorizeTask: async input => ({ status: 'approved', handoffId, sourcePath: input.sourcePath,
      outputDirectory: input.outputDirectory, expiresAt: Date.now() + 60_000 }),
    readTaskAuthorization: async input => ({ status: 'approved', handoffId, projectName: 'synthetic',
      readPaths: [input.sourcePath], writeDirectory: input.outputDirectory }),
    makeAttemptId: () => 'attempt-synthetic', makeToken: () => `synthetic-${++tokenSequence}`.padEnd(40, 'x'),
    spawnVideoProcess: async (executable, args, options) => {
      expect(executable).toBe(ffmpegPath);
      expect(options).toMatchObject({ shell: false, cwd: outputDirectory });
      expect(args).toContain('-n');
      expect(args).not.toContain('-y');
      expect(args).toContain('-protocol_whitelist');
      expect(args).toContain('file');
      fs.writeFileSync(args.at(-1), 'synthetic rendered video bytes');
      return { code: 0, error: null, timedOut: false, exceeded: false, stderr: '' };
    },
    spawnProbeProcess: (_executable, args, options) => {
      expect(options.shell).toBe(false);
      const filePath = args[args.indexOf('-i') + 1];
      const stat = fs.statSync(filePath);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.end(JSON.stringify({ format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
          duration: '8', size: String(stat.size) }, streams: [
          { codec_type: 'video', width: 720, height: 1280 }, { codec_type: 'audio' },
        ] }));
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    },
  });
  return { root, stateDir, sourcePath, outputDirectory, ffmpegPath, ffprobePath, handoffId, toolEnv, adapter };
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('desktop video adapter synthetic smoke', () => {
  it('uses pinned tools, persists the task artifact, and streams only its bound MP4 with ranges', async () => {
    const data = fixture();
    try {
      expect(data.adapter.configuration().available).toBe(true);
      const result = await data.adapter.renderVideo({ handoffId: data.handoffId, ownerConfirmed: true,
        sourcePath: data.sourcePath, outputDirectory: data.outputDirectory,
        profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, subtitles: false, cutSilence: false } });
      expect(result.status).toBe('playable');
      expect(result.playback.handoffId).toBe(data.handoffId);
      expect(result.artifact.digest).toBe(createHash('sha256').update('synthetic rendered video bytes').digest('hex'));

      const saved = await data.adapter.getTaskState({ handoffId: data.handoffId,
        sourcePath: data.sourcePath, outputDirectory: data.outputDirectory });
      expect(saved.artifacts).toHaveLength(1);
      expect(saved.artifacts[0]).toMatchObject({ handoffId: data.handoffId, status: 'verified', path: result.artifact.path });

      const before = fs.readFileSync(result.artifact.path);
      const duplicate = await data.adapter.renderVideo({ handoffId: data.handoffId, ownerConfirmed: true,
        sourcePath: data.sourcePath, outputDirectory: data.outputDirectory,
        profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, subtitles: false, cutSilence: false } });
      expect(duplicate).toMatchObject({ status: 'blocked', reason: 'render-attempt-path-exists' });
      expect(fs.readFileSync(result.artifact.path)).toEqual(before);

      const coldRead = createDesktopVideoAdapter({ stateDir: data.stateDir, env: data.toolEnv, isOwnerAction: () => true });
      expect(coldRead.listArtifacts(data.handoffId)).toHaveLength(1);
      await coldRead.close();

      const range = await fetch(result.playback.url, { headers: { range: 'bytes=0-7' } });
      expect(range.status).toBe(206);
      expect(range.headers.get('content-type')).toBe('video/mp4');
      expect(await range.text()).toBe('syntheti');
      const download = await fetch(result.playback.downloadUrl, { method: 'HEAD' });
      expect(download.headers.get('content-disposition')).toBe(`attachment; filename="${data.handoffId}.mp4"`);

      const reopened = await data.adapter.openArtifact({ handoffId: data.handoffId, attemptId: result.artifact.attemptId });
      expect(reopened.status).toBe('playable');
      expect(reopened.playback.digest).toBe(result.artifact.digest);
    } finally {
      await data.adapter.close();
    }
  });

  it('leaves the renderer unavailable when pinned executable configuration is missing', async () => {
    const data = fixture();
    const adapter = createDesktopVideoAdapter({ stateDir: data.stateDir, env: {}, isOwnerAction: () => true });
    expect(adapter.configuration()).toMatchObject({ available: false, ffmpeg: 'missing-or-digest-mismatch', ffprobe: 'missing-or-digest-mismatch' });
    await expect(adapter.renderVideo({ handoffId: data.handoffId, ownerConfirmed: true, sourcePath: data.sourcePath,
      outputDirectory: data.outputDirectory, profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8 } }))
      .resolves.toMatchObject({ status: 'blocked', reason: 'ffmpeg-not-configured' });
    await adapter.close();

    const ffmpegOnly = createDesktopVideoAdapter({ stateDir: data.stateDir,
      env: { DSH_VIDEO_FFMPEG_PATH: data.ffmpegPath, DSH_VIDEO_FFMPEG_SHA256: sha256File(data.ffmpegPath) },
      isOwnerAction: () => true, spawnVideoProcess: async () => { throw new Error('must-not-run'); } });
    await expect(ffmpegOnly.renderVideo({ handoffId: data.handoffId, ownerConfirmed: true, sourcePath: data.sourcePath,
      outputDirectory: data.outputDirectory,
      profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, subtitles: false, cutSilence: false } }))
      .resolves.toMatchObject({ status: 'blocked', reason: 'ffprobe-not-trusted' });
    await ffmpegOnly.close();
  });

  it('opens an existing verified delivery without rendering tools and rejects changed bytes', async () => {
    const data = fixture();
    const cold = createDesktopVideoAdapter({ stateDir: data.stateDir, env: {}, isOwnerAction: () => true });
    try {
      const delivered = await data.adapter.renderVideo({ handoffId: data.handoffId, ownerConfirmed: true,
        sourcePath: data.sourcePath, outputDirectory: data.outputDirectory,
        profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8 } });
      expect(delivered.status).toBe('playable');
      expect(cold.configuration().available).toBe(false);
      const input = { handoffId: data.handoffId, attemptId: delivered.artifact.attemptId };
      const reopened = await cold.openArtifact(input);
      expect(reopened).toMatchObject({ status: 'playable', artifact: { digest: delivered.artifact.digest } });
      const media = await fetch(reopened.playback.downloadUrl);
      expect(await media.text()).toBe('synthetic rendered video bytes');
      const changed = fs.readFileSync(delivered.artifact.path);
      changed[0] ^= 1;
      fs.writeFileSync(delivered.artifact.path, changed);
      expect(await cold.openArtifact(input)).toMatchObject({ status: 'unavailable' });
      expect(cold.listArtifacts(data.handoffId)).toHaveLength(1);
    } finally {
      await cold.close();
      await data.adapter.close();
    }
  });
});
