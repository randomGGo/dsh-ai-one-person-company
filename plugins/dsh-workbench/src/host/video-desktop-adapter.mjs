import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createVideoArtifactRegistry } from './video-artifact-registry.mjs';
import { createVideoMediaServer } from './video-media-server.mjs';
import { createVideoRenderService, sha256File } from './video-renderer.mjs';
import { readVideoToolConfig, verifyPinnedVideoTool, videoToolConfigurationStatus } from './video-tool-config.mjs';

const FFPROBE_TIMEOUT_MS = 30_000;
const FFPROBE_OUTPUT_BYTES = 64 * 1024;

function runFfprobe(executable, args, spawnImpl = spawn) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let timedOut = false;
    let exceeded = false;
    let settled = false;
    const env = Object.create(null);
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key];
    env.PATH = path.dirname(executable);
    const child = spawnImpl(executable, args, { shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, FFPROBE_TIMEOUT_MS);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      outputBytes += chunk.length;
      if (outputBytes > FFPROBE_OUTPUT_BYTES) { exceeded = true; child.kill(); return; }
      if (stream === child.stdout) stdout += chunk.toString('utf8');
      else stderr += chunk.toString('utf8');
    });
    child.once('error', error => finish({ code: null, error: error.code ?? 'ffprobe-start-failed', timedOut, exceeded, stdout, stderr }));
    child.once('close', code => finish({ code, error: null, timedOut, exceeded, stdout, stderr }));
  });
}

