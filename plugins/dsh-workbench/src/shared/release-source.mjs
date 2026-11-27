export const RELEASE_OWNER = 'randomGGo';
export const RELEASE_REPO = 'dsh-ai-one-person-company';
export const RELEASE_REPOSITORY = `${RELEASE_OWNER}/${RELEASE_REPO}`;

export const UPDATE_BASELINE_LABEL_PREFIX = 'workbench-from:';

export function updateBaselineLabel(installPolicy, dshCompatibility) {
  return `${UPDATE_BASELINE_LABEL_PREFIX}${installPolicy.previousVersion}/${installPolicy.previousCommit}/${dshCompatibility}`;
}
