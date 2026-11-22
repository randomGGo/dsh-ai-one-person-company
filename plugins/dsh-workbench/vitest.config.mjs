import { fileURLToPath } from 'node:url';
import { configDefaults } from 'vitest/config';
import { nodeTestFiles, updaterTestFile } from './scripts/test-runners.mjs';
import { VITEST_SCOPE_FILE_ENV, VitestScopeReporter } from './scripts/test-evidence.mjs';

const scopeFile = process.env[VITEST_SCOPE_FILE_ENV];

export default {
  resolve: { alias: { zod: process.env.DSH_WORKBENCH_TEST_ZOD } },
  test: {
    include: ['plugins/dsh-workbench/tests/**/*.test.mjs'],
    exclude: [...configDefaults.exclude, ...nodeTestFiles, updaterTestFile],
    environment: 'node',
    ...(scopeFile ? { reporters: ['default', new VitestScopeReporter(fileURLToPath(new URL('../..', import.meta.url)), scopeFile)] } : {}),
  },
};
