import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVideoRenderService } from '../src/host/video-renderer.mjs';

const temporaryDirectories = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-render-'));
  temporaryDirectories.push(root);
  const inputPath = path.join(root, 'selected.mp4');
  const ffmpegPath = path.join(root, 'ffmpeg.exe');
  const outputDirectory = path.join(root, 'output');
  fs.writeFileSync(inputPath, 'synthetic mp4 input');
  fs.writeFileSync(ffmpegPath, 'synthetic trusted runner fixture');
  fs.mkdirSync(outputDirectory);
  const handoffId = 'task-video-1';
  const service = createVideoRenderService({
    isOwnerAction: () => true,
    authorizeTask: async request => ({ status: 'approved', handoffId,
      sourcePath: request.sourcePath, outputDirectory: request.outputDirectory, expiresAt: Date.now() + 60_000 }),
    ffmpegPath,
    verifyFfmpeg: async executable => executable === ffmpegPath,
    verifyFfprobe: async () => true,
    spawnProcess: async (executable, args, options) => {
      expect(executable).toBe(ffmpegPath);
      expect(options).toMatchObject({ shell: false, timeoutMs: 600_000, cwd: outputDirectory });
      expect(args).toContain('-n');
      expect(args).not.toContain('-y');
      expect(args).toContain('-protocol_whitelist');
      expect(args).toContain('file');
      expect(args).toContain('-f');
      expect(args).toContain('mov');
      fs.writeFileSync(args.at(-1), 'synthetic rendered mp4');
      return { code: 0, timedOut: false, exceeded: false };
    },
    inspectMp4: async outputPath => ({ status: 'verified', container: 'mp4', video: true, audio: true,
      durationSeconds: 8, width: 720, height: 1280, sizeBytes: fs.statSync(outputPath).size,
      sha256: createHash('sha256').update(fs.readFileSync(outputPath)).digest('hex') }),
    recordTaskArtifact: async ({ handoffId: taskId, artifact }) => ({ status: 'saved', handoffId: taskId,
      artifactPath: artifact.path, digest: artifact.digest }),
    createPlaybackHandle: async ({ handoffId: taskId, artifactPath }) => ({ handoffId: taskId,
      artifactPath, playable: true, url: `dsh-media://${taskId}/final.mp4` }),
    makeId: () => 'attempt-1',
  });
  return { root, inputPath, ffmpegPath, outputDirectory, handoffId, service };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Host video renderer contract', () => {
  it('renders a selected synthetic MP4 and returns a task-bound verified playback handle', async () => {
    const data = fixture();
    const result = await data.service.render({ handoffId: data.handoffId, ownerConfirmed: true,
      sourcePath: data.inputPath, outputDirectory: data.outputDirectory,
      profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, subtitles: false, cutSilence: false } });
    expect(result).toMatchObject({ status: 'playable', artifact: { handoffId: data.handoffId,
      status: 'verified', path: path.join(data.outputDirectory, 'task-video-1-attempt-1.mp4') },
    playback: { handoffId: data.handoffId, playable: true } });
  });

  it('requires explicit current Owner action and leaves unsupported subtitle edits blocked', async () => {
    const data = fixture();
    const withoutOwner = createVideoRenderService({ isOwnerAction: () => false, authorizeTask: async () => null,
      ffmpegPath: data.ffmpegPath, verifyFfmpeg: async () => true, inspectMp4: async () => null,
      verifyFfprobe: async () => true,
      recordTaskArtifact: async () => null, createPlaybackHandle: async () => null,
      spawnProcess: async () => { throw new Error('must-not-run'); } });
    const base = { handoffId: data.handoffId, sourcePath: data.inputPath, outputDirectory: data.outputDirectory,
      profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, subtitles: false, cutSilence: false } };
    expect((await withoutOwner.render({ ...base, ownerConfirmed: true })).reason).toBe('owner-action-required');
    expect((await data.service.render({ ...base, ownerConfirmed: true,
      profile: { ...base.profile, subtitles: true } })).reason).toBe('selected-feature-unavailable');
  });

  it('requires the exact approved original task scope and never reports unverified playback as done', async () => {
    const data = fixture();
    const denied = createVideoRenderService({ isOwnerAction: () => true,
      authorizeTask: async () => ({ status: 'approved', handoffId: 'other-task', sourcePath: data.inputPath,
        outputDirectory: data.outputDirectory, expiresAt: Date.now() + 60_000 }),
      ffmpegPath: data.ffmpegPath, verifyFfmpeg: async () => true, inspectMp4: async () => null,
      verifyFfprobe: async () => true,
      recordTaskArtifact: async () => null, createPlaybackHandle: async () => null,
      spawnProcess: async () => { throw new Error('must-not-run'); } });
    const result = await denied.render({ handoffId: data.handoffId, ownerConfirmed: true, sourcePath: data.inputPath,
      outputDirectory: data.outputDirectory,
      profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, subtitles: false, cutSilence: false } });
    expect(result).toMatchObject({ status: 'blocked', reason: 'task-scope-not-approved' });
  });
});
