import fs from 'node:fs';
import path from 'node:path';
import { isDouyinReleaseTime, sameObservedWork, verifiedLatestThreeDouyinWorks } from '../shared/douyin-observation.mjs';

export const DOUYIN_CREATOR_MANAGE_URL = 'https://creator.douyin.com/creator-micro/content/manage';
export const DOUYIN_CREATOR_DATA_URL = 'https://creator.douyin.com/creator-micro/data-center/operation';
export const DOUYIN_SITE_COMPATIBILITY = 'pending_real_browser_check';

const MANAGE_PATH = new URL(DOUYIN_CREATOR_MANAGE_URL).pathname;
const DATA_PATH = new URL(DOUYIN_CREATOR_DATA_URL).pathname;
const WORK_CARD = '.video-card-content-Xt386b';
const WORK_METRICS = '.metric-container-bHCadN';
const DOUYIN_PUBLICATION_TEXT = /(\d{4})(?:年|[-/])\s*(\d{1,2})(?:月|[-/])\s*(\d{1,2})日?(?:[T\s]+(\d{1,2})[:：](\d{2})(?!\d))?/;
const WORK_FIELDS = {
  播放: 'playCount',
  点赞: 'likeCount',
  评论: 'commentCount',
  分享: 'shareCount',
  收藏: 'favoriteCount',
  完播率: 'completionRate',
  '2秒跳出率': 'twoSecondBounceRate',
  吸粉量: 'followersGained',
};
const AUDIENCE_FIELDS = { 总粉丝量: 'totalFollowers', 粉丝净增: 'netFollowerChange', 吸粉量: 'followersGained', 脱粉量: 'followersLost' };

export function classifyDouyinPage({ url, title = '', text = '', expectedPath }) {
  const current = safeUrl(url);
  const visible = `${title}\n${text}`;
  if (/安全验证|拖动滑块|完成验证|请完成验证|验证码/.test(visible)) return 'verification_required';
  if (/扫码登录|请登录|登录后|登录抖音|账号登录/.test(visible) || /(?:^|\/)login(?:\/|$)/i.test(current?.pathname ?? '')) return 'login_required';
  if (!current || current.hostname !== 'creator.douyin.com' || current.pathname !== expectedPath) return 'unknown_page';
  return 'ready';
}

export function parseDouyinMetricText(text, fields) {
  const metrics = {};
  const valuePattern = '([+\\-]?\\d[\\d,.]*(?:\\s*(?:万|亿))?\\s*%?)';
  for (const [label, field] of Object.entries(fields).sort((a, b) => b[0].length - a[0].length)) {
    const match = String(text ?? '').match(new RegExp(`(?:^|[\\s：:])${escapeRegExp(label)}[\\s：:]*${valuePattern}`));
    if (match) metrics[field] = match[1].replace(/\s+/g, '');
  }
  return metrics;
}

export function parseDouyinWorks(cards, { now = new Date(), selectedWork = null, empty = false, latestThree = false } = {}) {
  if (!cards.length && !empty) return { status: 'layout_changed', works: [] };
  const parsed = [];
  for (const card of cards) {
    const visibility = /私密/.test(card.text ?? '') ? 'private' : /已发布/.test(card.text ?? '') ? 'published' : null;
    if (visibility === 'private') continue;
    if (visibility !== 'published') return { status: 'layout_changed', works: [] };
    const title = clean(card.title);
    const { releaseDate, releaseTime } = parseDouyinPublication(card.releaseDate || card.text);
    if (!title || !releaseDate) return { status: 'layout_changed', works: [] };
    parsed.push({
      workId: clean(card.workId) || undefined,
      title,
      releaseDate,
      ...(releaseTime && { releaseTime }),
      visibility,
      metrics: parseDouyinMetricText(card.metricsText, WORK_FIELDS),
    });
  }
  if (latestThree) {
    const works = verifiedLatestThreeDouyinWorks(parsed);
    return works ? { status: 'ok', works } : { status: 'publication_order_unconfirmed', works: [] };
  }
  let selected = null;
  if (selectedWork) {
    const matches = parsed.filter((work) => matchesSelectedWork(work, selectedWork));
    if (!matches.length) return { status: 'selected_work_not_found', works: [] };
    if (matches.length !== 1) return { status: 'selected_work_ambiguous', works: [] };
    selected = matches[0];
  }
  const recent = parsed.filter((work) => isRecent(work.releaseDate, now));
  const works = selected && !recent.some((work) => sameObservedWork(work, selected)) ? [selected, ...recent] : recent;
  return { status: 'ok', works };
}

export function parseDouyinAudience({ text, recent7DaysChecked }) {
  if (!/粉丝数据/.test(text) || !/统计周期\s*[:：]/.test(text)) return { status: 'layout_changed' };
  const period = text.match(/统计周期\s*[:：]\s*([^\n\r]+)/)?.[1]?.trim();
  if (!period || !recent7DaysChecked || !/近\s*7\s*天/.test(text)) return { status: 'period_unconfirmed', period };
  const metrics = parseDouyinMetricText(text, AUDIENCE_FIELDS);
  if (!Object.keys(metrics).length) return { status: 'layout_changed', period };
  return { status: 'ok', period, metrics };
}

