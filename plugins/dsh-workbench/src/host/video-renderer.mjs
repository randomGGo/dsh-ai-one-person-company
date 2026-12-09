import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { planSilenceCuts, silenceCutFilter, validCaptionFile } from './video-edit-filters.mjs';

const MAX_INPUT_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 64 * 1024;
const RENDER_TIMEOUT_MS = 10 * 60 * 1000;
const RATIOS = new Set(['9:16', '16:9', '1:1']);
const RESOLUTIONS = new Set(['720p', '1080p']);

function safeId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
}

function canonicalFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_INPUT_BYTES) return null;
    const real = fs.realpathSync.native(file);
    if (path.resolve(real) !== path.resolve(file)) return null;
    return { path: real, size: info.size, mtimeMs: info.mtimeMs, dev: info.dev, ino: info.ino };
  } catch { return null; }
}

function canonicalDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return null;
  try {
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    const real = fs.realpathSync.native(directory);
    return path.resolve(real) === path.resolve(directory) ? real : null;
  } catch { return null; }
}

function profileArguments(profile) {
  if (!profile || !RATIOS.has(profile.aspectRatio) || !RESOLUTIONS.has(profile.resolution)
    || !Number.isInteger(profile.durationSeconds) || profile.durationSeconds < 1 || profile.durationSeconds > 120) return null;
  const longSide = profile.resolution === '1080p' ? 1920 : 1280;
  const shortSide = profile.resolution === '1080p' ? 1080 : 720;
  const [width, height] = profile.aspectRatio === '9:16' ? [shortSide, longSide]
    : profile.aspectRatio === '16:9' ? [longSide, shortSide] : [shortSide, shortSide];
  const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
  return { width, height, filter };
}

function alignedAudioVideo(media, durationLimit = null) {
  const { audioStartSeconds, videoStartSeconds, audioDurationSeconds, videoDurationSeconds } = media;
  return [audioStartSeconds, videoStartSeconds, audioDurationSeconds, videoDurationSeconds].every(Number.isFinite)
    && audioDurationSeconds > 0 && videoDurationSeconds > 0
    && Math.abs(audioStartSeconds - videoStartSeconds) <= 0.02
    && (durationLimit === null
      || Math.abs(Math.min(audioDurationSeconds, durationLimit) - Math.min(videoDurationSeconds, durationLimit)) <= 0.25);
}

function rendererEnvironment(executable) {
  const env = Object.create(null);
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key];
  env.PATH = path.dirname(executable);
  return env;
}

