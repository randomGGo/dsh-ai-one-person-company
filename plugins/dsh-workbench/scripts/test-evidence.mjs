import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const VITEST_SCOPE_FILE_ENV = 'DSH_WORKBENCH_VITEST_SCOPE_FILE';

export function testRepoRelative(repo, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  const relative = path.relative(repo, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join('/');
}

function isReplayFile(file) {
  return typeof file === 'string' && /^plugins\/dsh-workbench\/tests\/[a-z0-9._/-]+\.test\.mjs$/u.test(file)
    && file.split('/').every(part => part && part !== '.' && part !== '..');
}

export function recordableSelection(args, scope) {
  const recordedFileFilters = [];
  const recordedOptions = {};
  const aliases = [];
  let shardArgumentCount = 0;
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (isReplayFile(arg)) {
      recordedFileFilters.push(arg);
      index += 1;
      continue;
    }
    const alias = (process.platform === 'win32' ? arg.replaceAll('\\', '/') : arg).replace(/^\.\//u, '');
    if (isReplayFile(alias) || /^[a-z0-9][a-z0-9.-]*$/u.test(arg)) {
      aliases.push(alias);
      index += 1;
      continue;
    }
    const shard = /^--shard(?:=(.*))?$/u.exec(arg);
    if (shard) {
      const fraction = /^([1-9][0-9]{0,8})\/([1-9][0-9]{0,8})$/u.exec(shard[1] ?? args[index + 1]);
      if (shardArgumentCount || !fraction || Number(fraction[1]) > Number(fraction[2])) break;
      shardArgumentCount = shard[1] === undefined ? 2 : 1;
      index += shardArgumentCount;
      continue;
    }
    const option = /^--(maxWorkers|testTimeout)(?:=([1-9][0-9]{0,8}))?$/u.exec(arg);
    if (!option || Object.hasOwn(recordedOptions, option[1])) break;
    const value = option[2] ?? args[index + 1];
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,8}$/u.test(value)) break;
    recordedOptions[option[1]] = Number(value);
    index += option[2] ? 1 : 2;
  }
  const selection = { mode: args.length ? 'targeted' : 'full', recordedFileFilters, recordedOptions,
    otherArgumentCount: aliases.length + shardArgumentCount + args.length - index };
  if ((!aliases.length && !shardArgumentCount) || index !== args.length || scope?.unnamedSelectedCount !== 0
    || (shardArgumentCount > 0) !== (scope.sharded === true)) return selection;
  const selected = scope?.selectedFiles;
  const matchesInput = file => recordedFileFilters.includes(file) || aliases.some(filter => file.includes(filter));
  if (!Array.isArray(selected) || !selected.length || !selected.every(isReplayFile) || new Set(selected).size !== selected.length) return selection;
  const matchesSelection = shardArgumentCount
    ? (!recordedFileFilters.length && !aliases.length) || selected.every(matchesInput)
    : selected.every(matchesInput) && recordedFileFilters.every(file => selected.includes(file))
      && aliases.every(filter => selected.some(file => file.includes(filter)));
  if (matchesSelection) {
    return { ...selection, recordedFileFilters: selected, otherArgumentCount: 0, fileFiltersSource: 'vitest-selected-files' };
  }
  return selection;
}

