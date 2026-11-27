export const WORKFLOW_RUN_TARGETS = Object.freeze({ offline: '离线或隔离验证', windows_dsh: 'Windows DSH 实机验收', other: '其他环境' });
export const WORKFLOW_RUN_FIELDS = Object.freeze({
  sourceCommit: { label: '源码提交', limit: 40 },
  runner: { label: '实际运行器与版本', limit: 240 },
  configuration: { label: '运行配置与工作目录', limit: 600 },
  command: { label: '复跑命令或操作步骤', limit: 1000 },
  selectedScope: { label: '计划检查范围', limit: 24000 },
  discoveredScope: { label: '实际发现范围', limit: 24000 },
});

export const isRegisteredTestReport = (file, digest) => typeof file === 'string'
  && /^\.work\/dsh-workbench-test-evidence\/run-[a-z0-9]{6}\/run\.json$/iu.test(file)
  && typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest);

const scopeSet = (text) => new Set(text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean));

export function compareWorkflowRunScopes(reproduction) {
  if (!reproduction?.discoveredScope?.trim() || !reproduction?.selectedScope?.trim()) return null;
  const planned = scopeSet(reproduction.selectedScope);
  const discovered = scopeSet(reproduction.discoveredScope);
  return { missing: [...planned].filter((item) => !discovered.has(item)), extra: [...discovered].filter((item) => !planned.has(item)) };
}

export function workflowRunScopeMatches(reproduction) {
  const difference = compareWorkflowRunScopes(reproduction);
  return Boolean(difference && difference.missing.length === 0 && difference.extra.length === 0);
}

export function workflowRunReproductionValid(run) {
  return Boolean(run && typeof run.target === 'string' && Object.hasOwn(WORKFLOW_RUN_TARGETS, run.target)
    && typeof run.sourceCommit === 'string' && /^[a-f0-9]{40}$/iu.test(run.sourceCommit.trim())
    && Object.entries(WORKFLOW_RUN_FIELDS).every(([key, { limit }]) => {
      if (key === 'discoveredScope' && run[key] === undefined) return true;
      if (typeof run[key] !== 'string') return false;
      const value = run[key].trim();
      return value.length <= limit && (key === 'discoveredScope' || value.length > 0);
    }));
}

function workflowReviewEntries(review, { attempt, resultDigest }) {
  if (!review || !resultDigest || review.attempt !== attempt || review.resultDigest !== resultDigest) return [];
  return [review, ...(review.history ?? []).slice().reverse()]
    .filter(entry => entry.attempt === attempt && entry.resultDigest === resultDigest);
}

const isExecutedCheck = check => check?.method === 'run' && ['passed', 'failed'].includes(check.runEvidence?.status);

export function workflowRunChecks(review, binding, { preferExecuted = false } = {}) {
  const checks = new Map();
  for (const entry of workflowReviewEntries(review, binding)) {
    for (const check of entry.checks ?? []) {
      if (!check.runEvidence) continue;
      const latest = checks.get(check.itemId);
      if (!latest || (preferExecuted && !isExecutedCheck(latest) && isExecutedCheck(check))) checks.set(check.itemId, check);
    }
  }
  return [...checks.values()];
}

export function workflowHistoricalFileReports(review, binding) {
  const reports = new Map();
  for (const entry of workflowReviewEntries(review, binding)) {
    for (const { method, fileVersion, runEvidence } of entry.checks ?? []) {
      if (method !== 'run' || !isRegisteredTestReport(runEvidence?.reference, runEvidence?.logDigest)
        || typeof fileVersion !== 'string' || !/^[a-f0-9]{40}$/iu.test(fileVersion)) continue;
      const { reference, logDigest } = runEvidence;
      const id = `${reference}:${logDigest}`;
      if (!reports.has(id)) reports.set(id, { id, reference, logDigest, fileVersion });
    }
  }
  return [...reports.values()];
}

export function workflowRunFileEvidence(review, { attempt, resultDigest, file, logDigest }) {
  if (logDigest !== undefined) {
    const registered = workflowReviewEntries(review, { attempt, resultDigest }).some(entry =>
      entry.checks?.some(check => check.runEvidence?.reference === file && check.runEvidence.logDigest === logDigest));
    return { registered, digest: registered ? logDigest : null };
  }
  const runs = workflowRunChecks(review, { attempt, resultDigest }).filter(check => check.runEvidence.reference === file);
  const digests = new Set(runs.map(check => check.runEvidence.logDigest).filter(Boolean));
  const digest = digests.size === 1 ? [...digests][0] : null;
  return { registered: runs.length > 0, digest: typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) ? digest : null };
}

export function workflowReviewForAgent(review) {
  const checks = review.checks?.map((check) => {
    if (!check.runEvidence?.reproduction) return check;
    const { reproduction, ...runEvidence } = check.runEvidence;
    return { ...check, runEvidence };
  });
  return { ...review, ...(checks ? { checks } : {}),
    ...(review.history ? { history: review.history.map(workflowReviewForAgent) } : {}) };
}