function runProcess(executable, args, { cwd, timeoutMs, maxCaptureBytes }) {
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd, shell: false, windowsHide: true, env: rendererEnvironment(executable),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const chunks = [];
    let capturedBytes = 0;
    let timedOut = false;
    let exceeded = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stderr.on('data', (chunk) => {
      capturedBytes += chunk.length;
      if (capturedBytes > maxCaptureBytes) {
        exceeded = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut, exceeded, error: error.code ?? 'renderer-start-failed', stderr: Buffer.concat(chunks).toString('utf8') });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, exceeded, error: null, stderr: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

export function createVideoRenderService({
  isOwnerAction,
  authorizeTask,
  ffmpegPath,
  verifyFfmpeg,
  verifyFfprobe,
  inspectMp4,
  captionCommand = () => null,
  scratchRoot = os.tmpdir(),
  recordTaskArtifact,
  createPlaybackHandle,
  spawnProcess = runProcess,
  makeId = randomUUID,
} = {}) {
  if (typeof isOwnerAction !== 'function' || typeof authorizeTask !== 'function'
    || typeof verifyFfmpeg !== 'function' || typeof verifyFfprobe !== 'function' || typeof inspectMp4 !== 'function'
    || typeof recordTaskArtifact !== 'function' || typeof createPlaybackHandle !== 'function') {
    throw new Error('video-renderer-adapters-required');
  }

  async function render(request) {
    const handoffId = request?.handoffId;
    if (!safeId(handoffId)) return { status: 'blocked', reason: 'invalid-task-id' };
    if (request?.ownerConfirmed !== true || isOwnerAction() !== true) return { status: 'blocked', reason: 'owner-action-required' };
    const profile = profileArguments(request.profile);
    if (!profile) return { status: 'blocked', reason: 'render-profile-invalid' };
    if (typeof request.sourcePath !== 'string' || !path.isAbsolute(request.sourcePath)
      || typeof request.outputDirectory !== 'string' || !path.isAbsolute(request.outputDirectory)) {
      return { status: 'blocked', reason: 'selected-paths-invalid' };
    }

    if (typeof ffmpegPath !== 'string' || !path.isAbsolute(ffmpegPath)) return { status: 'blocked', reason: 'ffmpeg-not-configured' };
    let executable;
    try {
      const stats = fs.statSync(ffmpegPath);
      executable = fs.realpathSync.native(ffmpegPath);
      if (!stats.isFile() || path.resolve(executable) !== path.resolve(ffmpegPath)
        || await verifyFfmpeg(executable) !== true) return { status: 'blocked', reason: 'ffmpeg-not-trusted' };
    } catch { return { status: 'blocked', reason: 'ffmpeg-not-trusted' }; }
    try {
      if (await verifyFfprobe() !== true) return { status: 'blocked', reason: 'ffprobe-not-trusted' };
    } catch { return { status: 'blocked', reason: 'ffprobe-not-trusted' }; }

    let authorization;
    try {
      authorization = await authorizeTask({ handoffId, sourcePath: request.sourcePath,
        outputDirectory: request.outputDirectory, action: 'render-mp4' });
    } catch { return { status: 'blocked', reason: 'task-authorization-unavailable' }; }
    if (authorization?.status !== 'approved' || authorization.handoffId !== handoffId
      || authorization.sourcePath !== request.sourcePath || authorization.outputDirectory !== request.outputDirectory
      || !Number.isFinite(authorization.expiresAt) || authorization.expiresAt <= Date.now()) {
      return { status: 'blocked', reason: 'task-scope-not-approved' };
    }
    const source = canonicalFile(request.sourcePath);
    const outputDirectory = canonicalDirectory(request.outputDirectory);
    if (!source || source.path !== authorization.sourcePath || path.extname(source.path).toLowerCase() !== '.mp4') {
      return { status: 'blocked', reason: 'selected-mp4-unavailable' };
    }
    if (!outputDirectory || outputDirectory !== authorization.outputDirectory) {
      return { status: 'blocked', reason: 'selected-output-directory-unavailable' };
    }

    const attemptId = makeId();
    if (!safeId(attemptId)) return { status: 'blocked', reason: 'invalid-render-attempt-id' };
    const sourceBeforeRun = canonicalFile(source.path);
    if (!sourceBeforeRun || sourceBeforeRun.dev !== source.dev || sourceBeforeRun.ino !== source.ino
      || sourceBeforeRun.size !== source.size || sourceBeforeRun.mtimeMs !== source.mtimeMs
      || canonicalDirectory(outputDirectory) !== outputDirectory) {
      return { status: 'blocked', reason: 'selected-path-changed-before-render' };
    }
    const outputPath = path.join(outputDirectory, `${handoffId}-${attemptId}.mp4`);
    if (fs.existsSync(outputPath)) return { status: 'blocked', reason: 'render-attempt-path-exists' };
    const { durationSeconds, subtitles, cutSilence } = request.profile;
    const advanced = subtitles === true || cutSilence === true;
    const deadline = Date.now() + RENDER_TIMEOUT_MS;
    const ffmpegPrefix = (level) => ['-nostdin', '-hide_banner', '-loglevel', level, '-n', '-protocol_whitelist', 'file'];
    const mp4Input = (file) => ['-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0', '-i', file];
    const mp4Output = (audio, file) => ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', audio, '-movflags', '+faststart', '-fs', String(MAX_OUTPUT_BYTES), '-f', 'mp4', file];
    const run = (tool, args, cwd) => {
      const timeoutMs = advanced ? deadline - Date.now() : RENDER_TIMEOUT_MS;
      return timeoutMs <= 0 ? { code: null, timedOut: true }
        : spawnProcess(tool, args, { cwd, shell: false, timeoutMs, maxCaptureBytes: MAX_CAPTURE_BYTES, windowsHide: true });
    };
    const failureReason = (result, fallback) => result?.timedOut ? 'render-timeout'
      : result?.exceeded ? 'renderer-output-limit' : result?.code !== 0 ? fallback : null;
    const artifact = { handoffId, attemptId, path: outputPath, outputDirectory,
      status: 'unverified', digest: null, sizeBytes: null, media: null };
    const failed = (reason) => ({ status: 'failed', reason, artifact });
    const scoped = async () => {
      const current = await authorizeTask({ handoffId, sourcePath: source.path, outputDirectory, action: 'render-mp4' });
      return current?.status === 'approved' && current.handoffId === handoffId && current.sourcePath === source.path
        && current.outputDirectory === outputDirectory && current.expiresAt > Date.now();
    };

    let scratch = null;
    let removedSeconds = 0;
    let expectedEditedDuration = null;
    let failure = 'render-failed';
    try {
      let filter = ['-map', '0:v:0', '-map', '0:a:0?', '-vf', profile.filter];
      if (advanced) {
        const info = await inspectMp4(source.path, { handoffId, maxBytes: MAX_INPUT_BYTES, includeDigest: false });
        if (info?.status !== 'verified') return failed('source-media-unverified');
        if (!info.audio) return { status: 'blocked', reason: 'selected-feature-needs-audio' };
        if (!await scoped()) return failed('task-authorization-changed');
        if (cutSilence) {
          if (!alignedAudioVideo(info)) return { status: 'blocked', reason: 'silence-audio-video-offset' };
          const length = Math.min(info.videoDurationSeconds, durationSeconds);
          const found = await run(executable, [...ffmpegPrefix('info'), '-t', String(length), ...mp4Input(source.path),
            '-vn', '-map', '0:a:0', '-af', 'asetpts=PTS-STARTPTS,silencedetect=noise=-40dB:d=0.8', '-f', 'null', '-'],
          outputDirectory);
          const reason = failureReason(found, 'silence-analysis-failed');
          if (reason) return failed(reason);
          const ranges = planSilenceCuts(found.stderr, length);
          if (ranges === null) return failed('silence-analysis-unverifiable');
          if (ranges.length) {
            expectedEditedDuration = ranges.reduce((sum, [start, end]) => sum + end - start, 0);
            removedSeconds = length - expectedEditedDuration;
            filter = ['-filter_complex', silenceCutFilter(ranges, profile.filter), '-map', '[video]', '-map', '[audio]'];
          }
        }
      }
      if (!await scoped()) return failed('task-authorization-changed');
      fs.mkdirSync(scratchRoot, { recursive: true });
      const scratchParent = canonicalDirectory(scratchRoot);
      if (!scratchParent) return failed('video-render-scratch-unavailable');
      scratch = fs.mkdtempSync(path.join(scratchParent, 'attempt-'));
      const stagedPath = path.join(scratch, 'render.mp4');
      let draftPath = stagedPath;
      let audioPath = null;
      let captions = null;
      if (subtitles) {
        audioPath = path.join(scratch, 'audio.wav');
        captions = await captionCommand(audioPath);
        if (!captions) return { status: 'blocked', reason: 'local-subtitle-tool-unavailable' };
        draftPath = path.join(scratch, 'draft.mp4');
      }
      const cut = await run(executable, [...ffmpegPrefix('error'),
        ...(removedSeconds > 0 ? ['-t', String(durationSeconds)] : []), ...mp4Input(source.path),
        ...filter, '-t', String(durationSeconds), ...mp4Output('aac', draftPath)], outputDirectory);
      const reason = failureReason(cut, 'render-failed');
      if (reason) return failed(reason);
      if (captions) {
        if (!await scoped()) return failed('task-authorization-changed');
        const draft = await inspectMp4(draftPath, { handoffId, maxBytes: MAX_OUTPUT_BYTES, includeDigest: false });
        if (draft?.status !== 'verified' || !draft.audio || draft.durationSeconds > durationSeconds + 1) {
          return failed('subtitle-source-unverified');
        }
        const audio = await run(executable, [...ffmpegPrefix('error'), ...mp4Input(draftPath), '-map', '0:a:0',
          '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-fs', '4000000', '-f', 'wav', audioPath], scratch);
        const audioError = failureReason(audio, 'subtitle-audio-failed');
        if (audioError) return failed(audioError);
        if (!await scoped()) return failed('task-authorization-changed');
        const transcript = await run(captions.executable, captions.args, scratch);
        const transcriptError = failureReason(transcript, 'local-subtitle-transcription-failed');
        if (transcriptError) return failed(transcriptError);
        if (!validCaptionFile(path.join(scratch, 'captions.srt'), draft.durationSeconds)) return failed('local-subtitle-timing-invalid');
        if (!await scoped()) return failed('task-authorization-changed');
        const final = await run(executable, [...ffmpegPrefix('error'), ...mp4Input(draftPath), '-map', '0:v:0',
          '-map', '0:a:0', '-vf', 'subtitles=filename=captions.srt', ...mp4Output('copy', stagedPath)], scratch);
        const finalError = failureReason(final, 'local-subtitle-render-failed');
        if (finalError) return failed(finalError);
      }
      failure = 'render-output-verification-failed';
      const output = canonicalFile(stagedPath);
      if (!output || path.dirname(output.path) !== scratch) {
        return { status: 'failed', reason: 'render-output-missing-or-invalid', artifact };
      }
      if (output.size > MAX_OUTPUT_BYTES) return { status: 'failed', reason: 'render-output-too-large', artifact };
      const currentSource = canonicalFile(source.path);
      if (!currentSource || currentSource.dev !== source.dev || currentSource.ino !== source.ino
        || currentSource.size !== source.size || currentSource.mtimeMs !== source.mtimeMs) {
        return { status: 'failed', reason: 'source-changed-during-render', artifact };
      }
      const media = await inspectMp4(output.path, { handoffId, maxBytes: MAX_OUTPUT_BYTES });
      const outputAfterInspection = canonicalFile(stagedPath);
      if (media?.status !== 'verified' || media.container !== 'mp4' || media.video !== true
        || !Number.isFinite(media.durationSeconds) || media.durationSeconds <= 0
        || media.durationSeconds > request.profile.durationSeconds + 1
        || (expectedEditedDuration !== null && (Math.abs(media.durationSeconds - expectedEditedDuration) > 0.35
          || !alignedAudioVideo(media, durationSeconds)))
        || (advanced && !media.audio)
        || media.width !== profile.width || media.height !== profile.height
        || !outputAfterInspection || outputAfterInspection.dev !== output.dev || outputAfterInspection.ino !== output.ino
        || outputAfterInspection.size !== output.size || outputAfterInspection.mtimeMs !== output.mtimeMs
        || !Number.isSafeInteger(media.sizeBytes) || media.sizeBytes !== output.size
        || !/^[a-f0-9]{64}$/i.test(media.sha256 ?? '') || sha256File(output.path) !== media.sha256.toLowerCase()) {
        return { status: 'failed', reason: 'render-output-verification-failed', artifact };
      }
      if (!await scoped()) return failed('task-authorization-changed');
      if (canonicalDirectory(outputDirectory) !== outputDirectory) return failed('selected-output-directory-unavailable');
      try {
        fs.copyFileSync(output.path, outputPath, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error?.code === 'EEXIST') return { status: 'blocked', reason: 'render-attempt-path-exists' };
        return failed('render-output-copy-failed');
      }
      const published = canonicalFile(outputPath);
      if (published?.path !== outputPath || published.size !== media.sizeBytes
        || sha256File(published.path) !== media.sha256.toLowerCase()) return failed('render-output-verification-failed');
      artifact.status = 'verified';
      artifact.digest = media.sha256.toLowerCase();
      artifact.sizeBytes = media.sizeBytes;
      artifact.media = { container: 'mp4', durationSeconds: media.durationSeconds, width: media.width, height: media.height,
        audio: media.audio === true,
        ...(subtitles ? { subtitles: 'burned-in' } : {}),
        ...(cutSilence ? { silenceRemovedSeconds: Number(removedSeconds.toFixed(2)) } : {}) };
      let recorded;
      try { recorded = await recordTaskArtifact({ handoffId, artifact: { ...artifact } }); }
      catch { return { status: 'awaiting-task-record', artifact }; }
      if (recorded?.status !== 'saved' || recorded.handoffId !== handoffId
        || recorded.artifactPath !== published.path || recorded.digest !== artifact.digest) {
        return { status: 'awaiting-task-record', artifact };
      }
      let playback;
      try { playback = await createPlaybackHandle({ handoffId, artifactPath: published.path, digest: artifact.digest }); }
      catch { return { status: 'awaiting-playback', artifact }; }
      if (playback?.handoffId !== handoffId || playback.artifactPath !== published.path || playback.playable !== true
        || typeof playback.url !== 'string' || !playback.url) {
        return { status: 'awaiting-playback', artifact };
      }
      return { status: 'playable', artifact, playback };
    } catch {
      return failed(failure);
    } finally {
      if (scratch && canonicalDirectory(scratch) === scratch) {
        for (const file of ['captions.srt', 'audio.wav', 'draft.mp4', 'render.mp4']) {
          try { fs.unlinkSync(path.join(scratch, file)); } catch {}
        }
        try { fs.rmdirSync(scratch); } catch {}
      }
    }
  }

  return { render };
}

export function sha256File(filePath) {
  const digest = createHash('sha256');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return digest.digest('hex');
}
