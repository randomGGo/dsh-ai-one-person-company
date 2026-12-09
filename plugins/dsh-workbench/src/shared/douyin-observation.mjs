export const DOUYIN_AUDIENCE_METRICS = {
  totalFollowers: '总粉丝量',
  netFollowerChange: '粉丝净增',
  followersGained: '新增粉丝',
  followersLost: '流失粉丝',
};

export const DOUYIN_WORK_METRICS = {
  playCount: '播放',
  likeCount: '点赞',
  commentCount: '评论',
  shareCount: '分享',
  favoriteCount: '收藏',
  completionRate: '完播率',
  twoSecondBounceRate: '2 秒跳出率',
  followersGained: '作品带来粉丝',
};

export const DOUYIN_PROJECT_METRICS = {
  playCount: '播放量', followersGained: '作品带来关注', favoriteCount: '收藏', shareCount: '转发', commentCount: '评论',
};

const DOUYIN_ACCOUNT_ACTION_STATUSES = new Set([
  'disconnected', 'login_required', 'verification_required', 'account_changed', 'account_identity_unknown', 'login_window_open',
]);

export function douyinObservationNeedsAccountCheck(status) {
  return DOUYIN_ACCOUNT_ACTION_STATUSES.has(status);
}

export function isDouyinReleaseTime(value) {
  return typeof value === 'string' && value.length === 5 && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function latestThreeDouyinWorks(works) {
  const datesWithoutTime = new Set(works.filter(work => !isDouyinReleaseTime(work.releaseTime)).map(work => work.releaseDate));
  return [...works].sort((left, right) => right.releaseDate.localeCompare(left.releaseDate)
    || (datesWithoutTime.has(left.releaseDate) ? 0 : right.releaseTime.localeCompare(left.releaseTime)))
    .slice(0, 3).map(work => ({ ...work, metrics: Object.fromEntries(Object.entries(work.metrics)
      .filter(([key]) => Object.hasOwn(DOUYIN_PROJECT_METRICS, key))) }));
}

export function verifiedLatestThreeDouyinWorks(works) {
  const selected = latestThreeDouyinWorks(works);
  if (works.length <= selected.length) return selected;
  const boundary = selected.at(-1);
  const sameDay = works.filter(work => work.releaseDate === boundary.releaseDate);
  const kept = selected.filter(work => work.releaseDate === boundary.releaseDate).length;
  if (sameDay.length === kept) return selected;
  if (!sameDay.every(work => isDouyinReleaseTime(work.releaseTime))
    || sameDay.filter(work => work.releaseTime >= boundary.releaseTime).length !== kept) return null;
  return selected;
}

export function douyinSourceKind(source) {
  return source?.kind === 'sample' ? '合成演练数据' : source?.kind === 'manual' ? '手工导入' : '创作者页面观察';
}

export function douyinDraftSources(evidence) {
  if (evidence?.source) return [['来源', evidence.source]];
  return [['试验来源', evidence?.trialSource], ['基线来源', evidence?.baselineSource]].filter(([, source]) => source);
}

export function douyinDraftUsesSample(draft) {
  return douyinDraftSources(draft?.evidence).some(([, source]) => source.kind === 'sample');
}

export function sameObservedWork(left, right) {
  return left.workId && right.workId ? left.workId === right.workId : left.title === right.title && left.releaseDate === right.releaseDate;
}