export function createTestEvidence(repo, args, evidenceRepo = repo) {
  const root = fs.realpathSync(evidenceRepo);
  const work = path.join(root, '.work');
  fs.mkdirSync(work, { recursive: true });
  if (testRepoRelative(root, fs.realpathSync(work)) !== '.work') throw new Error('Test evidence work area is redirected.');
  const directory = path.join(work, 'dsh-workbench-test-evidence');
  fs.mkdirSync(directory, { recursive: true });
  const resolved = fs.realpathSync(directory);
  if (testRepoRelative(root, resolved) !== '.work/dsh-workbench-test-evidence') throw new Error('Test evidence directory is redirected.');
  const destination = path.join(fs.mkdtempSync(path.join(resolved, 'run-')), 'run.json');
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  const git = (command) => spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...command],
    { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 3000, env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'] });
  const head = git(['rev-parse', '--verify', 'HEAD']);
  const dirty = git(['status', '--porcelain', '--untracked-files=normal']);
  const startedAt = new Date().toISOString();
  const groups = [];
  return {
    recordGroup(group) { groups.push(group); },
    finish(exitCode) {
      const finishedHead = git(['rev-parse', '--verify', 'HEAD']);
      const finishedDirty = git(['status', '--porcelain', '--untracked-files=normal']);
      const data = { schemaVersion: 1, origin: 'dsh-workbench-test-launcher',
        verificationType: 'offline', startedAt, finishedAt: new Date().toISOString(), exitCode,
        source: { commit: head.status === 0 ? head.stdout.trim() : null, dirty: dirty.status === 0 ? Boolean(dirty.stdout.trim()) : null,
          finishedCommit: finishedHead.status === 0 ? finishedHead.stdout.trim() : null,
          finishedDirty: finishedDirty.status === 0 ? Boolean(finishedDirty.stdout.trim()) : null },
        environment: { platform: process.platform, architecture: process.arch, osRelease: os.release(), nodeVersion: process.version },
        selection: recordableSelection(args, groups.find(group => group.runner === 'Vitest')?.scope), groups };
      const payload = JSON.stringify(data) + '\n';
      fs.writeFileSync(destination, payload, { encoding: 'utf8', flag: 'wx' });
      return { reference: testRepoRelative(root, destination), logDigest: createHash('sha256').update(payload).digest('hex') };
    },
  };
}

export class VitestScopeReporter {
  constructor(repo, destination) {
    this.repo = repo;
    this.destination = destination;
    this.collected = new Set();
  }

  onInit(vitest) {
    this.sharded = Boolean(vitest.config?.shard);
    if (this.sharded) {
      const reporter = this;
      const Sequencer = vitest.config.sequence.sequencer;
      // Vitest announces the full selection before its sequencer applies the shard.
      vitest.config.sequence.sequencer = class extends Sequencer {
        async shard(specifications) {
          const selected = await super.shard(specifications);
          reporter.selected ??= new Set();
          for (const spec of selected) reporter.selected.add(spec.moduleId);
          return selected;
        }
      };
    }
    const configFile = vitest.vite?.config?.configFile;
    if (!configFile) return;
    try {
      const resolved = fs.realpathSync(configFile);
      const configuration = testRepoRelative(fs.realpathSync(this.repo), resolved);
      if (configuration) this.configuration = { configuration,
        configurationDigest: createHash('sha256').update(fs.readFileSync(resolved)).digest('hex') };
    } catch { /* The loaded configuration identity is unavailable. */ }
  }

  onTestRunStart(specifications) {
    this.selected = this.sharded ? null : new Set(specifications.map((spec) => spec.moduleId));
    this.collected.clear();
  }

  onTestModuleCollected(module) {
    this.collected.add(module.moduleId);
  }

  onTestRunEnd(modules, errors, reason) {
    if (this.sharded && !this.selected) return;
    const names = (ids) => [...new Set([...ids].map((id) => testRepoRelative(this.repo, id)).filter(Boolean))].sort();
    const reported = modules.flatMap((module) => {
      const file = testRepoRelative(this.repo, module.moduleId);
      if (!file) return [];
      const counts = { passed: 0, failed: 0, skipped: 0, pending: 0, unknown: 0 };
      for (const test of module.children.allTests()) {
        const state = test.result()?.state;
        counts[Object.hasOwn(counts, state) ? state : 'unknown'] += 1;
      }
      return [{ file, state: module.state(), counts }];
    });
    const selected = this.selected ?? new Set();
    const selectedFiles = names(selected);
    const discoveredFiles = names(this.collected);
    const selectedPaths = new Set(selectedFiles);
    const discoveredPaths = new Set(discoveredFiles);
    fs.writeFileSync(this.destination, JSON.stringify({ ...this.configuration, reason, unhandledErrorCount: errors.length,
      ...(this.sharded ? { sharded: true } : {}),
      selectedFiles, discoveredFiles, unnamedSelectedCount: selected.size - selectedFiles.length,
      unnamedDiscoveredCount: this.collected.size - discoveredFiles.length,
      missingSelectedFiles: selectedFiles.filter((file) => !discoveredPaths.has(file)),
      unexpectedDiscoveredFiles: discoveredFiles.filter((file) => !selectedPaths.has(file)),
      modules: reported.sort((left, right) => left.file.localeCompare(right.file)) }), { encoding: 'utf8', flag: 'wx' });
  }
}