function probeOutput(result) {
  if (result.code !== 0 || result.timedOut || result.exceeded) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

export function createDesktopVideoAdapter({ stateDir, env = process.env, isOwnerAction = () => false,
  authorizeTask = async () => ({ status: 'unavailable' }), readTaskAuthorization = async () => null,
  chooseVideoSource = async () => null, chooseOutputDirectory = async () => null,
  makeToken, makeAttemptId, spawnVideoProcess, spawnProbeProcess }) {
  const toolConfig = readVideoToolConfig(env);
  const artifacts = createVideoArtifactRegistry({ stateDir, ...(makeAttemptId ? { makeId: makeAttemptId } : {}) });
  const media = createVideoMediaServer({ ...(makeToken ? { makeToken } : {}) });
  const isPinnedFfmpeg = file => file === toolConfig.ffmpegPath
    && verifyPinnedVideoTool(file, toolConfig.ffmpegSha256);
  const isPinnedFfprobe = () => verifyPinnedVideoTool(toolConfig.ffprobePath, toolConfig.ffprobeSha256);

  async function inspectMp4(filePath, { maxBytes, includeDigest = true }) {
    if (!isPinnedFfprobe()) return { status: 'unavailable', reason: 'ffprobe-not-configured-or-digest-changed' };
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return { status: 'invalid', reason: 'output-size-invalid' };
    const result = await runFfprobe(toolConfig.ffprobePath, [
      '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0', '-i', filePath,
      '-show_entries', 'format=format_name,duration,size:stream=codec_type,width,height,start_time,duration', '-of', 'json',
    ], spawnProbeProcess);
    const report = probeOutput(result);
    const formatNames = String(report?.format?.format_name ?? '').split(',');
    const video = report?.streams?.find(stream => stream.codec_type === 'video');
    const audio = report?.streams?.find(stream => stream.codec_type === 'audio');
    const seconds = (value) => typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (!formatNames.includes('mp4') || !video) return { status: 'invalid', reason: 'ffprobe-mp4-video-missing' };
    const durationSeconds = Number(report.format.duration);
    const width = Number(video.width);
    const height = Number(video.height);
    const sizeBytes = Number(report.format.size);
    if (!Number.isFinite(durationSeconds) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || !Number.isSafeInteger(sizeBytes)) return { status: 'invalid', reason: 'ffprobe-metadata-invalid' };
    return { status: 'verified', container: 'mp4', video: true, audio: Boolean(audio),
      durationSeconds, width, height, sizeBytes,
      audioStartSeconds: seconds(audio?.start_time), audioDurationSeconds: seconds(audio?.duration),
      videoStartSeconds: seconds(video.start_time), videoDurationSeconds: seconds(video.duration),
      ...(includeDigest ? { sha256: sha256File(filePath) } : {}) };
  }

  const renderer = createVideoRenderService({
    isOwnerAction,
    authorizeTask,
    ffmpegPath: toolConfig.ffmpegPath,
    verifyFfmpeg: async file => isPinnedFfmpeg(file),
    verifyFfprobe: async () => isPinnedFfprobe(),
    inspectMp4,
    scratchRoot: path.join(stateDir, 'video-scratch'),
    captionCommand: (audioFile) => {
      if (!verifyPinnedVideoTool(toolConfig.whisperPath, toolConfig.whisperSha256)
        || !verifyPinnedVideoTool(toolConfig.whisperModelPath, toolConfig.whisperModelSha256)) return null;
      return { executable: toolConfig.whisperPath, args: ['-m', toolConfig.whisperModelPath, '-t', '4',
        '-ng', '-l', 'auto', '-osrt', '-of', 'captions', '-f', audioFile] };
    },
    recordTaskArtifact: artifacts.record,
    createPlaybackHandle: media.issue,
    ...(spawnVideoProcess ? { spawnProcess: spawnVideoProcess } : {}),
    ...(makeAttemptId ? { makeId: makeAttemptId } : {}),
  });

  async function getTaskState({ handoffId, sourcePath = null, outputDirectory = null }) {
    if (isOwnerAction() !== true || !/^[A-Za-z0-9_-]{1,80}$/.test(handoffId ?? '')) {
      throw new Error('video-task-owner-or-id-required');
    }
    const tool = videoToolConfigurationStatus(toolConfig);
    let authorization = null;
    if (sourcePath && outputDirectory) {
      try { authorization = await readTaskAuthorization({ handoffId, sourcePath, outputDirectory, action: 'render-mp4' }); }
      catch { authorization = null; }
    }
    return { handoffId, videoTool: tool, authorization, artifacts: artifacts.list(handoffId) };
  }

  async function openArtifact({ handoffId, attemptId }) {
    if (isOwnerAction() !== true) return { status: 'unavailable', reason: 'owner-action-required' };
    const artifact = artifacts.get(handoffId, attemptId);
    if (!artifact || !isPinnedFfprobe()) return { status: 'unavailable', reason: 'video-artifact-or-ffprobe-unavailable' };
    try {
      const real = fs.realpathSync.native(artifact.path);
      if (real !== artifact.path || fs.realpathSync.native(artifact.outputDirectory) !== artifact.outputDirectory
        || path.dirname(real) !== artifact.outputDirectory) return { status: 'unavailable', reason: 'video-artifact-path-changed' };
    } catch { return { status: 'unavailable', reason: 'video-artifact-path-missing' }; }
    const mediaInfo = await inspectMp4(artifact.path, { handoffId, maxBytes: 512 * 1024 * 1024 });
    if (mediaInfo.status !== 'verified' || mediaInfo.sha256 !== artifact.digest || mediaInfo.sizeBytes !== artifact.sizeBytes
      || mediaInfo.width !== artifact.media.width || mediaInfo.height !== artifact.media.height
      || mediaInfo.durationSeconds !== artifact.media.durationSeconds) {
      return { status: 'unavailable', reason: 'video-artifact-changed-or-invalid' };
    }
    try {
      const playback = await media.issue({ handoffId, artifactPath: artifact.path, digest: artifact.digest });
      return { status: 'playable', handoffId, artifact, playback };
    } catch { return { status: 'unavailable', reason: 'video-playback-unavailable' }; }
  }

  return {
    getTaskState,
    renderVideo: renderer.render,
    openArtifact,
    selectVideoSource: async ({ handoffId }) => isOwnerAction() === true && /^[A-Za-z0-9_-]{1,80}$/.test(handoffId ?? '')
      ? chooseVideoSource({ handoffId }) : null,
    selectOutputDirectory: async ({ handoffId }) => isOwnerAction() === true && /^[A-Za-z0-9_-]{1,80}$/.test(handoffId ?? '')
      ? chooseOutputDirectory({ handoffId }) : null,
    listArtifacts: handoffId => isOwnerAction() === true ? artifacts.list(handoffId) : [],
    configuration: () => videoToolConfigurationStatus(toolConfig),
    close: media.close,
  };
}