export function compareDouyinIdentity(observedIdentity, expectedIdentity, lastIdentity = null) {
  if (!observedIdentity) return 'account_identity_unknown';
  if ((expectedIdentity && observedIdentity !== expectedIdentity) || (lastIdentity && observedIdentity !== lastIdentity)) return 'account_changed';
  return 'ok';
}

export function parseDouyinAccountIdentity(text) {
  const source = String(text ?? '');
  const id = source.match(/(?:抖音号|抖音ID|账号ID)\s*[:：]?\s*([A-Za-z0-9._-]{3,50})/);
  const name = source.match(/账号名称\s*[:：]\s*([^\n\r]{1,80})/);
  return {
    accountIdentity: id?.[1] ?? null,
    accountDisplayName: name?.[1]?.replace(/[·|].*$/, '').trim() || null,
  };
}

export function createDouyinBrowserReader({ stateDir, chromium = null } = {}) {
  if (!stateDir || !path.isAbsolute(stateDir)) throw new Error('douyin-preview-state-dir-required');
  const profileDir = path.join(stateDir, 'douyin-browser-profile');
  let context = null;
  let contextMode = null;
  let lastIdentity = null;
  let operation = Promise.resolve();
  const exclusive = (action) => {
    const result = operation.then(action, action);
    operation = result.catch(() => {});
    return result;
  };

  const launch = async (headless) => {
    const browserType = chromium ?? (await import('playwright-core')).chromium;
    fs.mkdirSync(profileDir, { recursive: true });
    context = await browserType.launchPersistentContext(profileDir, {
      channel: 'msedge', headless, args: ['--no-first-run', '--no-default-browser-check'],
    });
    contextMode = headless ? 'headless' : 'visible';
    await context.route('**/*', async (route) => {
      const request = route.request();
      if (!request.isNavigationRequest()) return route.continue();
      const host = safeUrl(request.url())?.hostname ?? '';
      return host === 'douyin.com' || host.endsWith('.douyin.com') ? route.continue() : route.abort();
    });
    return context;
  };

  const currentPage = async () => {
    const pages = context.pages();
    return pages[0] ?? context.newPage();
  };

  const closeContext = async () => {
    const current = context;
    context = null;
    contextMode = null;
    if (current) await current.close().catch(() => {});
  };

  const openLogin = () => exclusive(async () => {
    if (context && contextMode === 'visible' && context.pages().length) return { status: 'login_open', url: DOUYIN_CREATOR_MANAGE_URL };
    await closeContext();
    await launch(false);
    const page = await currentPage();
    await navigate(page, DOUYIN_CREATOR_MANAGE_URL);
    return { status: 'login_open', url: page.url() };
  });

  const read = ({ selectedWork = null, expectedAccountIdentity = null, latestThree = false } = {}) => exclusive(async () => {
    if (context && contextMode === 'visible') {
      let pages = [];
      try { pages = context.pages(); } catch { /* A closed login window disconnects its context. */ }
      if (pages.length) return { status: 'login_window_open' };
      await closeContext();
    }
    if (!context) await launch(true);
    const page = await currentPage();
    try {
      await navigate(page, DOUYIN_CREATOR_MANAGE_URL);
      let state = classifyDouyinPage({ url: page.url(), title: await page.title().catch(() => ''), text: await visibleText(page), expectedPath: MANAGE_PATH });
      if (state !== 'ready') return { status: state };
    const account = await readVisibleAccount(page);
      const accountIdentity = account.accountIdentity;
      state = compareDouyinIdentity(accountIdentity, expectedAccountIdentity, lastIdentity);
      if (state !== 'ok') return { status: state, ...(accountIdentity ? { accountIdentity } : {}), ...(account.accountDisplayName ? { accountDisplayName: account.accountDisplayName } : {}) };
      lastIdentity ??= accountIdentity;

      const cardData = await extractWorkCards(page);
      const workResult = parseDouyinWorks(cardData.cards, { now: new Date(), selectedWork, empty: cardData.empty, latestThree });
      if (workResult.status !== 'ok') return { status: workResult.status, accountIdentity };
      if (latestThree) return { status: 'ok', accountIdentity, works: workResult.works, worksCoverage: 'latest_three_published_visible', observedAt: new Date().toISOString() };

      await navigate(page, DOUYIN_CREATOR_DATA_URL);
      state = classifyDouyinPage({ url: page.url(), title: await page.title().catch(() => ''), text: await visibleText(page), expectedPath: DATA_PATH });
      if (state !== 'ready') return { status: state, accountIdentity };
      const dataAccount = await readVisibleAccount(page);
      const dataIdentity = dataAccount.accountIdentity;
      state = compareDouyinIdentity(dataIdentity, expectedAccountIdentity ?? accountIdentity, accountIdentity);
      if (state !== 'ok') return { status: state, accountIdentity, ...(dataIdentity ? { observedAccountIdentity: dataIdentity } : {}), ...(dataAccount.accountDisplayName ? { accountDisplayName: dataAccount.accountDisplayName } : {}) };
      const audienceData = await extractAudience(page);
      const audience = parseDouyinAudience(audienceData);
      if (audience.status !== 'ok') return { status: audience.status, accountIdentity };
      return { status: 'ok', accountIdentity, works: workResult.works, worksCoverage: 'currently_rendered_cards_only', audience: { period: audience.period, metrics: audience.metrics }, observedAt: new Date().toISOString() };
    } catch (error) {
      return { status: 'read_error', message: error instanceof Error ? error.message : String(error) };
    }
  });

  return {
    openLogin,
    read,
    close: () => exclusive(closeContext),
    resetIdentityGuard: () => { lastIdentity = null; },
  };
}

