import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from './video-renderer.mjs';

const SHA256 = /^[a-f0-9]{64}$/i;

export function readVideoToolConfig(env = process.env) {
  return {
    ffmpegPath: env.DSH_VIDEO_FFMPEG_PATH ?? null,
    ffmpegSha256: env.DSH_VIDEO_FFMPEG_SHA256?.toLowerCase() ?? null,
    ffprobePath: env.DSH_VIDEO_FFPROBE_PATH ?? null,
    ffprobeSha256: env.DSH_VIDEO_FFPROBE_SHA256?.toLowerCase() ?? null,
    whisperPath: env.DSH_VIDEO_WHISPER_PATH ?? null,
    whisperSha256: env.DSH_VIDEO_WHISPER_SHA256?.toLowerCase() ?? null,
    whisperModelPath: env.DSH_VIDEO_WHISPER_MODEL_PATH ?? null,
    whisperModelSha256: env.DSH_VIDEO_WHISPER_MODEL_SHA256?.toLowerCase() ?? null,
  };
}

function configuredLocalFile(filePath, expectedSha256) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || /^\\\\/.test(filePath)
    || !SHA256.test(expectedSha256 ?? '')) return null;
  try {
    const link = fs.lstatSync(filePath);
    if (!link.isFile() || link.isSymbolicLink()) return null;
    const real = fs.realpathSync.native(filePath);
    return path.resolve(real) === path.resolve(filePath) ? real : null;
  } catch { return null; }
}

export function verifyPinnedVideoTool(filePath, expectedSha256) {
  const real = configuredLocalFile(filePath, expectedSha256);
  try { return real !== null && sha256File(real) === expectedSha256.toLowerCase(); }
  catch { return false; }
}

export function videoToolConfigurationStatus(config) {
  const ffmpegReady = verifyPinnedVideoTool(config?.ffmpegPath, config?.ffmpegSha256);
  const ffprobeReady = verifyPinnedVideoTool(config?.ffprobePath, config?.ffprobeSha256);
  return {
    available: ffmpegReady && ffprobeReady,
    ffmpeg: ffmpegReady ? 'ready' : 'missing-or-digest-mismatch',
    ffprobe: ffprobeReady ? 'ready' : 'missing-or-digest-mismatch',
    inputMimeTypes: ['video/mp4'],
    outputMimeTypes: ['video/mp4'],
    features: ['aspect-ratio', 'duration', 'resolution', 'cut-silence',
      ...(configuredLocalFile(config?.whisperPath, config?.whisperSha256)
        && configuredLocalFile(config?.whisperModelPath, config?.whisperModelSha256) ? ['local-subtitles'] : [])],
  };
}
