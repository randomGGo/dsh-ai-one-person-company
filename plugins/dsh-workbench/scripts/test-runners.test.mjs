import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { nodeTestFiles, runTestGroups, updaterTestFile } from './test-runners.mjs';
import { recordableSelection, VitestScopeReporter } from './test-evidence.mjs';

function exercise({ args = [], stage = path.resolve('synthetic-stage'), results = [] } = {}) {
  const calls = [];
  const reports = [];
  const stub = (kind, args) => {
    const index = calls.push([kind, args]) - 1;
    const result = results[index] ?? { status: 0 };
    if (result instanceof Error) throw result;
    return result;
  };
  const code = runTestGroups({
    args, stage, runVitest: args => stub('vitest', args), runNode: args => stub('node', args),
    report: message => reports.push(message),
  });
  return { code, calls, reports };
}

const expectedFull = [
  ['vitest', []],
  ['node', ['--test', '--test-concurrency=1', ...nodeTestFiles]],
  ['node', [updaterTestFile]],
];

test('full invocation runs each group exactly once', () => {
  assert.deepEqual(exercise(), { code: 0, calls: expectedFull, reports: [] });
});

test('targeted invocation forwards all flags and runs Vitest only', () => {
  const args = ['staffing-proposal', '-t', 'preview'];
  assert.deepEqual(exercise({ args, stage: '' }), { code: 0, calls: [['vitest', args]], reports: [] });
});

test('records numeric replay options and stops treating arguments as known after an unsupported flag', () => {
  const file = 'plugins/dsh-workbench/tests/task-diagnostics.test.mjs';
  assert.deepEqual(recordableSelection([file, '--maxWorkers=3', '--testTimeout', '15000']), {
    mode: 'targeted', recordedFileFilters: [file], recordedOptions: { maxWorkers: 3, testTimeout: 15000 }, otherArgumentCount: 0,
  });
  assert.deepEqual(recordableSelection([file, '--testNamePattern', 'plugins/dsh-workbench/tests/private.test.mjs']), {
    mode: 'targeted', recordedFileFilters: [file], recordedOptions: {}, otherArgumentCount: 2,
  });
});

test('records Vitest-selected paths and replay options without storing shorthand arguments', () => {
  const reportFile = 'plugins/dsh-workbench/tests/task-review-evidence.test.mjs';
  const deliverablesFile = 'plugins/dsh-workbench/tests/task-deliverables.test.mjs';
  const scope = { selectedFiles: [deliverablesFile, reportFile], unnamedSelectedCount: 0 };
  const args = ['task-review-evidence', '--maxWorkers=2', 'task-deliverables', '--testTimeout', '12000'];
  assert.deepEqual(recordableSelection(args, scope), {
    mode: 'targeted', recordedFileFilters: scope.selectedFiles, recordedOptions: { maxWorkers: 2, testTimeout: 12000 },
    otherArgumentCount: 0, fileFiltersSource: 'vitest-selected-files',
  });
  for (const uncertain of [null, { ...scope, unnamedSelectedCount: 1 },
    { ...scope, selectedFiles: [...scope.selectedFiles, 'plugins/dsh-workbench/tests/unrelated.test.mjs'] }]) {
    assert.deepEqual(recordableSelection(args, uncertain), {
      mode: 'targeted', recordedFileFilters: [], recordedOptions: { maxWorkers: 2, testTimeout: 12000 }, otherArgumentCount: 2,
    });
  }
  const partial = recordableSelection(['task-review-evidence', '--maxWorkers=2', '-t', 'private test name', '--testTimeout=12000'], scope);
  assert.deepEqual(partial, { mode: 'targeted', recordedFileFilters: [], recordedOptions: { maxWorkers: 2 }, otherArgumentCount: 4 });
  assert.equal(JSON.stringify(partial).includes('private test name'), false);
});

test('replays relative path aliases only after confirming the actual Vitest selection', () => {
  const file = 'plugins/dsh-workbench/tests/task-deliverables.test.mjs';
  const scope = { selectedFiles: [file], unnamedSelectedCount: 0 };
  const aliases = [`./${file}`];
  if (process.platform === 'win32') aliases.push(`.\\${file.replaceAll('/', '\\')}`, file.replaceAll('/', '\\'));
  for (const alias of aliases) {
    const args = [alias, '--maxWorkers=2'];
    assert.deepEqual(recordableSelection(args, scope), {
      mode: 'targeted', recordedFileFilters: [file], recordedOptions: { maxWorkers: 2 },
      otherArgumentCount: 0, fileFiltersSource: 'vitest-selected-files',
    });
    assert.deepEqual(recordableSelection(args, { ...scope, selectedFiles: [] }), {
      mode: 'targeted', recordedFileFilters: [], recordedOptions: { maxWorkers: 2 }, otherArgumentCount: 1,
    });
  }
  assert.deepEqual(recordableSelection([`../${file}`], scope), {
    mode: 'targeted', recordedFileFilters: [], recordedOptions: {}, otherArgumentCount: 1,
  });
});

