const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const testStatuses = new Set(['passed', 'failed', 'interrupted', 'unavailable']);
const resultKeys = ['passed', 'failed', 'skipped', 'pending', 'unknown'];
const replayOptions = new Set(['maxWorkers', 'testTimeout']);

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const commit = value => typeof value === 'string' && commitPattern.test(value) ? value : null;
const dirty = value => typeof value === 'boolean' ? value : null;
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 100 && !/[\x00-\x1f\x7f]/u.test(value)
  ? value : null;

function scopePaths(paths) {
  if (!Array.isArray(paths) || paths.length > 600 || paths.some(path => typeof path !== 'string' || path.length > 280
    || /[\\:\x00-\x1f\x7f]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..'))) return null;
  const unique = new Set(paths);
  return unique.size === paths.length ? unique : null;
}

function surveyScope(group) {
  if (group.scopeStatus !== 'reported') return null;
  const scope = group.scope;
  const selected = scopePaths(scope?.selectedFiles);
  const discovered = scopePaths(scope?.discoveredFiles);
  if (!selected || !discovered || !isCount(scope.unnamedSelectedCount)
    || !isCount(scope.unnamedDiscoveredCount) || !isCount(scope.unhandledErrorCount)) return null;

  const modules = Array.isArray(scope.modules) && scope.modules.length <= discovered.size ? scope.modules : [];
  const results = Object.fromEntries(resultKeys.map(key => [key, 0]));
  const countedFiles = new Set();
  const issueFiles = [];
  for (const module of modules) {
    if (!discovered.has(module?.file) || countedFiles.has(module.file)
      || !resultKeys.every(key => isCount(module.counts?.[key]) && module.counts[key] <= 1_000_000)) continue;
    for (const key of resultKeys) results[key] += module.counts[key];
    countedFiles.add(module.file);
    if (module.state === 'failed' || resultKeys.slice(1).some(key => module.counts[key] > 0)) {
      issueFiles.push({ file: module.file, failedModule: module.state === 'failed',
        counts: Object.fromEntries(resultKeys.map(key => [key, module.counts[key]])) });
    }
  }
  return {
    selectedFiles: [...selected],
    discoveredFiles: [...discovered],
    missing: [...selected].filter(file => !discovered.has(file)),
    extra: [...discovered].filter(file => !selected.has(file)),
    unnamedSelectedCount: scope.unnamedSelectedCount,
    unnamedDiscoveredCount: scope.unnamedDiscoveredCount,
    unhandledErrorCount: scope.unhandledErrorCount,
    resultFileCount: countedFiles.size,
    results,
    issueFiles,
  };
}

function readReplay(selection, groups) {
  if (!isCount(selection?.otherArgumentCount) || !['full', 'targeted'].includes(selection.mode)
    || !selection.recordedOptions || typeof selection.recordedOptions !== 'object' || Array.isArray(selection.recordedOptions)) return null;
  const filters = scopePaths(selection.recordedFileFilters);
  const options = Object.entries(selection.recordedOptions);
  if (!filters || [...filters].some(file => !/^plugins\/dsh-workbench\/tests\/[a-z0-9._/-]+\.test\.mjs$/u.test(file))
    || options.some(([key, value]) => !replayOptions.has(key) || !isCount(value) || value === 0 || value > 999_999_999)) return null;
  const filterSource = selection.fileFiltersSource;
  if (filterSource !== undefined && filterSource !== 'vitest-selected-files') return null;
  const args = [...filters, ...options.map(([key, value]) => `--${key}=${value}`)];
  const vitest = groups.find(group => group.runner === 'Vitest' && group.configurationDigest
    && group.configuration === 'plugins/dsh-workbench/vitest.config.mjs');
  const fromVitest = filterSource === 'vitest-selected-files';
  const selected = vitest?.scope;
  const filtersConfirmed = !fromVitest || (selection.mode === 'targeted' && selected?.unnamedSelectedCount === 0
    && filters.size > 0 && filters.size === selected.selectedFiles.length && selected.selectedFiles.every(file => filters.has(file)));
  const compatibleMode = selection.mode === 'full' ? args.length === 0 : args.length > 0;
  return { mode: selection.mode, otherArgumentCount: selection.otherArgumentCount,
    ...(fromVitest ? { fileFiltersFromVitest: true } : {}),
    command: vitest && filtersConfirmed && compatibleMode && selection.otherArgumentCount === 0
      ? ['node', 'plugins/dsh-workbench/scripts/test.mjs', ...args].join(' ') : null };
}

export function readLocalTestEvidenceSummary(payload) {
  let report;
  try { report = JSON.parse(payload); } catch { return null; }
  if (report?.schemaVersion !== 1 || report.origin !== 'dsh-workbench-test-launcher'
    || report.verificationType !== 'offline' || ![0, 1].includes(report.exitCode)
    || !Array.isArray(report.groups) || !report.groups.length || report.groups.length > 4) return null;
  const groups = [];
  for (const group of report.groups) {
    const name = label(group?.label);
    if (!name || !testStatuses.has(group.status)) return null;
    const vitest = group.runner === 'Vitest';
    const scope = vitest ? surveyScope(group) : null;
    const reportedCounts = Object.fromEntries(resultKeys.flatMap(key => {
      const value = group.counts?.[key];
      return isCount(value) && value <= 1_000_000 ? [[key, value]] : [];
    }));
    const counts = scope?.resultFileCount && scope.resultFileCount === scope.discoveredFiles.length
      && scope.unnamedDiscoveredCount === 0 ? scope.results : reportedCounts;
    groups.push({
      name,
      status: group.status,
      ...(Object.keys(counts).length ? { counts } : {}),
      runner: label(group.runner),
      runnerVersion: label(group.runnerVersion),
      configuration: label(group.configuration),
      configurationDigest: typeof group.configurationDigest === 'string' && /^[a-f0-9]{64}$/u.test(group.configurationDigest)
        ? group.configurationDigest : null,
      zodFixtureVersion: vitest && typeof group.zodFixtureVersion === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/u.test(group.zodFixtureVersion)
        ? group.zodFixtureVersion : null,
      scopeStatus: scope ? 'reported' : vitest ? 'unavailable'
        : group.scopeStatus === 'explicit-invocation-only' ? 'explicit-invocation-only' : 'unavailable',
      scope,
    });
  }
  const environment = report.environment;
  return {
    exitCode: report.exitCode,
    source: {
      commit: commit(report.source?.commit),
      dirty: dirty(report.source?.dirty),
      finishedCommit: commit(report.source?.finishedCommit),
      finishedDirty: dirty(report.source?.finishedDirty),
    },
    environment: [environment?.platform, environment?.architecture, environment?.osRelease, environment?.nodeVersion]
      .map(label).filter(Boolean).join(' · '),
    replay: readReplay(report.selection, groups),
    groups,
  };
}
