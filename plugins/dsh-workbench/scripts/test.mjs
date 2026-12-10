import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runTestGroups } from './test-runners.mjs';
import { createTestEvidence, VITEST_SCOPE_FILE_ENV } from './test-evidence.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { extractAsarPrefix, readAsarEntry } from './asar-reader.mjs';
import { mainRepositoryRoot, testTempRoot } from './artifact-paths.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '../..');
const mainRepo = mainRepositoryRoot(root);
const require = createRequire(path.join(mainRepo, 'package.json'));
const args = process.argv.slice(2);
const evidence = process.env.DSH_WORKBENCH_TEST_EVIDENCE === '1' ? createTestEvidence(repo, args, mainRepo) : null;

function runVitest(args) {
  const vitest = require.resolve('vitest/vitest.mjs');
  const asarPath = process.env.DSH_APP_ASAR;
  if (!asarPath || !path.isAbsolute(asarPath)) throw new Error('Set DSH_APP_ASAR to the absolute path of the supported DSH app.asar to validate the actual Zod schemas.');
  const pkg = JSON.parse(readAsarEntry(asarPath, 'dsh/node_modules/zod/package.json'));
  const zodVersion = require(path.join(root, 'package.json')).peerDependencies.zod;
  if (pkg.name !== 'zod' || pkg.version !== zodVersion) throw new Error(`Expected DSH Zod ${zodVersion}, found ${pkg.version}`);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-zod-'));
  try {
    const prefix = 'dsh/node_modules/zod';
    const extracted = path.join(temp, 'node_modules', 'zod');
    extractAsarPrefix(asarPath, prefix, extracted, (name) => name === `${prefix}/package.json` || (name.startsWith(`${prefix}/`) && /\.(?:c?js)$/.test(name) && !name.includes('/src/')));
    const configFile = path.join(root, 'vitest.config.mjs');
    const scopeFile = path.join(temp, 'vitest-scope.json');
    const env = { ...process.env, DSH_WORKBENCH_TEST_ZOD: path.join(extracted, 'index.js') };
    delete env[VITEST_SCOPE_FILE_ENV];
    if (evidence) env[VITEST_SCOPE_FILE_ENV] = scopeFile;
    const result = spawnSync(process.execPath, [vitest, 'run', '--config', configFile, ...args], {
      cwd: repo,
      stdio: 'inherit',
      env,
    });
    if (evidence) {
      const runnerVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(vitest), 'package.json'), 'utf8')).version;
      let scope = null;
      try { scope = JSON.parse(fs.readFileSync(scopeFile, 'utf8')); } catch { /* No scope report was produced. */ }
      result.workbenchEvidence = { runner: 'Vitest', runnerVersion, configuration: scope?.configuration ?? null,
        configurationDigest: scope?.configurationDigest ?? null, zodFixtureVersion: pkg.version,
        scopeStatus: scope ? 'reported' : 'unavailable', scope };
    }
    return result;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const tempParent = testTempRoot(mainRepo);
fs.mkdirSync(tempParent, { recursive: true });
const testTemp = fs.mkdtempSync(path.join(tempParent, 'dsh-workbench-'));
for (const key of ['TMP', 'TEMP', 'TMPDIR']) process.env[key] = testTemp;

try {
  const exitCode = runTestGroups({
    args,
    stage: process.env.B03_MXC_STAGE_PACKAGE,
    runVitest,
    runNode: (nodeArgs) => {
      const result = spawnSync(process.execPath, nodeArgs, { cwd: repo, stdio: 'inherit' });
      if (evidence) result.workbenchEvidence = {
        runner: nodeArgs[0] === '--test' ? 'Node test runner' : 'Node script', runnerVersion: process.version,
        arguments: nodeArgs, scopeStatus: 'explicit-invocation-only',
      };
      return result;
    },
    recordGroup: evidence ? evidence.recordGroup : undefined,
  });
  if (evidence) {
    const { reference, logDigest } = evidence.finish(exitCode);
    console.log(`[workbench test] Evidence: ${reference}\n[workbench test] SHA-256: ${logDigest}`);
  }
  process.exitCode = exitCode;
} finally {
  fs.rmSync(testTemp, { recursive: true, force: true });
}