test('turns a known shard into explicit replay paths only with the post-shard selection', () => {
  const chosen = 'plugins/dsh-workbench/tests/task-diagnostics.test.mjs';
  const omitted = 'plugins/dsh-workbench/tests/task-deliverables.test.mjs';
  const scope = { sharded: true, selectedFiles: [chosen], unnamedSelectedCount: 0 };
  const args = [chosen, omitted, '--shard', '1/2', '--maxWorkers=2'];
  const expected = { mode: 'targeted', recordedFileFilters: [chosen], recordedOptions: { maxWorkers: 2 },
    otherArgumentCount: 0, fileFiltersSource: 'vitest-selected-files' };
  assert.deepEqual(recordableSelection(args, scope), expected);
  assert.deepEqual(recordableSelection(['--shard=1/2', '--maxWorkers=2'], scope), expected);
  assert.equal(recordableSelection(args, { ...scope, sharded: false }).otherArgumentCount, 2);
  assert.equal(recordableSelection(args, { ...scope, selectedFiles: [] }).otherArgumentCount, 2);
  assert.equal(recordableSelection([omitted, '--shard=1/2'], scope).otherArgumentCount, 1);
  assert.equal(recordableSelection(['--shard=3/2'], scope).otherArgumentCount, 1);
  assert.equal(recordableSelection(['--shard=1/2', '-t', 'private test'], scope).otherArgumentCount, 3);
});

test('missing B03 fails without silencing or skipping any group', () => {
  const result = exercise({ stage: '' });
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls, expectedFull);
  assert.match(result.reports[0], /B03_MXC_STAGE_PACKAGE/);
});

test('thrown setup, interrupted process and failing updater are all reported', () => {
  const result = exercise({ results: [new Error('ASAR missing'), { status: null, signal: 'SIGTERM' }, { status: 2 }] });
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls, expectedFull);
  assert.equal(result.reports.length, 3);
  assert.match(result.reports[0], /ASAR missing/);
  assert.match(result.reports[1], /SIGTERM/);
  assert.match(result.reports[2], /exit status 2/);
});

test('records runtime status for each invoked group without including error details', () => {
  const groups = [];
  const code = runTestGroups({ args: ['scope-filter'], runVitest: () => ({ status: null, signal: 'SIGTERM' }),
    runNode: () => assert.fail('targeted mode'), report: () => {}, recordGroup: (group) => groups.push(group) });
  assert.equal(code, 1);
  assert.deepEqual(groups, [{ label: 'Vitest', exitCode: null, signal: 'SIGTERM', status: 'interrupted' }]);
});

test('keeps Vitest selection, collection and per-module results distinct', (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-scope-report-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const destination = path.join(directory, 'scope.json');
  const reporter = new VitestScopeReporter(directory, destination);
  const loadedConfig = path.join(directory, 'custom.vitest.mjs');
  fs.writeFileSync(loadedConfig, 'export default {}\n');
  reporter.onInit({ vite: { config: { configFile: loadedConfig } } });
  const selected = { moduleId: path.join(directory, 'only-selected.test.mjs') };
  const collected = { moduleId: path.join(directory, 'collected.test.mjs'), state: () => 'passed',
    children: { allTests: () => ['passed', 'skipped'].map((state) => ({ result: () => ({ state }) })) } };
  reporter.onTestRunStart([collected, selected, { moduleId: path.resolve(directory, '..', 'outside.test.mjs') }]);
  reporter.onTestModuleCollected(collected);
  reporter.onTestRunEnd([collected], [{ message: 'raw test error stays out of this report' }], 'failed');
  const result = JSON.parse(fs.readFileSync(destination, 'utf8'));
  assert.equal(result.configuration, 'custom.vitest.mjs');
  assert.match(result.configurationDigest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(result.selectedFiles, ['collected.test.mjs', 'only-selected.test.mjs']);
  assert.deepEqual(result.discoveredFiles, ['collected.test.mjs']);
  assert.deepEqual(result.missingSelectedFiles, ['only-selected.test.mjs']);
  assert.equal(result.unnamedSelectedCount, 1);
  assert.equal(result.unhandledErrorCount, 1);
  assert.equal(result.modules[0].counts.skipped, 1);
  assert.equal(JSON.stringify(result).includes('raw test error'), false);
});

test('uses the Vitest sequencer result without filling missing shard files from collection', async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-shard-report-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const destination = path.join(directory, 'scope.json');
  const reporter = new VitestScopeReporter(directory, destination);
  const files = ['collected', 'missing', 'other-shard'].map(name => ({ moduleId: path.join(directory, `${name}.test.mjs`) }));
  class ConfiguredSequencer {
    async shard(input) { return input.slice(0, 2); }
    async sort(input) { return [...input].reverse(); }
  }
  const config = { shard: { index: 1, count: 2 }, sequence: { sequencer: ConfiguredSequencer } };
  reporter.onInit({ config });
  reporter.onTestRunStart(files);
  const sequencer = new config.sequence.sequencer();
  const selected = await sequencer.shard(files);
  assert.deepEqual(selected, files.slice(0, 2));
  assert.deepEqual(await sequencer.sort(selected), [files[1], files[0]]);
  reporter.onTestModuleCollected(files[0]);
  reporter.onTestRunEnd([], [], 'passed');
  const result = JSON.parse(fs.readFileSync(destination, 'utf8'));
  assert.equal(result.sharded, true);
  assert.deepEqual(result.selectedFiles, ['collected.test.mjs', 'missing.test.mjs']);
  assert.deepEqual(result.discoveredFiles, ['collected.test.mjs']);
  assert.deepEqual(result.missingSelectedFiles, ['missing.test.mjs']);
});
