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

export function latestThreeDouyinWorks(works) {
  return [...works].sort((left, right) => right.releaseDate.localeCompare(left.releaseDate)).slice(0, 3)
    .map(work => ({ ...work, metrics: Object.fromEntries(Object.entries(work.metrics)
      .filter(([key]) => Object.hasOwn(DOUYIN_PROJECT_METRICS, key))) }));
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
