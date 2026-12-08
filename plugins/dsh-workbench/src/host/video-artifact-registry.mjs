import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const DIGEST = /^[a-f0-9]{64}$/i;

function emptyRegistry() { return { version: 1, artifacts: [] }; }

export function createVideoArtifactRegistry({ stateDir, makeId = randomUUID }) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw new Error('video-registry-state-dir-invalid');
  const root = fs.realpathSync.native(stateDir);
  if (!fs.statSync(root).isDirectory() || path.resolve(root) !== path.resolve(stateDir)) throw new Error('video-registry-state-dir-invalid');
  const file = path.join(root, 'video-artifacts.json');

  function read() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_REGISTRY_BYTES) throw new Error('video-registry-invalid');
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value?.version !== 1 || !Array.isArray(value.artifacts) || value.artifacts.length > 50_000) throw new Error('video-registry-invalid');
      const identities = new Set();
      for (const item of value.artifacts) {
        const identity = `${item?.handoffId}\0${item?.attemptId}`;
        if (!TASK_ID.test(item?.handoffId ?? '') || !TASK_ID.test(item?.attemptId ?? '')
          || !path.isAbsolute(item?.outputDirectory ?? '') || !path.isAbsolute(item?.path ?? '')
          || path.dirname(item.path) !== item.outputDirectory || !DIGEST.test(item?.digest ?? '')
          || !Number.isSafeInteger(item?.sizeBytes) || item.sizeBytes <= 0 || item.media?.container !== 'mp4'
          || !Number.isFinite(item.media?.durationSeconds) || item.media.durationSeconds <= 0
          || !Number.isSafeInteger(item.media?.width) || !Number.isSafeInteger(item.media?.height)
          || identities.has(identity)) throw new Error('video-registry-invalid');
        identities.add(identity);
      }
      return value;
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyRegistry();
      throw error;
    }
  }

  function write(value) {
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized) > MAX_REGISTRY_BYTES) throw new Error('video-registry-limit-exceeded');
    const temporary = `${file}.${process.pid}.${makeId()}.tmp`;
    try {
      fs.writeFileSync(temporary, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }); } catch {}
      throw error;
    }
  }

  function record({ handoffId, artifact }) {
    if (!TASK_ID.test(handoffId ?? '') || artifact?.handoffId !== handoffId
      || !TASK_ID.test(artifact?.attemptId ?? '') || !path.isAbsolute(artifact?.path ?? '')
      || !path.isAbsolute(artifact?.outputDirectory ?? '') || path.dirname(artifact.path) !== artifact.outputDirectory
      || artifact.status !== 'verified' || !DIGEST.test(artifact.digest ?? '')
      || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes <= 0
      || artifact.media?.container !== 'mp4') throw new Error('video-artifact-record-invalid');
    const data = read();
    const existing = data.artifacts.find(item => item.handoffId === handoffId && item.attemptId === artifact.attemptId);
    const entry = { handoffId, attemptId: artifact.attemptId, path: artifact.path, outputDirectory: artifact.outputDirectory,
      digest: artifact.digest.toLowerCase(),
      sizeBytes: artifact.sizeBytes, media: artifact.media, createdAt: new Date().toISOString() };
    if (existing) {
      if (existing.path !== entry.path || existing.digest !== entry.digest) throw new Error('video-artifact-attempt-conflict');
      return { status: 'saved', handoffId, artifactPath: existing.path, digest: existing.digest };
    }
    data.artifacts.push(entry);
    write(data);
    return { status: 'saved', handoffId, artifactPath: entry.path, digest: entry.digest };
  }

  function list(handoffId) {
    if (!TASK_ID.test(handoffId ?? '')) return [];
    return read().artifacts.filter(item => item.handoffId === handoffId).map(item => ({ ...item, status: 'verified' }))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  function get(handoffId, attemptId) {
    if (!TASK_ID.test(handoffId ?? '') || !TASK_ID.test(attemptId ?? '')) return null;
    return list(handoffId).find(item => item.attemptId === attemptId) ?? null;
  }

  return { record, list, get, filePath: file };
}
