import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadRuntimePackage } from '../src/host/runtime-sdk.mjs';

const fixtures = [];

async function createRuntime({ importEntry = './index.js', esm = true, commonjs = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-runtime-sdk-'));
  fixtures.push(root);
  const modules = path.join(root, 'node_modules');
  const anchor = path.join(modules, '@deepseek-ai', 'dsh');
  const zod = path.join(modules, 'zod');
  await fs.mkdir(anchor, { recursive: true });
  await fs.mkdir(zod);
  await fs.writeFile(path.join(anchor, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
  await fs.writeFile(path.join(zod, 'package.json'), JSON.stringify({
    name: 'zod', version: '4.4.3', type: 'module',
    exports: { '.': { import: importEntry, require: './index.cjs' }, './package.json': './package.json' },
  }));
  if (esm) await fs.writeFile(path.join(zod, 'index.js'), "export const z={entry:'import'};");
  if (commonjs) await fs.writeFile(path.join(zod, 'index.cjs'), "exports.z={entry:'require'};");
  return { root, zod };
}

afterEach(async () => {
  for (const root of fixtures.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('DSH runtime packages', () => {
  it('reuses the ESM instance for the RC5 Zod dependency', async () => {
    const { root, zod } = await createRuntime();
    const existing = await import(pathToFileURL(path.join(zod, 'index.js')).href);
    assert.strictEqual(await loadRuntimePackage('zod', root), existing);
  });

  it('uses the standard package resolution when the declared import entry is different', async () => {
    const { root } = await createRuntime({ importEntry: './other.js' });
    assert.equal((await loadRuntimePackage('zod', root)).z.entry, 'require');
  });

  it('uses the standard package resolution when the known import target is missing', async () => {
    const { root } = await createRuntime({ esm: false });
    assert.equal((await loadRuntimePackage('zod', root)).z.entry, 'require');
  });

  it('reports the dependency unavailable if neither entry can load', async () => {
    const { root } = await createRuntime({ esm: false, commonjs: false });
    await assert.rejects(loadRuntimePackage('zod', root), { message: 'dsh-runtime-package-unavailable:zod' });
  });
});
