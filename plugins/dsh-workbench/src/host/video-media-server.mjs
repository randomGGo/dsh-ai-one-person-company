import { createServer } from 'node:http';
import fs, { createReadStream } from 'node:fs';
import path from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';
import { sha256File } from './video-renderer.mjs';

const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_MEDIA_BYTES = 512 * 1024 * 1024;

function send(response, status, headers = {}) {
  response.writeHead(status, { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'cross-origin', ...headers });
  response.end();
}

function byteRange(value, size) {
  if (typeof value !== 'string') return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[2] && match[1] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return false;
  return { start, end: Math.min(end, size - 1) };
}

export function createVideoMediaServer({ now = Date.now, makeToken = () => randomBytes(32).toString('base64url') } = {}) {
  const tokens = new Map();
  let server = null;
  let baseUrl = null;
  let closed = false;

  async function start() {
    if (closed) throw new Error('video-media-server-closed');
    if (server) return;
    server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const entry = url.pathname.startsWith('/video/') ? tokens.get(url.pathname.slice('/video/'.length)) : null;
      if ((request.method !== 'GET' && request.method !== 'HEAD') || !entry) return send(response, 404);
      if (request.socket.remoteAddress !== '127.0.0.1' && request.socket.remoteAddress !== '::1'
        && request.socket.remoteAddress !== '::ffff:127.0.0.1') return send(response, 403);
      if (entry.expiresAt <= now()) { tokens.delete(url.pathname.slice('/video/'.length)); return send(response, 410); }

      let fd;
      try {
        fd = fs.openSync(entry.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.size !== BigInt(entry.size) || stat.dev !== entry.dev || stat.ino !== entry.ino
          || Number(stat.mtimeMs) !== entry.mtimeMs) {
          fs.closeSync(fd);
          return send(response, 410);
        }
        const range = byteRange(request.headers.range, entry.size);
        if (range === false) {
          fs.closeSync(fd);
          return send(response, 416, { 'content-range': `bytes */${entry.size}`, 'accept-ranges': 'bytes' });
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? entry.size - 1;
        const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes',
          ...(url.searchParams.get('download') === '1' ? { 'content-disposition': `attachment; filename="${entry.handoffId}.mp4"` } : {}),
          'content-length': String(end - start + 1), ...(range ? { 'content-range': `bytes ${start}-${end}/${entry.size}` } : {}) };
        if (request.method === 'HEAD') {
          fs.closeSync(fd);
          response.writeHead(range ? 206 : 200, { 'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
            'cross-origin-resource-policy': 'cross-origin', ...headers });
          response.end();
          return;
        }
        const stream = createReadStream(entry.path, { fd, autoClose: true, start, end });
        stream.on('error', () => { if (!response.headersSent) send(response, 500); else response.destroy(); });
        response.writeHead(range ? 206 : 200, { 'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
          'cross-origin-resource-policy': 'cross-origin', ...headers });
        stream.pipe(response);
      } catch {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
        if (!response.headersSent) send(response, 404);
        else response.destroy();
      }
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(randomInt(49152, 65536), '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }

  async function issue({ handoffId, artifactPath, digest }) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(handoffId ?? '') || !/^[a-f0-9]{64}$/i.test(digest ?? '')
      || path.extname(artifactPath ?? '').toLowerCase() !== '.mp4') {
      throw new Error('video-playback-binding-invalid');
    }
    const real = fs.realpathSync.native(artifactPath);
    if (path.resolve(real) !== path.resolve(artifactPath)) throw new Error('video-playback-path-invalid');
    const stat = fs.statSync(real, { bigint: true });
    if (!stat.isFile() || stat.size <= 0n || stat.size > BigInt(MAX_MEDIA_BYTES)
      || sha256File(real) !== digest.toLowerCase()) throw new Error('video-playback-file-unverified');
    await start();
    for (const [key, value] of tokens) if (value.expiresAt <= now()) tokens.delete(key);
    const token = makeToken();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token) || tokens.has(token)) throw new Error('video-playback-token-invalid');
    const expiresAt = now() + TOKEN_TTL_MS;
    tokens.set(token, { handoffId, path: real, digest: digest.toLowerCase(), size: Number(stat.size),
      dev: stat.dev, ino: stat.ino, mtimeMs: Number(stat.mtimeMs), expiresAt });
    return { handoffId, artifactPath: real, digest: digest.toLowerCase(), playable: true,
      url: `${baseUrl}/video/${token}`, downloadUrl: `${baseUrl}/video/${token}?download=1`, expiresAt };
  }

  async function close() {
    closed = true;
    tokens.clear();
    if (!server) return;
    const closing = server;
    server = null;
    baseUrl = null;
    const stopped = new Promise(resolve => closing.close(() => resolve()));
    closing.closeAllConnections?.();
    await stopped;
  }

  return { issue, close };
}
