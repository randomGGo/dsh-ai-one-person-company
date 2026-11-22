import { it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { buildSync } = createRequire(import.meta.url)('esbuild');

it('keeps the optional browser dependency deferred in the actual bundled module', () => {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/preview/douyin-browser.mjs', import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', write: false, metafile: true,
  });
  const imports = Object.values(result.metafile.outputs).flatMap((output) => output.imports)
    .filter((item) => item.path === 'playwright-core');
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.every((item) => item.kind === 'dynamic-import')).toBe(true);
});
