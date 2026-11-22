import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createLocalDocumentLibrary } from '../src/host/local-document-library.mjs';

it('cancels a real owned parser stand-in and waits for OS exit before settling', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-document-process-'));
  let child;
  let closed;
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const operationId = '33333333-3333-3333-3333-333333333333';
  const library = createLocalDocumentLibrary({ stateDir, isOwnerAction: () => true,
    spawnProcess(_command, _args, options) {
      const args = ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'];
      child = spawn(process.execPath, args, options);
      closed = once(child, 'close');
      child.once('spawn', () => {
        process.stdout.write(JSON.stringify({ purpose: 'synthetic import parser stand-in', pid: child.pid,
          parentPid: process.pid, startedAt: new Date().toISOString(), command: [process.execPath, ...args] }) + '\n');
        notifyStarted();
      });
      return child;
    },
  });
  try {
    const preview = library.preview({ name: 'synthetic.txt', lastModified: 1,
      base64: Buffer.from('Synthetic selected text only').toString('base64'), operationId });
    const cancelled = expect(preview).rejects.toThrow('import-preview-cancelled');
    await started;
    expect(() => process.kill(child.pid, 0)).not.toThrow();
    expect(library.cancelPreview(operationId)).toBe(true);
    await cancelled;
    await closed;
    let code;
    try { process.kill(child.pid, 0); } catch (error) { code = error.code; }
    expect(code).toBe('ESRCH');
    expect(await fs.readdir(stateDir)).toEqual([]);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (closed) await closed;
    await library.close();
    const resolved = path.resolve(stateDir);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('dsh-document-process-')) {
      throw new Error('unexpected-synthetic-state-directory');
    }
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