async function navigate(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (typeof page.waitForFunction !== 'function') return;
  const pathname = new URL(url).pathname;
  await page.waitForFunction((path) => {
    const text = document.body?.innerText ?? '';
    if (/安全验证|拖动滑块|完成验证|请完成验证|验证码|扫码登录|请登录|登录后|登录抖音/.test(text)) return true;
    if (path === '/creator-micro/content/manage') return Boolean(document.querySelector('.video-card-content-Xt386b')) || /暂无作品|暂无内容/.test(text);
    return Boolean(document.querySelector('[aria-label="粉丝分析"]')) || /粉丝数据/.test(text);
  }, pathname, { timeout: 8000 }).catch(() => {});
}

async function visibleText(page) {
  try { return await page.locator('body').innerText({ timeout: 3000 }); } catch { return ''; }
}

async function readVisibleAccount(page) {
  const text = await visibleText(page);
  return parseDouyinAccountIdentity(text);
}

async function extractWorkCards(page) {
  const cards = await page.locator(WORK_CARD).evaluateAll((nodes, publicationPattern) => nodes.map((node) => {
    const text = node.innerText ?? '';
    const title = node.querySelector('.info-title-text-Zob9RV')?.innerText?.trim() ?? '';
    const metricsText = node.querySelector('.metric-container-bHCadN')?.innerText ?? '';
    const id = node.getAttribute('data-id') || node.getAttribute('data-item-id') || node.querySelector('a[href*="/video/"]')?.getAttribute('href')?.match(/\/video\/(\d+)/)?.[1] || '';
    const details = title ? text.replace(title, '') : text;
    const date = details.match(new RegExp(publicationPattern))?.[0] ?? '';
    return { workId: id, title, text: details, metricsText, releaseDate: date };
  }), DOUYIN_PUBLICATION_TEXT.source);
  const text = await visibleText(page);
  return { cards, empty: /暂无作品|暂无内容/.test(text) };
}

async function extractAudience(page) {
  return page.evaluate(() => {
    const region = [...document.querySelectorAll('[aria-label="粉丝分析"]')].find((node) => node.getAttribute('aria-label')?.trim() === '粉丝分析'
      && /粉丝数据/.test(node.innerText ?? '') && /总粉丝量/.test(node.innerText ?? ''));
    if (!region) return { text: '', recent7DaysChecked: false };
    const text = region.innerText ?? '';
    const radios = [...region.querySelectorAll('input[type="radio"],[role="radio"]')];
    const periodItem = radios.find((node) => {
      const label = node.getAttribute('aria-label')
        || [...(node.labels ?? [])].map((item) => item.innerText).join(' ')
        || node.parentElement?.innerText
        || node.innerText;
      return label?.trim() === '近7天';
    });
    return { text, recent7DaysChecked: Boolean(periodItem && (periodItem.checked === true || periodItem.getAttribute('aria-checked') === 'true')) };
  });
}

function matchesSelectedWork(work, selected) {
  if (selected.workId && work.workId) return selected.workId === work.workId;
  return Boolean(selected.title && selected.releaseDate
    && work.title === selected.title && work.releaseDate === parseDouyinPublication(selected.releaseDate).releaseDate);
}

function isRecent(releaseDate, now) {
  const date = Date.parse(`${releaseDate}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const local = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const today = Date.parse(`${local.year}-${local.month}-${local.day}T12:00:00Z`);
  const days = Math.floor((today - date) / 86400000);
  return Number.isFinite(date) && days >= 0 && days <= 30;
}

function parseDouyinPublication(value) {
  const match = String(value ?? '').match(DOUYIN_PUBLICATION_TEXT);
  if (!match) return {};
  const [, year, month, day, hours, minutes] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return {};
  const releaseDate = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const releaseTime = hours && hours.padStart(2, '0') + ':' + minutes;
  return { releaseDate, ...(isDouyinReleaseTime(releaseTime) && { releaseTime }) };
}

function safeUrl(value) {
  try { return new URL(value); } catch { return null; }
}

function clean(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
