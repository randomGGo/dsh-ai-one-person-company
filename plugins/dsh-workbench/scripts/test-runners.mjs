import path from 'node:path';

const testDir = 'plugins/dsh-workbench/tests';
export const nodeTestFiles = [
  `${testDir}/agent-preset-acceptance-v2.test.mjs`,
  `${testDir}/mxc-fixed-contract-provider.test.mjs`,
  `${testDir}/os-isolation-runner.test.mjs`,
  `${testDir}/runtime-sdk.test.mjs`,
];
export const updaterTestFile = `${testDir}/plugin-updater.test.mjs`;

export function runTestGroups({ args, stage, runVitest, runNode, report = console.error, recordGroup }) {
  let failed = false;
  function run(label, action) {
    let result;
    try {
      result = action();
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(result.signal ? `terminated by ${result.signal}` : `exit status ${result.status ?? 'unknown'}`);
      }
    } catch (error) {
      failed = true;
      report(`[workbench test] ${label}: ${error.message}`);
    } finally {
      recordGroup?.({ label, exitCode: result?.status ?? null, signal: result?.signal ?? null,
        status: !result || result.error ? 'unavailable' : result.status === 0 ? 'passed' : result.signal ? 'interrupted' : 'failed',
        ...(result?.workbenchEvidence ?? {}) });
    }
  }

  if (args.length === 0 && !path.isAbsolute(stage ?? '')) {
    failed = true;
    report('[workbench test] Set B03_MXC_STAGE_PACKAGE to the absolute path of the verified B03 staged package.');
    recordGroup?.({ label: 'B03 stage prerequisite', status: 'unavailable', exitCode: null, signal: null });
  }
  run('Vitest', () => runVitest(args));
  if (args.length === 0) {
    run('Node test runner', () => runNode(['--test', '--test-concurrency=1', ...nodeTestFiles]));
    run('updater', () => runNode([updaterTestFile]));
  }
  return failed ? 1 : 0;
}
