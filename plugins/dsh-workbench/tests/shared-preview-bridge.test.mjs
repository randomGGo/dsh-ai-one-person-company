import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { previewApiMiddleware } from '../src/preview/api.mjs';
import { createSharedBridgeAdapter } from '../src/preview/shared-bridge-adapter.mjs';
import { createSharedBridgeApi, parseSharedPreviewConfig } from '../src/preview/shared-bridge-server.mjs';

const cleanups = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

describe('shared preview bridge', () => {
  it('accepts only an absolute state directory setting', () => {
    expect(parseSharedPreviewConfig(JSON.stringify({ stateDir: path.resolve(os.tmpdir(), 'dsh-workbench') }))).toHaveProperty('stateDir');
    expect(() => parseSharedPreviewConfig('{"stateDir":"relative"}')).toThrow('invalid-shared-preview-config');
    expect(() => parseSharedPreviewConfig('{"stateDir":"C:\\\\data","extra":true}')).toThrow('invalid-shared-preview-config');
  });

  it('forwards an allowlisted action with a server-only bearer token', async () => {
    const token = 'synthetic-bridge-token-value-long-enough-for-validation';
    const port = await startServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        expect(req.url).toBe('/workbench');
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        expect(req.headers.origin).toBeUndefined();
        const payload = JSON.parse(body);
        expect(payload).toEqual({ method: 'getWorkspace', args: [] });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, value: { cards: [{ id: 'synthetic-card' }] } }));
      });
    });
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-shared-bridge-'));
    cleanups.push(() => fs.rm(stateDir, { recursive: true, force: true }));
    await fs.writeFile(path.join(stateDir, 'browser-bridge.json'), JSON.stringify({ port, token }));

    const api = createSharedBridgeApi({ stateDir });
    await expect(api.callFromSameOriginPreview('getWorkspace', [])).resolves.toEqual({ cards: [{ id: 'synthetic-card' }] });
    await expect(api.callFromSameOriginPreview('executeHandoff', ['synthetic-id'])).rejects.toThrow('method-not-allowed');

    const browserPort = await startServer((req, res) => previewApiMiddleware(api)(req, res, () => res.writeHead(404).end()));
    const browserResponse = await fetch(`http://127.0.0.1:${browserPort}/__preview-api/getWorkspace`, {
      method: 'POST', headers: { origin: `http://127.0.0.1:${browserPort}`, 'content-type': 'application/json' }, body: '[]',
    });
    expect(browserResponse.status).toBe(200);
    const browserBody = await browserResponse.text();
    expect(browserBody).toContain('synthetic-card');
    expect(browserBody).not.toContain(token);
    expect(browserBody).not.toContain(stateDir);
    const crossOriginResponse = await fetch(`http://127.0.0.1:${browserPort}/__preview-api/getWorkspace`, {
      method: 'POST', headers: { origin: 'http://example.com', 'content-type': 'application/json' }, body: '[]',
    });
    expect(crossOriginResponse.status).toBe(403);
  });

  it('forwards the task concurrency setting through the allowlisted Owner bridge method', async () => {
    const token = 'synthetic-bridge-concurrency-token-long-enough';
    const port = await startServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        expect(JSON.parse(body)).toEqual({ method: 'setExecutionConcurrency', args: [{ maxConcurrent: 2 }] });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, value: { maxConcurrent: 2 } }));
      });
    });
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-shared-bridge-'));
    cleanups.push(() => fs.rm(stateDir, { recursive: true, force: true }));
    await fs.writeFile(path.join(stateDir, 'browser-bridge.json'), JSON.stringify({ port, token }));

    const api = createSharedBridgeApi({ stateDir });
    expect(typeof createSharedBridgeAdapter().setExecutionConcurrency).toBe('function');
    await expect(api.callFromSameOriginPreview('setExecutionConcurrency', [{ maxConcurrent: 2 }])).resolves.toEqual({ maxConcurrent: 2 });
    await expect(api.callFromSameOriginPreview('executeHandoff', ['synthetic-id'])).rejects.toThrow('method-not-allowed');
  });

  it('fails closed with a safe DSH-open message when the bridge is unavailable', async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-shared-bridge-'));
    cleanups.push(() => fs.rm(stateDir, { recursive: true, force: true }));
    await fs.writeFile(path.join(stateDir, 'browser-bridge.json'), JSON.stringify({ port: 1, token: 'synthetic-token-long-enough-to-pass-validation' }));
    const api = createSharedBridgeApi({ stateDir });
    await expect(api.callFromSameOriginPreview('getWorkspace', [])).rejects.toThrow('DSH 未连接。请打开 DSH 后刷新页面。');
  });
});
