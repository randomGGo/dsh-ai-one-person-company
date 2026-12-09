import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVideoRenderService } from '../src/host/video-renderer.mjs';

const temporaryDirectories = [];

function fixture(overrides = {}) {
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
    scratchRoot: path.join(root, 'scratch'),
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
    ...overrides,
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

  it('requires explicit current Owner action and blocks subtitles without a pinned speech tool', async () => {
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
      profile: { ...base.profile, subtitles: true } })).reason).toBe('local-subtitle-tool-unavailable');
  });

  it('removes a bounded pause from both timelines then transcribes only the edited audio', async () => {
    const calls = [];
    const data = fixture({
      captionCommand: (wave) => ({ executable: 'offline-whisper', args: ['-f', wave] }),
      spawnProcess: async (executable, args, options) => {
        calls.push({ executable, args });
        if (args.includes('asetpts=PTS-STARTPTS,silencedetect=noise=-40dB:d=0.8')) return { code: 0,
          stderr: '[Parsed_silencedetect_1 @ test] silence_start: 2\n[Parsed_silencedetect_1 @ test] silence_end: 4.3' };
        if (executable === 'offline-whisper') {
          expect(fs.readFileSync(args.at(-1), 'utf8')).toBe('synthetic media');
          fs.writeFileSync(path.join(options.cwd, 'captions.srt'), '1\n00:00:00,000 --> 00:00:05,500\n本机生成的合成字幕\n');
        } else {
          expect(args).not.toContain('-y');
          expect(args).toContain('file');
          fs.writeFileSync(args.at(-1), 'synthetic media');
        }
        return { code: 0 };
      },
      inspectMp4: async (file, { includeDigest }) => ({ status: 'verified', container: 'mp4', video: true,
        audio: true, durationSeconds: file.endsWith('selected.mp4') ? 8 : 6, width: 720, height: 1280,
        audioStartSeconds: 0, videoStartSeconds: 0, audioDurationSeconds: 8, videoDurationSeconds: 8,
        sizeBytes: fs.statSync(file).size, ...(includeDigest === false ? {}
          : { sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }) }),
    });
    const result = await data.service.render({ handoffId: data.handoffId, ownerConfirmed: true,
      sourcePath: data.inputPath, outputDirectory: data.outputDirectory,
      profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, subtitles: true, cutSilence: true } });
    expect(result).toMatchObject({ status: 'playable', artifact: {
      media: { silenceRemovedSeconds: 2, subtitles: 'burned-in' },
    } });
    expect(calls[1].args.join(' ')).toContain('concat=n=2:v=1:a=1');
    expect(calls[1].args.join(' ')).toContain('atrim=start=4.1500:end=8.0000');
    expect(calls[4].args).toContain('subtitles=filename=captions.srt');
    expect(fs.readdirSync(data.outputDirectory)).toEqual(['task-video-1-attempt-1.mp4']);
    expect(fs.readdirSync(path.join(data.root, 'scratch'))).toEqual([]);

    const offset = fixture({
      inspectMp4: async () => ({ status: 'verified', audio: true, durationSeconds: 8,
        audioStartSeconds: 0.5, videoStartSeconds: 0, audioDurationSeconds: 7.5, videoDurationSeconds: 8 }),
      spawnProcess: async () => { throw new Error('must-not-run'); },
    });
    expect(await offset.service.render({ handoffId: offset.handoffId, ownerConfirmed: true,
      sourcePath: offset.inputPath, outputDirectory: offset.outputDirectory,
      profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8, cutSilence: true } }))
      .toEqual({ status: 'blocked', reason: 'silence-audio-video-offset' });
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

  it('preserves the earlier delivery without publishing the interrupted render', async () => {
    let approval = true;
    let receipts = 0;
    const data = fixture({
      authorizeTask: async request => approval ? { ...request, status: 'approved', expiresAt: Date.now() + 60_000 } : null,
      spawnProcess: async (_tool, args) => {
        fs.writeFileSync(args.at(-1), 'this attempt lost authorization');
        approval = false;
        return { code: 0 };
      },
      recordTaskArtifact: async () => { receipts++; },
    });
    const original = path.join(data.outputDirectory, 'previous.mp4');
    fs.writeFileSync(original, 'earlier verified delivery');
    const result = await data.service.render({ handoffId: data.handoffId, ownerConfirmed: true,
      sourcePath: data.inputPath, outputDirectory: data.outputDirectory,
      profile: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 8 } });
    expect(result).toMatchObject({ status: 'failed', reason: 'task-authorization-changed' });
    expect(fs.readdirSync(data.outputDirectory)).toEqual(['previous.mp4']);
    expect(fs.readFileSync(original, 'utf8')).toBe('earlier verified delivery');
    expect(fs.readdirSync(path.join(data.root, 'scratch'))).toEqual([]);
    expect(receipts).toBe(0);
  });
});
