import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export async function loadRuntimePackage(name, runtimeDir = process.argv[2]) {
  if (typeof runtimeDir !== 'string' || !path.isAbsolute(runtimeDir)) throw new Error('invalid-dsh-runtime-dir');
  const anchor = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  let hostPackage;
  try { hostPackage = JSON.parse(await fs.readFile(anchor, 'utf8')); }
  catch { throw new Error('dsh-runtime-anchor-unavailable'); }
  if (hostPackage.name !== '@deepseek-ai/dsh') throw new Error('invalid-dsh-runtime-anchor');
  const require = createRequire(anchor);
  if (name === 'zod') {
    try {
      // DSH imports Zod as ESM. Reuse that module instead of loading its separate CommonJS entry.
      const manifest = require.resolve('zod/package.json');
      const zodPackage = JSON.parse(await fs.readFile(manifest, 'utf8'));
      if (zodPackage.name === 'zod' && zodPackage.type === 'module'
        && zodPackage.exports?.['.']?.import === './index.js') {
        return await import(pathToFileURL(path.join(path.dirname(manifest), 'index.js')).href);
      }
    } catch {
      // Preserve the original resolution for a package with no usable ESM entry.
    }
  }
  let entry;
  try { entry = require.resolve(name); }
  catch { throw new Error(`dsh-runtime-package-unavailable:${name}`); }
  return import(pathToFileURL(entry).href);
}
