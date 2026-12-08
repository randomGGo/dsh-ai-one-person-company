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
  };
}

export function verifyPinnedVideoTool(filePath, expectedSha256) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !SHA256.test(expectedSha256 ?? '')) return false;
  try {
    const link = fs.lstatSync(filePath);
    if (!link.isFile() || link.isSymbolicLink()) return false;
    const real = fs.realpathSync.native(filePath);
    if (path.resolve(real) !== path.resolve(filePath)) return false;
    return sha256File(real) === expectedSha256.toLowerCase();
  } catch { return false; }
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
    features: ['aspect-ratio', 'duration', 'resolution'],
  };
}
