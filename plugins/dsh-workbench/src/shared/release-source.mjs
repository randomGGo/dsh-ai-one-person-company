export const RELEASE_OWNER = 'randomGGo';
export const RELEASE_REPO = 'dsh-ai-one-person-company';
export const RELEASE_REPOSITORY = `${RELEASE_OWNER}/${RELEASE_REPO}`;

export const UPDATE_BASELINE_LABEL_PREFIX = 'workbench-from:';

export function updateBaselineLabel(installPolicy, dshCompatibility) {
  return `${UPDATE_BASELINE_LABEL_PREFIX}${installPolicy.previousVersion}/${installPolicy.previousCommit}/${dshCompatibility}`;
}

export function validVersion(value) {
  return typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value)
    && !value.slice(value.indexOf('-') + 1).split('.').some((id) => /^0\d+$/.test(id));
}

export function compareVersions(left, right) {
  const parse = (value) => {
    const dash = value.indexOf('-');
    return { core: (dash < 0 ? value : value.slice(0, dash)).split('.').map(BigInt),
      prerelease: dash < 0 ? null : value.slice(dash + 1).split('.') };
  };
  const a = parse(left); const b = parse(right);
  const cmp = (x, y) => x === y ? 0 : x > y ? 1 : -1;
  for (let i = 0; i < 3; i += 1) if (a.core[i] !== b.core[i]) return cmp(a.core[i], b.core[i]);
  if (!a.prerelease || !b.prerelease) return a.prerelease === b.prerelease ? 0 : a.prerelease ? -1 : 1;
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i += 1) {
    const x = a.prerelease[i]; const y = b.prerelease[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x); const yn = /^\d+$/.test(y);
    return xn && yn ? cmp(BigInt(x), BigInt(y)) : xn !== yn ? (xn ? -1 : 1) : cmp(x, y);
  }
  return cmp(a.prerelease.length, b.prerelease.length);
}

export function validStableNoticeVersion(value) {
  return validVersion(value) && !value.includes('-');
}

export function stableNoticeFitsPackage(noticeVersion, packageVersion) {
  return validStableNoticeVersion(noticeVersion) && validVersion(packageVersion)
    && compareVersions(noticeVersion, packageVersion) <= 0;
}
